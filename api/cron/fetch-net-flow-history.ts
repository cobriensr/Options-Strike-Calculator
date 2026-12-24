/**
 * GET /api/cron/fetch-net-flow-history
 *
 * Daily post-close fetch of `/stock/{ticker}/net-prem-ticks` for the
 * Lottery Finder universe (V3 ∪ EXTENDED) and for each net-flow source's REST
 * ticker (SPX, which the Lottery sets lack: they hold SPXW). Writes
 * per-minute net-flow deltas into `net_flow_per_ticker_history` with
 * source='rest'. This keeps the table current so the nightly Full Tape
 * inversion pass (scripts/enrich_lottery_outcomes.py, `load_matched_flow`) can
 * compute `realized_flow_inversion_pct` for the day's fires, a night after the
 * session. `enrich-lottery-outcomes` no longer reads this table. SPX rows
 * start the day this fetch includes it (no backfill): they are the REST
 * history the repair's replay on SPX's sessions needs.
 *
 * Schedule: 21:25 UTC Mon-Fri: 15:25 CT in winter, 16:25 CT under daylight
 * time, after the close either way. Idempotent via ON CONFLICT (ticker, ts,
 * source) DO NOTHING.
 *
 * Phase 2 of docs/superpowers/specs/lottery-flow-inversion-automation-2026-05-05.md.
 *
 * Net-flow repair. After the history part, the run also checks the
 * `spy_flow`, `qqq_flow` and `spx_flow` labels (uw-stream's running
 * net-premium totals) for today and for the previous trading day (two days per
 * run) against UW's REST answer, and records the result in the `netFlowRepair`
 * metadata. When the websocket dropped ticks, a stored label stays low for the
 * rest of the day and REST's answer does not. A day on which a label is
 * missing, or whose labels are off by at least 1% of its largest value, trips,
 * and the run then WRITES the repair: one
 * upsert per source and day (`writeNetFlowRepair`). A missing label is
 * inserted with the `created_at` the rollup would have stamped; a differing
 * label has its `ncp`, `npp` and `net_volume` updated and its `created_at`
 * left alone. The same statement appends to `flow_data_revisions` the value it
 * replaced (seeded once, as the rollup's) and the value it wrote, so the
 * original is never lost. The write has no retry, and a rejected one is
 * `failed`. A failed write of today's labels is checked again by tomorrow's
 * run, as that run's previous day; a failed write of the previous day's labels
 * was that day's last look, so the cron has to be run again before 23:00 CT
 * (ET midnight), and that day's `net_flow_repair_failed` alert says so, and
 * that build-features then has to be run for that day by hand (`?date=`),
 * because its daily run has passed and nothing else rebuilds the day's
 * features from the repaired labels. A
 * `net_flow_repaired` Sentry message goes out for each source and day whose
 * statement inserted or updated a row, counted from the rows it returned, so a
 * run that finds everything already written sends nothing.
 * `spx_flow` is the sum of websocket SPX and SPXW, read against REST's SPX
 * (both chains). A source is checked against its stored rows, and written,
 * from its `checkFrom` session on (`NET_FLOW_SOURCES`); a day before it is a
 * SHADOW check: the same check against the websocket-only rebuild, since the
 * stored rows are still the REST cron's (for `spx_flow`, until Task 11's
 * commit B2 deletes the cron). A
 * shadow check NEVER writes: a trip is only a `net_flow_repair_would_write`
 * message and the report's `wouldInsert` and `wouldUpdate`. Its report carries
 * `shadow: true`, its alerts say so, and it reads no `flow_data`. Today's
 * check uses the same REST answers the history part fetched (before the
 * session filter); the previous day costs one more fetch per source and no
 * history rows. The history part and the repair are independent: a rejected
 * history insert is recorded per ticker and the repair still runs, except
 * after a transient Neon failure, which skips it.
 * The previous day's checks run first, then today's. A transient Neon failure
 * on one of the repair's own reads stops the repair: that check and every
 * later one are `neon_unavailable`, with no read. Today's `neon_unavailable` is
 * silent, because tomorrow's run checks today again. The previous day's is that
 * day's last look, so each source lost that way (or to the skip above) is a
 * problem, and the run sends one `net_flow_repair_unchecked` message for all of
 * them. A plain read failure is `failed`, with its own alert, and the later
 * checks still run. The run's status is the worse of the two parts.
 * Spec: docs/superpowers/specs/2026-12-16-net-flow-repair-design.md.
 *
 * Environment: UW_API_KEY, CRON_SECRET
 */

import { priorTradingDay } from '../../src/data/marketHours.js';
import {
  cronJitter,
  mapWithConcurrency,
  uwFetch,
  withRetry,
} from '../_lib/api-helpers.js';
import { getDb, withDbRetry } from '../_lib/db.js';
import logger from '../_lib/logger.js';
import { Sentry } from '../_lib/sentry.js';
import {
  deriveCronStatus,
  withCronInstrumentation,
  type CronResult,
  type CronStatus,
} from '../_lib/cron-instrumentation.js';
import {
  LOTTERY_V3_TICKERS,
  LOTTERY_EXTENDED_TICKERS,
} from '../_lib/lottery-finder.js';
import {
  NET_FLOW_SOURCES,
  isBeforeCheckFrom,
  netFlowLabelGrid,
} from '../_lib/net-flow-labels.js';
import type { NetFlowSource } from '../_lib/net-flow-labels.js';
import {
  REPAIR_START_DELAY_MS,
  SHADOW_NOTE,
  classifyShortMinutes,
  decideRepair,
  repairAlertText,
  repairWindow,
  repairedValues,
  shortMinuteCounts,
  summarizeRest,
  valuesAsStored,
} from '../_lib/net-flow-repair.js';
import type {
  RepairAlertKind,
  RepairDay,
  RestSummary,
} from '../_lib/net-flow-repair.js';
import {
  readStoredLabels,
  readWsNetFlow,
  writeNetFlowRepair,
} from '../_lib/net-flow-repair-store.js';
import type { WriteOutcome } from '../_lib/net-flow-repair-store.js';
import { TransientDbError } from '../_lib/transient-db-error.js';

const SOURCE = 'rest';

// Union of V3 + EXTENDED universes — same set the WS daemon subscribes
// to and the EDA backfill script targets — plus each net-flow source's REST
// ticker: the repair takes today's REST answer from this fetch, and SPX is the
// one the Lottery sets lack (they hold SPXW). Set form dedupes SPY/IWM/QQQ.
const TICKERS: string[] = Array.from(
  new Set([
    ...LOTTERY_V3_TICKERS,
    ...LOTTERY_EXTENDED_TICKERS,
    ...Object.values(NET_FLOW_SOURCES).map((s) => s.restTicker),
  ]),
);

interface NetPremTick {
  date: string;
  tape_time: string;
  net_call_premium: string;
  net_call_volume: number;
  net_put_premium: string;
  net_put_volume: number;
  call_volume?: number;
  call_volume_ask_side?: number;
  call_volume_bid_side?: number;
  put_volume?: number;
  put_volume_ask_side?: number;
  put_volume_bid_side?: number;
}

/**
 * Session-window gate. UW returns ticks across the full day; we only
 * persist 08:30–14:59 CT to match the EDA's session-scoped flow.
 * Returns true for ts inside the gate. `at` must be a valid Date: the caller
 * drops a tick whose `tape_time` does not parse before asking, because the
 * formatter throws a RangeError on an invalid Date.
 */
function isInSessionCT(at: Date): boolean {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
  });
  const parts = fmt.formatToParts(at);
  const h = Number.parseInt(
    parts.find((p) => p.type === 'hour')?.value ?? '-1',
    10,
  );
  const m = Number.parseInt(
    parts.find((p) => p.type === 'minute')?.value ?? '-1',
    10,
  );
  if (h < 0 || m < 0) return false;
  const hh = h === 24 ? 0 : h;
  const mod = hh * 60 + m;
  return mod >= 510 && mod < 900;
}

interface ParsedRow {
  ts: string;
  netCallPrem: number;
  netCallVol: number;
  netPutPrem: number;
  netPutVol: number;
  callVolume: number;
  callVolumeAsk: number;
  callVolumeBid: number;
  putVolume: number;
  putVolumeAsk: number;
  putVolumeBid: number;
}

function parseRow(raw: NetPremTick): ParsedRow {
  return {
    ts: raw.tape_time,
    netCallPrem: Number.parseFloat(raw.net_call_premium ?? '0') || 0,
    netCallVol: raw.net_call_volume ?? 0,
    netPutPrem: Number.parseFloat(raw.net_put_premium ?? '0') || 0,
    netPutVol: raw.net_put_volume ?? 0,
    callVolume: raw.call_volume ?? 0,
    callVolumeAsk: raw.call_volume_ask_side ?? 0,
    callVolumeBid: raw.call_volume_bid_side ?? 0,
    putVolume: raw.put_volume ?? 0,
    putVolumeAsk: raw.put_volume_ask_side ?? 0,
    putVolumeBid: raw.put_volume_bid_side ?? 0,
  };
}

async function storeRows(
  ticker: string,
  rows: readonly ParsedRow[],
): Promise<number> {
  if (rows.length === 0) return 0;
  const sql = getDb();
  // Single round-trip via unnest. ON CONFLICT (ticker, ts, source) DO
  // NOTHING dedupes when the cron re-runs intraday or alongside the WS
  // daemon's writes.
  const ts = rows.map((r) => r.ts);
  const ncp = rows.map((r) => r.netCallPrem);
  const ncv = rows.map((r) => r.netCallVol);
  const npp = rows.map((r) => r.netPutPrem);
  const npv = rows.map((r) => r.netPutVol);
  const cv = rows.map((r) => r.callVolume);
  const cva = rows.map((r) => r.callVolumeAsk);
  const cvb = rows.map((r) => r.callVolumeBid);
  const pv = rows.map((r) => r.putVolume);
  const pva = rows.map((r) => r.putVolumeAsk);
  const pvb = rows.map((r) => r.putVolumeBid);
  const result = (await withDbRetry(
    () => sql`
      INSERT INTO net_flow_per_ticker_history (
        ticker, ts,
        net_call_prem, net_call_vol,
        net_put_prem, net_put_vol,
        call_volume, call_volume_ask_side, call_volume_bid_side,
        put_volume, put_volume_ask_side, put_volume_bid_side,
        source
      )
      SELECT ${ticker}, t.ts::timestamptz,
             t.ncp, t.ncv, t.npp, t.npv,
             t.cv, t.cva, t.cvb, t.pv, t.pva, t.pvb,
             ${SOURCE}
      FROM unnest(
        ${ts}::text[],
        ${ncp}::numeric[],
        ${ncv}::int[],
        ${npp}::numeric[],
        ${npv}::int[],
        ${cv}::int[],
        ${cva}::int[],
        ${cvb}::int[],
        ${pv}::int[],
        ${pva}::int[],
        ${pvb}::int[]
      ) AS t(ts, ncp, ncv, npp, npv, cv, cva, cvb, pv, pva, pvb)
      ON CONFLICT (ticker, ts, source) DO NOTHING
      RETURNING id
    `,
    2,
    10_000,
  )) as Array<{ id: number }>;
  return result.length;
}

interface TickerResult {
  ticker: string;
  fetched: number;
  stored: number;
  /** The UW fetch failed (captured to Sentry); the ticker stored nothing. */
  failed: boolean;
  /** Ticks dropped because their `tape_time` did not parse. */
  malformed: number;
  /** UW's whole answer, before the session filter; null when the fetch failed. */
  raw: NetPremTick[] | null;
  /**
   * The insert's rejection, null when it worked or had nothing to store. A
   * ticker that skipped its insert because Neon was already down carries the
   * `TransientDbError` that said so. The run captures or rethrows these once,
   * after the repair; the ticker's own failure is not captured here.
   */
  storeError: unknown;
}

/**
 * One run's note that Neon is down. `fetchAndStore` sets it on the first
 * insert that rejects with a `TransientDbError` and checks it before every
 * later insert. Why: an insert retries for about 33 s (`withDbRetry(…, 2,
 * 10_000)` in `storeRows`), so a hung Neon across the 87 tickers (`TICKERS`
 * on 2026-12-22) at concurrency 3, 29 rounds of up to three, would take about
 * 950 s (29 x 33 s), and the function would be killed at its 300 s limit
 * before the repair or the rethrow. With the note, at most the 3 inserts in
 * flight wait out their retries.
 *
 * The handler creates it per run and passes it down: module state would
 * outlive the request under Fluid Compute and stop every later run's inserts
 * (R1).
 */
interface StoreGate {
  transientError: TransientDbError | null;
}

async function fetchAndStore(
  apiKey: string,
  ticker: string,
  date: string,
  gate: StoreGate,
): Promise<TickerResult> {
  let raw: NetPremTick[];
  try {
    raw = await withRetry(() =>
      uwFetch<NetPremTick>(
        apiKey,
        `/stock/${ticker}/net-prem-ticks?date=${date}`,
      ),
    );
  } catch (err) {
    logger.warn(
      { err, ticker, date },
      'fetch-net-flow-history: UW fetch failed',
    );
    // Surface to Sentry — the prior version only logger.warned and
    // returned a zero-stored tuple, so a UW outage across the 87 tickers
    // looked like a healthy zero-row run. This table feeds the nightly
    // tape pass's realized_flow_inversion_pct; silent zeros corrupt the
    // day's fires. Matches fetch-net-flow.ts.
    Sentry.captureException(err, {
      tags: { cron: 'fetch-net-flow-history', ticker },
    });
    return {
      ticker,
      fetched: 0,
      stored: 0,
      failed: true,
      malformed: 0,
      raw: null,
      storeError: null,
    };
  }
  // A tick whose tape_time is missing, null or unparseable is dropped on its
  // own; one bad tick must not fail the run (the formatter would throw on
  // it). `new Date(null)` is the epoch, a valid Date, so null is checked
  // before the NaN test.
  const kept: ParsedRow[] = [];
  let malformed = 0;
  for (const r of raw) {
    const at = new Date(r.tape_time);
    if (r.tape_time == null || Number.isNaN(at.getTime())) {
      malformed += 1;
    } else if (isInSessionCT(at)) {
      kept.push(parseRow(r));
    }
  }
  let stored = 0;
  let storeError: unknown = null;
  if (kept.length > 0 && gate.transientError != null) {
    // Neon is already known to be down: record the same failure and skip the
    // wait. A ticker with no rows has nothing to lose, so it is not a failure.
    storeError = gate.transientError;
  } else {
    try {
      stored = await storeRows(ticker, kept);
    } catch (err) {
      storeError = err;
      logger.warn(
        { err, ticker, date },
        'fetch-net-flow-history: store failed',
      );
      if (err instanceof TransientDbError) gate.transientError ??= err;
    }
  }
  return {
    ticker,
    fetched: raw.length,
    stored,
    failed: false,
    malformed,
    raw,
    storeError,
  };
}

// ── The net-flow repair ────────────────────────────────────

type RepairOutcome =
  | 'before_close'
  | 'holiday'
  | 'fetch_failed'
  | 'no_rest_ticks'
  | 'other_day'
  | 'neon_unavailable'
  | 'failed'
  | 'evaluated';

/**
 * What one source's check on one day found: one entry of the run's
 * `netFlowRepair` metadata, `netFlowRepair[source][day]`. Every outcome
 * records the REST counts (zeros and nulls when the fetch failed, or when
 * reading the answer threw). `restOtherDay` is the first tick `date` that is
 * not the requested day, or null. The fields from `shortMinutes` through
 * `changedWithoutShort` (`shortMinutesWithoutRest` among them) are present
 * only on `evaluated`; `inserted` and `updated` only on an `evaluated` check
 * that is not a shadow check; `error` only on `failed`; `shadow` only on a
 * shadow check, whatever its outcome.
 */
interface RepairReport {
  date: string;
  outcome: RepairOutcome;
  /**
   * The day is before the source's `checkFrom`, so the stored rows are not the
   * rollup's yet and the check ran against the websocket-only rebuild instead
   * (`valuesAsStored`). A shadow check never writes. On it
   * `changedWithoutShort` is false by construction (stored = plain), so
   * late-arriving ticks are not exercised.
   */
  shadow?: true;
  restTicks: number;
  restDuplicates: number;
  restMisaligned: number;
  restMalformed: number;
  restFirst: string | null;
  restLast: string | null;
  restOtherDay: string | null;
  shortMinutes?: number;
  /** Short minutes whose minute has no row in REST's answer: the neighbors rule fills them with zeros. */
  shortMinutesWithoutRest?: number;
  preOpenShortMinutes?: number;
  closeMinuteShort?: boolean;
  tripped?: boolean;
  /**
   * What the decision calls for: the labels it would insert and update. On a
   * shadow check this is all that is reported (nothing is written); on a real
   * check the write is asked for exactly these, and `inserted` and `updated`
   * say what the statement did. The keys keep their Phase 2 names so the
   * Axiom reads of them keep working.
   */
  wouldInsert?: number;
  wouldUpdate?: number;
  /**
   * What the write's statement did, counted from its `RETURNING` rows: 0 and 0
   * on a day that did not trip, or whose values were already written.
   */
  inserted?: number;
  updated?: number;
  largestNcp?: { label: string; cents: number } | null;
  largestNpp?: { label: string; cents: number } | null;
  changedWithoutShort?: boolean;
  error?: string;
}

interface RepairAlert {
  kind: RepairAlertKind;
  text: string;
}

interface RepairResult {
  report: RepairReport;
  /** The one Sentry message this source and day sends, or null. */
  alert: RepairAlert | null;
  /** Why the run is partial (the run message's reason), or null when the outcome is no problem. */
  problem: string | null;
  /**
   * One of this check's own reads was rejected with a `TransientDbError`: the
   * run stops its later checks. The check itself has no alert and no problem;
   * `runRepair` raises both for a previous-day check lost this way.
   */
  neonBlip: boolean;
}

/** The REST counts every report carries; zeros and nulls when there was no answer. */
function restFields(summary: RestSummary | null) {
  return {
    restTicks: summary?.ticks ?? 0,
    restDuplicates: summary?.duplicates ?? 0,
    restMisaligned: summary?.misaligned ?? 0,
    restMalformed: summary?.malformed ?? 0,
    restFirst: summary?.first ?? null,
    restLast: summary?.last ?? null,
    restOtherDay: summary?.otherDay ?? null,
  };
}

/**
 * The owner's next step for a previous-day check that did not run, in
 * `net_flow_repair_failed` and `net_flow_repair_unchecked` alike. `date` is the
 * previous trading day. Its check is that day's last look, and ET midnight is
 * 23:00 CT, so the cron is run again before then. That run repairs the day's
 * labels, but its features were built from the short ones, and nothing else
 * rebuilds them: build-features' last daily run of today (21:45 UTC) has
 * passed by the time the owner reads the alert (this cron runs at 21:25 UTC,
 * 20 minutes before it), and tomorrow's daily run asks about today, never
 * `date`. So the note ends with the one step that does: build-features with
 * `?date=`, which builds that date at any hour and is idempotent. A rerun made
 * in the 20 minutes before the daily run is rebuilt by it anyway; the extra run
 * is then redundant and harmless.
 */
function rerunNote(date: string): string {
  return `To retry, run fetch-net-flow-history again in Vercel before 23:00 CT today, then run build-features with ?date=${date} (its daily run has already passed).`;
}

/**
 * A failed or skipped check's alert. A real check that FAILED on the previous
 * day ends with `rerunNote` for that day, since nothing else will look at it
 * again. Today's failure has no note (tomorrow's run checks today again), nor
 * does a skipped check, nor a shadow one (it writes nothing, so a rerun
 * changes nothing).
 */
function problemAlert(
  kind: 'net_flow_repair_failed' | 'net_flow_repair_skipped',
  a: { source: string; date: string; day: RepairDay },
  detail: string,
  shadow: boolean,
): RepairAlert {
  const verb = kind === 'net_flow_repair_failed' ? 'failed' : 'skipped';
  const note = shadow ? ` ${SHADOW_NOTE}` : '';
  const rerun =
    kind === 'net_flow_repair_failed' && a.day === 'previous' && !shadow
      ? `${/[.!?]$/.test(detail) ? '' : '.'} ${rerunNote(a.date)}`
      : '';
  return {
    kind,
    text: `net-flow repair ${verb} ${a.source} ${a.date} (${a.day})${note}: ${detail}${rerun}`,
  };
}

/**
 * One source's check on one day, in the spec's order: Neon down, holiday,
 * too early, REST fetch failed, no REST ticks, a tick dated another day, then
 * the reads and the decision. A real check that trips then WRITES the
 * decision's inserts and updates (`writeNetFlowRepair`, one statement) and
 * alerts `net_flow_repaired` only when the statement's `RETURNING` rows hold
 * one. A day that does not trip calls no write.
 *
 * A day before the source's `checkFrom` is a SHADOW check: the same checks and
 * the same decision, but the stored side is not `flow_data` (those rows are
 * still the REST cron's) but the websocket-only rebuild, the rows the rollup
 * would have stored (`valuesAsStored` of `plain`). So it shows what REST's
 * replacement of short minutes would change in what the rollup writes. It reads
 * no `flow_data` and NEVER calls the write: a trip is the `would_write` alert
 * ("report only; nothing written") and the report's `wouldInsert` and
 * `wouldUpdate`. Its report carries `shadow: true` and its alerts say so (the
 * text, and the `shadow` tag). It alerts and counts as a problem exactly as a
 * real check does.
 *
 * A throw anywhere in it (a rejected read or write, a malformed row, an
 * out-of-range amount) is the `failed` outcome with an error alert, never a
 * throw out of the run. A rejected write is `failed` too: the write has no
 * retry (see `net-flow-repair-store.ts`), so it never throws a
 * `TransientDbError`. Whether the day is tried again depends on the day: a
 * failed write of today's labels is checked again by tomorrow's run, as that
 * run's previous day; a failed write of the previous day's labels was that
 * day's last look, so the cron has to be run again before 23:00 CT (ET
 * midnight). The `failed` alert of a real previous-day check ends with that
 * instruction (`rerunNote`, which also names the build-features run the rerun
 * needs); today's, a skipped check's and a shadow check's do not.
 *
 * The one exception to `failed` is a read rejected with a `TransientDbError`,
 * a Neon blip that outlasted the read's retries: that is `neon_unavailable`
 * with no alert and no problem here, and `neonBlip` tells the run to skip its
 * later checks. (Whether a previous day's `neon_unavailable` is then a problem,
 * and alerts, is the run's call, in `runRepair`.)
 *
 * Reading the REST answer is one of those throws, but it is caught early and
 * held: the three silent checks (Neon down, holiday, too early) come first, so
 * an answer the repair cannot read stays silent on a day the repair would not
 * have looked at anyway. Only after them does the held error fail the day.
 */
async function evaluateRepair(a: {
  source: string;
  config: NetFlowSource;
  day: RepairDay;
  date: string;
  /** UW's answer for `date`, before any session filter; null when the fetch failed or was not made. */
  raw: NetPremTick[] | null;
  /**
   * A history insert, or an earlier check's read, failed with a
   * TransientDbError: this check's reads would only wait out the same outage.
   */
  neonDown: boolean;
  nowMs: number;
}): Promise<RepairResult> {
  const { source, config, day, date, raw, neonDown, nowMs } = a;
  const shadow = isBeforeCheckFrom(config.checkFrom, date);
  let summary: RestSummary | null = null;
  // An answer that makes `summarizeRest` throw: held here, raised below only
  // once the silent checks have passed.
  let unreadable: { err: unknown } | null = null;
  if (raw != null) {
    try {
      summary = summarizeRest(raw, date);
    } catch (err) {
      unreadable = { err };
    }
  }
  const done = (
    outcome: RepairOutcome,
    extra: Partial<RepairReport> = {},
    alert: RepairAlert | null = null,
    problem: string | null = null,
  ): RepairResult => ({
    report: {
      date,
      outcome,
      ...(shadow && { shadow: true as const }),
      ...restFields(summary),
      ...extra,
    },
    alert,
    problem,
    neonBlip: false,
  });
  const failed = (err: unknown): RepairResult => {
    // An empty message would leave the alert reading "(previous): . To retry".
    const message =
      (err instanceof Error ? err.message : String(err)) || 'unknown error';
    logger.warn(
      { err, source, date, day },
      'fetch-net-flow-history: net-flow repair failed',
    );
    return done(
      'failed',
      { error: message },
      problemAlert('net_flow_repair_failed', a, message, shadow),
      'repair failed',
    );
  };
  try {
    if (neonDown) return done('neon_unavailable');

    const grid = netFlowLabelGrid(date);
    if (day === 'today' && grid.length === 0) return done('holiday');
    const window = repairWindow(grid, date);
    if (
      day === 'today' &&
      nowMs < window.closeCutoffMs + REPAIR_START_DELAY_MS
    ) {
      return done('before_close');
    }

    if (unreadable != null) return failed(unreadable.err);
    if (summary == null) {
      // Today's fetch failure is already captured by the history part. The
      // previous day's fetch is not, so it fails the repair.
      if (day === 'today') return done('fetch_failed');
      const reason = 'REST fetch failed';
      return done(
        'fetch_failed',
        {},
        problemAlert('net_flow_repair_failed', a, reason, shadow),
        reason,
      );
    }
    if (summary.minutes.size === 0) {
      const reason = 'no REST ticks';
      return done(
        'no_rest_ticks',
        {},
        problemAlert('net_flow_repair_skipped', a, reason, shadow),
        reason,
      );
    }
    if (summary.otherDay != null) {
      const reason = `REST tick dated ${summary.otherDay}`;
      return done(
        'other_day',
        {},
        problemAlert('net_flow_repair_skipped', a, reason, shadow),
        reason,
      );
    }

    const ws = await readWsNetFlow(
      config.wsTickers,
      window.startIso,
      window.endIso,
    );
    const short = classifyShortMinutes({
      rest: summary.minutes,
      buckets: ws.buckets,
      gaps: ws.gaps,
      startMs: Date.parse(window.startIso),
      closeCutoffMs: window.closeCutoffMs,
    });
    const repaired = repairedValues(grid, ws.buckets, summary.minutes, short);
    const plain = repairedValues(grid, ws.buckets, summary.minutes, []);
    // A shadow day's stored side is the rollup's own rebuild: `flow_data` still
    // holds the REST cron's rows for this source.
    const stored = shadow
      ? valuesAsStored(plain)
      : await readStoredLabels(date, source);
    const decision = decideRepair({ grid, repaired, plain, stored });
    const counts = shortMinuteCounts(short, date, window.closeCutoffMs);
    const found = {
      shortMinutes: counts.total,
      shortMinutesWithoutRest: short.filter((m) => !summary.minutes.has(m))
        .length,
      preOpenShortMinutes: counts.preOpen,
      closeMinuteShort: counts.closeMinute,
      tripped: decision.tripped,
      // What the decision calls for. A shadow check stops here; a real one
      // writes it and adds what the statement did (`inserted`, `updated`).
      wouldInsert: decision.inserts.length,
      wouldUpdate: decision.updates.length,
      largestNcp: decision.largestNcp,
      largestNpp: decision.largestNpp,
      changedWithoutShort: decision.changedWithoutShort,
    };
    if (shadow) {
      // A shadow check never writes: its "stored" side is the rebuild, not
      // `flow_data`, and a write would replace the REST cron's rows with it.
      return done(
        'evaluated',
        found,
        decision.tripped
          ? {
              kind: 'net_flow_repair_would_write',
              text: repairAlertText({
                kind: 'net_flow_repair_would_write',
                source,
                date,
                day,
                inserted: decision.inserts.length,
                updated: decision.updates.length,
                short,
                decision,
                shadow,
              }),
            }
          : null,
      );
    }
    // A day that does not trip writes nothing and has no write to call.
    const written: WriteOutcome = decision.tripped
      ? await writeNetFlowRepair(date, source, [
          ...decision.inserts,
          ...decision.updates,
        ])
      : { inserted: [], updated: [] };
    const inserted = written.inserted.length;
    const updated = written.updated.length;
    return done(
      'evaluated',
      { ...found, inserted, updated },
      // The alert reports what the statement did, not what the decision asked
      // for: a run that finds every value already written sends nothing.
      inserted + updated > 0
        ? {
            kind: 'net_flow_repaired',
            text: repairAlertText({
              kind: 'net_flow_repaired',
              source,
              date,
              day,
              inserted,
              updated,
              short,
              decision,
              shadow,
            }),
          }
        : null,
    );
  } catch (err) {
    if (err instanceof TransientDbError) {
      logger.warn(
        { err, source, date, day },
        'fetch-net-flow-history: net-flow repair read hit a Neon outage',
      );
      return { ...done('neon_unavailable'), neonBlip: true };
    }
    return failed(err);
  }
}

/**
 * The previous trading day's `net-prem-ticks` answer for one ticker, or null
 * when the fetch fails. Nothing is stored for that day, and the failure is not
 * captured here: the repair's `net_flow_repair_failed` alert is the capture.
 */
async function fetchPreviousDay(
  apiKey: string,
  ticker: string,
  date: string,
): Promise<NetPremTick[] | null> {
  try {
    return await withRetry(() =>
      uwFetch<NetPremTick>(
        apiKey,
        `/stock/${ticker}/net-prem-ticks?date=${date}`,
      ),
    );
  } catch (err) {
    logger.warn(
      { err, ticker, date },
      'fetch-net-flow-history: previous-day UW fetch failed',
    );
    return null;
  }
}

function sendRepairAlert(
  alert: RepairAlert,
  source: string,
  day: RepairDay,
  shadow: boolean,
): void {
  Sentry.captureMessage(alert.text, {
    level: alert.kind === 'net_flow_repair_failed' ? 'error' : 'warning',
    tags: {
      component: 'rollups',
      alert: alert.kind,
      source,
      repair_day: day,
      ...(shadow && { shadow: 'true' }),
    },
    fingerprint: ['net-flow-repair', alert.kind, source],
  });
}

/**
 * The one message per run for previous-day checks that Neon cost. It is the
 * only alert that is not per source and day: `lost` is every source whose
 * previous-day check ended `neon_unavailable`, in `NET_FLOW_SOURCES` order, and
 * the fingerprint carries no source, so the run's lost re-checks are one issue.
 * The previous day's check is that day's last look: the next run moves on to
 * its own previous day, so nothing re-checks it unless someone runs the cron
 * again (before ET midnight, which is 23:00 CT), and nothing rebuilds that
 * day's features unless someone then runs build-features for it (`rerunNote`).
 *
 * A lost shadow check is marked `(shadow)` in the text. "Stays as its own run
 * left it" is true of a real check's `flow_data` rows only: a shadow check
 * reads and writes none, so the text says that only its report is missing.
 */
function sendUncheckedAlert(
  lost: readonly { source: string; shadow: boolean }[],
  date: string,
): void {
  const kind: RepairAlertKind = 'net_flow_repair_unchecked';
  const real = lost.filter((l) => !l.shadow).map((l) => l.source);
  const shadowed = lost.filter((l) => l.shadow).map((l) => l.source);
  const names = lost
    .map((l) => (l.shadow ? `${l.source} (shadow)` : l.source))
    .join(', ');
  // With a shadow check in the list, say which sources the line is about.
  const forReal = shadowed.length > 0 ? ` for ${real.join(', ')}` : '';
  const stays =
    real.length === 0 ? '' : ` ${date} stays as its own run left it${forReal}.`;
  const note =
    shadowed.length === 0
      ? ''
      : ` A shadow check reads and writes no flow_data, so for ${shadowed.join(', ')} only the report is missing.`;
  Sentry.captureMessage(
    `net-flow repair: the next-day re-check of ${date} did not run for ${names}: Neon unavailable.${stays}${note} ${rerunNote(date)}`,
    {
      level: 'warning',
      tags: {
        component: 'rollups',
        alert: kind,
        source: lost.map((l) => l.source).join(','),
        repair_day: 'previous',
      },
      fingerprint: ['net-flow-repair', kind],
    },
  );
}

/**
 * The previous trading day's and today's repair check for each source, with
 * its alerts sent. `results` holds the history part's answers, which carry
 * today's raw REST bodies. The previous day's fetches, one per source, go
 * through the same in-flight cap of 3 as the history fetches.
 *
 * The checks run one after another, the previous day's first (SPY, QQQ, SPX),
 * then today's (SPY, QQQ, SPX). A source before its `checkFrom` is checked in
 * shadow (`evaluateRepair`): it fetches and reads the websocket like the
 * others, and only its stored side differs. The first read rejected with a
 * `TransientDbError` stops the rest: that check and every later one is
 * `neon_unavailable` with no read, the way a failed history insert stops them
 * all up front. The stop is a per-run local. Previous first, because that
 * day's check is its last look (tomorrow's run moves on a day) while tomorrow's
 * run checks today again, so a blip on a today check can no longer cost a
 * previous-day check.
 *
 * So today's `neon_unavailable` is silent and no problem, and the run's status
 * comes from the problems alone. Each source whose previous-day check ended
 * `neon_unavailable`, whatever caused it (its own read, an earlier check's
 * blip, or the history store's skip), is a problem, and one
 * `net_flow_repair_unchecked` message names them all. This runs before the
 * handler's `reportStoreFailures`, so a rethrow cannot cost the message.
 */
async function runRepair(a: {
  apiKey: string;
  today: string;
  results: readonly TickerResult[];
  neonDown: boolean;
}): Promise<{
  status: CronStatus;
  message: string | undefined;
  reports: Record<string, Record<RepairDay, RepairReport>>;
}> {
  const previousDate = priorTradingDay(a.today);
  const sources = Object.entries(NET_FLOW_SOURCES);
  const previousRaw = await mapWithConcurrency(sources, 3, ([, config]) =>
    fetchPreviousDay(a.apiKey, config.restTicker, previousDate),
  );
  const nowMs = Date.now();
  const problems: string[] = [];
  // One builder for every problem item: `<source> <date> <day>: <problem>`.
  const addProblem = (
    source: string,
    date: string,
    day: RepairDay,
    problem: string,
  ): void => {
    problems.push(`${source} ${date} ${day}: ${problem}`);
  };
  // Set by the first check whose own read hits a Neon blip; later checks see it
  // as `neonDown`. An object, not a `let`, so the read after the loops is not
  // narrowed to the initial `false`.
  const stop = { neonBlip: false };
  const evaluate = async (
    source: string,
    config: NetFlowSource,
    day: RepairDay,
    date: string,
    raw: NetPremTick[] | null,
  ): Promise<RepairReport> => {
    const result = await evaluateRepair({
      source,
      config,
      day,
      date,
      raw,
      neonDown: a.neonDown || stop.neonBlip,
      nowMs,
    });
    if (result.neonBlip) stop.neonBlip = true;
    if (result.alert != null) {
      sendRepairAlert(result.alert, source, day, result.report.shadow === true);
    }
    if (result.problem != null) addProblem(source, date, day, result.problem);
    return result.report;
  };

  // Yesterday first, then today (see above).
  const checked: {
    source: string;
    config: NetFlowSource;
    previous: RepairReport;
  }[] = [];
  for (const [index, [source, config]] of sources.entries()) {
    checked.push({
      source,
      config,
      previous: await evaluate(
        source,
        config,
        'previous',
        previousDate,
        previousRaw[index] ?? null,
      ),
    });
  }
  const reports: Record<string, Record<RepairDay, RepairReport>> = {};
  for (const { source, config, previous } of checked) {
    const todayRaw =
      a.results.find((r) => r.ticker === config.restTicker)?.raw ?? null;
    reports[source] = {
      today: await evaluate(source, config, 'today', a.today, todayRaw),
      previous,
    };
  }

  const lost = checked
    .filter((c) => c.previous.outcome === 'neon_unavailable')
    .map((c) => ({ source: c.source, shadow: c.previous.shadow === true }));
  if (lost.length > 0) {
    sendUncheckedAlert(lost, previousDate);
    for (const { source } of lost) {
      addProblem(
        source,
        previousDate,
        'previous',
        'not re-checked (Neon unavailable)',
      );
    }
  }
  let message: string | undefined;
  if (a.neonDown) {
    message = 'net-flow repair skipped: Neon unavailable';
  } else if (problems.length > 0 || stop.neonBlip) {
    const items = stop.neonBlip
      ? [...problems, 'stopped early: Neon unavailable']
      : problems;
    message = `net-flow repair: ${items.join(', ')}`;
  }
  return {
    status: problems.length > 0 ? 'partial' : 'success',
    message,
    reports,
  };
}

/**
 * Report the history inserts that failed, once for the run. When every one is
 * a `TransientDbError` the first is rethrown, so the wrapper's db-timeout path
 * (a warning and `cron.db_timeout`) handles a Neon outage as it always has.
 * Otherwise one `captureException` names the failed tickers and the first
 * error that is not transient: a `TransientDbError` is never captured (the
 * wrapper's rule in `reportThrownError`).
 */
function reportStoreFailures(failures: readonly TickerResult[]): void {
  if (failures.length === 0) return;
  const errors = failures.map((f) => f.storeError);
  const transient = errors.filter(
    (e): e is TransientDbError => e instanceof TransientDbError,
  );
  const [firstTransient] = transient;
  if (firstTransient != null && transient.length === errors.length) {
    throw firstTransient;
  }
  Sentry.captureException(
    errors.find((e) => !(e instanceof TransientDbError)),
    {
      tags: { cron: 'fetch-net-flow-history' },
      extra: { storeFailedTickers: failures.map((f) => f.ticker) },
    },
  );
}

const STATUS_RANK: Record<CronStatus, number> = {
  success: 0,
  skipped: 0,
  partial: 1,
  error: 2,
};

/** The worse of two statuses: error, then partial, then success. */
function worseStatus(a: CronStatus, b: CronStatus): CronStatus {
  return STATUS_RANK[b] > STATUS_RANK[a] ? b : a;
}

export default withCronInstrumentation(
  'fetch-net-flow-history',
  async (ctx): Promise<CronResult> => {
    const { apiKey, today } = ctx;
    await cronJitter();

    // UW caps in-flight at 3; any higher reliably 429s. 87 tickers at
    // concurrency 3 → 29 sequential rounds (`TICKERS.length` on 2026-12-22).
    // At the ~0.5–1 s a round was estimated to take, that is about 15–30 s
    // (an estimate, not a measurement), far inside the 300 s limit.
    const storeGate: StoreGate = { transientError: null };
    const results = await mapWithConcurrency(TICKERS, 3, (t) =>
      fetchAndStore(apiKey, t, today, storeGate),
    );

    const totalFetched = results.reduce((s, r) => s + r.fetched, 0);
    const totalStored = results.reduce((s, r) => s + r.stored, 0);
    const emptyTickers = results.filter((r) => r.fetched === 0).length;
    const storeFailures = results.filter((r) => r.storeError != null);
    // A failed fetch and a failed insert both count: the ticker's day is
    // missing from the table either way.
    const failedTickers =
      results.filter((r) => r.failed).length + storeFailures.length;
    const totalMalformed = results.reduce((s, r) => s + r.malformed, 0);

    // Every ticker failing is an error, some failing is partial (R4).
    const failureStatus = deriveCronStatus(failedTickers, TICKERS.length);

    // Every tick UW sent had an unreadable tape_time: a payload change that
    // would otherwise look like a quiet zero-row run. One fixed fingerprint
    // groups the runs into a single Sentry issue.
    const allMalformed = totalFetched > 0 && totalMalformed === totalFetched;
    if (allMalformed) {
      Sentry.captureMessage(
        'fetch-net-flow-history: every UW tick had an unparseable tape_time',
        {
          level: 'warning',
          fingerprint: ['fetch-net-flow-history-all-ticks-malformed'],
          extra: { fetched: totalFetched, malformed: totalMalformed },
        },
      );
    }

    // A failed ticker's status and message win over the malformed-tick ones.
    const historyStatus: CronStatus =
      allMalformed && failureStatus === 'success' ? 'partial' : failureStatus;
    let historyMessage: string | undefined;
    if (failedTickers > 0) {
      historyMessage = `${failedTickers} of ${TICKERS.length} tickers failed`;
    } else if (allMalformed) {
      historyMessage = 'every UW tick had an unparseable tape_time';
    }

    // The repair is independent of the history part: a rejected insert does
    // not stop it, and its failure does not change the history results. It is
    // skipped only after a transient Neon failure (its reads would wait out
    // the same outage); a blip on its own reads stops its remaining checks. A
    // previous-day check lost either way alerts once for the run, here, so the
    // store-failure rethrow below cannot cost the message.
    const repair = await runRepair({
      apiKey,
      today,
      results,
      neonDown: storeGate.transientError != null,
    });

    // After the repair, so a rethrow cannot cost the repair its run.
    reportStoreFailures(storeFailures);

    const message = [historyMessage, repair.message]
      .filter((m): m is string => m != null)
      .join('; ');
    return {
      status: worseStatus(historyStatus, repair.status),
      ...(message !== '' && { message }),
      metadata: {
        tickers: TICKERS.length,
        totalFetched,
        totalStored,
        emptyTickers,
        netFlowRepair: repair.reports,
      },
    };
  },
  // Scheduled at 21:25 UTC, which is 16:25 ET in winter and 17:25 ET under
  // daylight time: 20 to 80 min past the market-hours gate's 16:05 ET
  // close-buffer. Disable the gate so the run actually happens (the cron
  // snapshot's whole purpose is post-close persistence).
  { marketHours: false },
);
