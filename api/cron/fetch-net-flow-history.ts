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
 * net-premium totals) for today and for the three trading days before it
 * (looks 1 to 3, nearest first) against UW's REST answer, and records the
 * result in the `netFlowRepair` metadata. When the websocket dropped ticks, a
 * stored label stays low for the rest of the day and REST's answer does not. A
 * day on which a label is missing, or whose labels are off by at least 1% of
 * its largest value, trips, and the run then WRITES the repair: one
 * upsert per source and day (`writeNetFlowRepair`). A missing label is
 * inserted with the `created_at` the rollup would have stamped; a differing
 * label has its `ncp`, `npp` and `net_volume` updated and its `created_at`
 * left alone. The same statement appends to `flow_data_revisions` the value it
 * replaced (seeded once, as the rollup's) and the value it wrote, so the
 * original is never lost. A
 * `net_flow_repaired` Sentry message goes out for each source and day whose
 * statement inserted or updated a row, counted from the rows it returned, so a
 * run that finds everything already written sends nothing.
 *
 * The three looks are the retry. A check is idempotent: after a write that
 * landed the stored labels match the rebuild and nothing trips; after one that
 * failed the same labels still differ and the next run's look trips again. So
 * a day whose own repair did not happen (REST failed, Neon was down, a read or
 * the write failed, Vercel skipped the run) is repaired by the next run that
 * reaches it, with no one acting, and build-features rebuilds every day a
 * repair rewrote (`repairedDaysToRebuild`). The rule is to stay quiet while a
 * retry is still coming and to email when the last chance is lost. A day's
 * last look is a real check on look 3, or a shadow check on look 1, on a run
 * that is at or after today's close cutoff plus `REPAIR_START_DELAY_MS` on a
 * trading day (`lastLook` in the report).
 *
 * A later look with a hole in a trading minute never rewrites a corrected day.
 * When the websocket was silent in a trading minute and REST has no flow for it
 * either, neither feed has an answer for that minute (check 6,
 * `unansweredMinutes`). Labels that already hold a correction are then left
 * alone. Labels that hold none still get what REST covers when the day trips,
 * and the email says what is `still missing`.
 *
 * A check that could not run (Neon unavailable, out of time, REST fetch failed,
 * or REST incomplete) is silent and no problem unless it is a last look, and
 * the run then sends one `net_flow_repair_unchecked` message for all the last
 * looks it lost. REST incomplete is one of two things, and both write nothing:
 * a short minute REST has no flow for, which the repair would fill with zeros
 * (check 5), or a check 6 day whose labels hold a correction or do not trip.
 * The email gives the counts of whichever it was. Check 5's show whether the
 * skipped repair was a real outage's or only an edge. Check 6's show how many
 * trading minutes neither feed answers for; on a held correction they do not
 * say whether other minutes were also waiting to be repaired.
 *
 * A check that ran and failed for a reason that does not pass by itself (a read
 * rejected with anything but a `TransientDbError`, an unreadable answer, no
 * REST ticks, another day's ticks, a write rejected outright) is `failed` or
 * skipped, with its own alert on every look and the run `partial`; its text
 * says whether a later look comes. The write has no retry. One that Neon did
 * not answer (an error `isRetryableDbError` accepts, the 60 s abort included)
 * may still have landed: it is `write_uncertain`, with one warning, and stops
 * the later checks as a read's `TransientDbError` does.
 *
 * `spx_flow` is the sum of websocket SPX and SPXW, read against REST's SPX
 * (both chains). A source is checked against its stored rows, and written,
 * from its `checkFrom` session on (`NET_FLOW_SOURCES`); a day before it is a
 * SHADOW check: the same check against the websocket-only rebuild, since the
 * stored rows are still the REST cron's (for `spx_flow`, until Task 11's
 * commit B2 deletes the cron). A
 * shadow check NEVER writes: a trip is only a `net_flow_repair_would_write`
 * message and the report's `wouldInsert` and `wouldUpdate`. Its report carries
 * `shadow: true`, its alerts say so, and it reads no `flow_data`. It runs on
 * today and look 1 only, as a later look would repeat its report. Today's
 * check uses the same REST answers the history part fetched (before the
 * session filter); each earlier day costs one more fetch per source and no
 * history rows. The history part and the repair are independent: a rejected
 * history insert is recorded per ticker and the repair still runs, except
 * after a transient Neon failure, which skips it.
 *
 * Order: the last-look checks first (real look 3 and shadow look 1), then the
 * other earlier days oldest first (look 2, then look 1), then today, sources in
 * `NET_FLOW_SOURCES` order within each, so a stop seldom costs a last look. A
 * transient Neon failure on one of the repair's own reads (or a write Neon did
 * not answer) stops the repair: that check and every later one are
 * `neon_unavailable`, with no read. A time budget stops it too:
 * a check starts only while the run is under `REPAIR_TIME_BUDGET_MS` from the
 * handler's start, and every later check is `out_of_time`. A plain read
 * failure is `failed`, with its own alert, and the later checks still run. The
 * run's status is the worse of the two parts.
 * Spec: docs/superpowers/specs/2026-12-16-net-flow-repair-design.md.
 *
 * Environment: UW_API_KEY, CRON_SECRET
 */

import { tradingDaysBefore } from '../../src/data/marketHours.js';
import {
  cronJitter,
  mapWithConcurrency,
  uwFetch,
  withRetry,
} from '../_lib/api-helpers.js';
import { getDb, isRetryableDbError, withDbRetry } from '../_lib/db.js';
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
  REPAIR_LOOKBACK_DAYS,
  isBeforeCheckFrom,
  netFlowLabelGrid,
  netFlowTradingSpans,
} from '../_lib/net-flow-labels.js';
import type { NetFlowSource } from '../_lib/net-flow-labels.js';
import {
  REPAIR_START_DELAY_MS,
  SHADOW_NOTE,
  classifyShortMinutes,
  decideRepair,
  holdsCorrection,
  repairAlertText,
  repairWindow,
  repairedValues,
  shortMinuteCounts,
  summarizeRest,
  unansweredGapText,
  unansweredMinutes,
  valuesAsStored,
  zeroFilledMinutes,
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

/**
 * Which of the three trading days before today a check is for, nearest first.
 * `REPAIR_LOOKBACK_DAYS` is 3; the type keeps the three literals.
 */
type Look = 1 | 2 | 3;

/**
 * The run stops its later checks when the time budget is spent or when Neon
 * gave no answer (a read blip or a write that did not answer). The first to
 * happen names the run's `stopped early` item.
 */
type StopReason = 'Neon unavailable' | 'out of time';

/**
 * The run must end well inside the function's 300 s limit, because a run
 * killed at the limit sends no `net_flow_repair_unchecked`. A check starts only
 * while the run is under this budget, counted from the handler's start (the
 * history part and the earlier-day REST fetches included); every later check is
 * `out_of_time`. 150 s leaves room for the check already running: two reads that
 * each still succeed on `withDbRetry`'s third attempt (about 33 s each: three
 * 10 s attempts plus 1 s and 2 s of backoff) and a 60 s write abort, about 126 s,
 * so the run ends by about 276 s plus its alerts. The history part's own run
 * time was not measured: the metadata's `repairStartMs` records it.
 */
const REPAIR_TIME_BUDGET_MS = 150_000;

type RepairOutcome =
  | 'before_close'
  | 'holiday'
  | 'fetch_failed'
  | 'no_rest_ticks'
  | 'other_day'
  | 'neon_unavailable'
  | 'out_of_time'
  | 'rest_incomplete'
  | 'failed'
  | 'write_uncertain'
  | 'evaluated';

/**
 * What one source's check on one day found: one entry of the run's
 * `netFlowRepair` metadata, `netFlowRepair[source].today` or an element of
 * `netFlowRepair[source].previous` (look 1 first, only the looks checked).
 * Every outcome records the REST counts (zeros and nulls when the fetch
 * failed, or when reading the answer threw). `restOtherDay` is the first tick
 * `date` that is not the requested day, or null. `shortMinutesWithoutRest` and
 * the fields from `preOpenShortMinutes` through `changedWithoutShort` are
 * present only on `evaluated` and `write_uncertain`. `shortMinutes` is present
 * on those two, on `rest_incomplete`, and wherever check 6 listed a minute.
 * Check 5's `rest_incomplete` adds `restMissingMinutes` and `restFirstMissing`
 * and no other. Check 6, once it lists a minute, adds `unansweredMinutes`,
 * `firstUnanswered` and, when the labels held one, `heldCorrection`, whatever
 * the outcome (the stored read or the write can still fail). `inserted` and
 * `updated` are present only on an `evaluated` check that is not a shadow
 * check; `error` only on `failed` and `write_uncertain`; `shadow` only on a
 * shadow check, whatever its outcome; `look` only on an earlier day;
 * `lastLook` only on a last look (see `planChecks`).
 */
interface RepairReport {
  date: string;
  outcome: RepairOutcome;
  /** Which of the earlier days this is, nearest first; absent on today. */
  look?: Look;
  /**
   * Set only on a last look: no later run looks at this day again. Today is a
   * trading day, the run is at or after today's close cutoff plus
   * `REPAIR_START_DELAY_MS`, and the check is real on look 3 or shadow on look 1.
   */
  lastLook?: true;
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
  /** Always 0 on `evaluated`: check 5 ends the check first (`rest_incomplete`) when a short minute has no REST flow. */
  shortMinutesWithoutRest?: number;
  /** On check 5's `rest_incomplete` only: how many short minutes REST has no flow for. */
  restMissingMinutes?: number;
  /** On check 5's `rest_incomplete` only: the first of them, as an ISO instant. */
  restFirstMissing?: string;
  /** Check 6: how many trading minutes neither feed has an answer for. */
  unansweredMinutes?: number;
  /** The first of them, as an ISO instant. */
  firstUnanswered?: string;
  /** Set beside them when the stored labels already hold a correction. */
  heldCorrection?: true;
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

/**
 * Why a last look did not run, as the run message and `net_flow_repair_unchecked`
 * word it. A `REST incomplete` always carries the counts of the check that
 * ended it, check 5's or check 6's (the same values the report holds), and no
 * other reason carries any, so the email can give them with no fallback for a
 * missing one.
 */
type LostCause =
  | { reason: 'Neon unavailable' | 'out of time' | 'REST fetch failed' }
  | ({ reason: 'REST incomplete' } & Required<
      Pick<
        RepairReport,
        'shortMinutes' | 'restMissingMinutes' | 'restFirstMissing'
      >
    >)
  | {
      reason: 'REST incomplete';
      /** Check 6's `<gap>` (`unansweredGapText`). */
      gap: string;
      heldCorrection: boolean;
      /** With no correction held, these are all under the floor. */
      shortMinutes: number;
    };

interface RepairResult {
  report: RepairReport;
  /** The one Sentry message this source and day sends, or null. */
  alert: RepairAlert | null;
  /** Why the run is partial (the run message's reason), or null when the outcome is no problem. */
  problem: string | null;
  /**
   * Set only when this check is a last look that could not run (Neon
   * unavailable, out of time, REST fetch failed, REST incomplete): why. A
   * `REST incomplete` carries check 5's or check 6's counts (`LostCause`). It
   * has no alert of its own; `runRepair` names every such check in one
   * `net_flow_repair_unchecked` message. `problem` is set with it, and names
   * the reason only.
   */
  lost: LostCause | null;
  /**
   * One of this check's own reads was rejected with a `TransientDbError`, or
   * its write was not answered (`write_uncertain`): Neon is unwell, so the run
   * stops its later checks.
   */
  stop: boolean;
}

/** What `planChecks` lays out: one source on one day, as `evaluateRepair` takes it. */
interface Check {
  source: string;
  config: NetFlowSource;
  day: RepairDay;
  date: string;
  /** Set on an earlier day only. */
  look?: Look;
  /** See `RepairReport.lastLook`. */
  lastLook: boolean;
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

/** How an alert and a problem item name the day: `today`, or `look 2`. */
function dayLabel(a: Pick<Check, 'day' | 'look'>): string {
  return a.day === 'today' ? 'today' : `look ${a.look}`;
}

/**
 * What an alert says happens to the day next. Nothing in it asks anyone to
 * run anything: a day that is not on its last look is checked again by the
 * next run (today as look 1, an earlier day one look nearer its end), and a
 * last look says so, since no later run looks at it.
 */
function nextCheckSentence(a: Pick<Check, 'date' | 'lastLook'>): string {
  return a.lastLook
    ? `This was the last re-check of ${a.date}; no later run looks at it.`
    : `The next run re-checks ${a.date}.`;
}

/**
 * A failed or skipped check's alert: what happened, then `nextCheckSentence`.
 * A full stop is added after the detail only when it does not end in one.
 */
function problemAlert(
  kind: 'net_flow_repair_failed' | 'net_flow_repair_skipped',
  a: Check,
  detail: string,
  shadow: boolean,
): RepairAlert {
  const verb = kind === 'net_flow_repair_failed' ? 'failed' : 'skipped';
  const note = shadow ? ` ${SHADOW_NOTE}` : '';
  const stop = /[.!?]$/.test(detail) ? '' : '.';
  const day = dayLabel(a);
  return {
    kind,
    text: `net-flow repair ${verb} ${a.source} ${a.date} (${day})${note}: ${detail}${stop} ${nextCheckSentence(a)}`,
  };
}

/**
 * A rejection's text for a report and an alert. An empty message would leave
 * the alert reading "(today): . The next run", so it reads "unknown error".
 */
function errorMessage(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)) || 'unknown error';
}

/** The warning for a write Neon did not answer: it may have landed. */
function writeUncertainAlert(a: Check, message: string): RepairAlert {
  const day = dayLabel(a);
  return {
    kind: 'net_flow_repair_write_uncertain',
    text: `net-flow repair: ${a.source} ${a.date} (${day}): the save did not answer (${message}); it may have landed. ${nextCheckSentence(a)}`,
  };
}

/**
 * One source's check on one day, in the spec's order: out of time, Neon down,
 * holiday, too early, REST fetch failed, no REST ticks, a tick dated another
 * day, then the websocket read and the short minutes, check 5 (a short minute
 * REST has no flow for ends the check as `rest_incomplete`, before the stored
 * read and with no write), check 6's list of trading minutes neither feed has
 * an answer for, then the stored read (one, for check 6 and the decision both)
 * and the decision. A real check that trips then WRITES the decision's inserts
 * and updates (`writeNetFlowRepair`, one statement) and alerts
 * `net_flow_repaired` only when the statement's `RETURNING` rows hold one. A
 * day that does not trip calls no write.
 *
 * With a minute on check 6's list, the check ends `rest_incomplete` with no
 * write when the stored labels already hold a correction (`holdsCorrection`),
 * because this answer may put the websocket's lower total back, and also
 * when the day does not trip, because something is still missing. A day with
 * no correction that trips is written as usual, and its alert names what is
 * still missing.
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
 * A throw anywhere in it (a rejected read, a malformed row, an out-of-range
 * amount, a write rejected outright) is the `failed` outcome with an error
 * alert, never a throw out of the run, and the later checks still run: a
 * retry will not fix it, so it alerts on every look, with `nextCheckSentence`.
 *
 * Two things stop the run instead of failing the day. A read rejected with a
 * `TransientDbError`, a Neon blip that outlasted the read's retries, is
 * `neon_unavailable`. A write rejected with an error `isRetryableDbError`
 * accepts (the 60 s abort, a connection cut mid-request) is `write_uncertain`:
 * it may have landed, so it sends one warning, and a landed save the next look
 * finds nothing to change would otherwise go unannounced. Either way `stop`
 * tells the run to skip its later checks. A skipped check (`skip`) is
 * `neon_unavailable` or, past the time budget, `out_of_time`; the budget is
 * tested before everything else, the Neon stop next.
 *
 * `neon_unavailable`, `out_of_time`, a failed REST fetch on an earlier day and
 * `rest_incomplete` are silent, and no problem, while a later look covers the
 * day. On a last look (`a.lastLook`) they are a problem and the run names them
 * in its one `net_flow_repair_unchecked` message (`lost`). `rest_incomplete`
 * never sets `stop`, so the run's later checks go on, and it applies to a
 * shadow check as to a real one. A shadow check's stored side is the
 * recompute, so it never holds a correction. Today is never a last look, so
 * today's is silent: the next run re-checks the day as look 1, on a fresh REST
 * answer.
 *
 * Reading the REST answer is one of those throws, but it is caught early and
 * held: the silent checks (out of time, Neon down, holiday, too early) come
 * first, so an answer the repair cannot read stays silent on a day the repair
 * would not have looked at anyway. Only after them does the held error fail
 * the day.
 */
async function evaluateRepair(
  a: Check & {
    /** UW's answer for `date`, before any session filter; null when the fetch failed or was not made. */
    raw: NetPremTick[] | null;
    /**
     * Why this check does not run: the time budget is spent, or Neon is known
     * to be down (a history insert, an earlier check's read or an earlier
     * write failed without an answer): this check's reads would only wait out
     * the same outage. Null when it runs.
     */
    skip: 'out_of_time' | 'neon_unavailable' | null;
    nowMs: number;
  },
): Promise<RepairResult> {
  const { source, config, day, date, raw, skip, nowMs } = a;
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
  // What check 6 found, once it lists a minute. Every report after that carries
  // it, that of a failed stored read or write included.
  let holes: Pick<
    RepairReport,
    'shortMinutes' | 'unansweredMinutes' | 'firstUnanswered' | 'heldCorrection'
  > = {};
  // Every outcome ends here, once. So check 6's one warning is logged here: it
  // is logged whatever follows a listed minute, a failed stored read included.
  const done = (
    outcome: RepairOutcome,
    extra: Partial<RepairReport> = {},
    alert: RepairAlert | null = null,
    problem: string | null = null,
  ): RepairResult => {
    if (holes.unansweredMinutes != null) {
      logger.warn(
        { source, date, day, ...holes },
        'fetch-net-flow-history: websocket gap with no REST flow in a trading minute',
      );
    }
    return {
      report: {
        date,
        outcome,
        ...(day === 'previous' && a.look != null && { look: a.look }),
        ...(a.lastLook && { lastLook: true as const }),
        ...(shadow && { shadow: true as const }),
        ...restFields(summary),
        ...holes,
        ...extra,
      },
      alert,
      problem,
      lost: null,
      stop: false,
    };
  };
  /**
   * A check that could not run. Silent and no problem, unless it is a last
   * look: then it is a problem (naming `lost.reason` only), and `lost` carries
   * the cause for the run's one `net_flow_repair_unchecked` message. `extra`
   * adds report fields (check 5's counts; check 6's are `holes`).
   */
  const notChecked = (
    outcome:
      'neon_unavailable' | 'out_of_time' | 'fetch_failed' | 'rest_incomplete',
    lost: LostCause,
    extra: Partial<RepairReport> = {},
  ): RepairResult => {
    const result = done(outcome, extra);
    if (!a.lastLook) return result;
    return {
      ...result,
      problem: `not re-checked (${lost.reason})`,
      lost,
    };
  };
  const failed = (err: unknown): RepairResult => {
    const message = errorMessage(err);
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
    // The time budget first: it ends every check after it, even one that needs
    // no database. The Neon stop is next.
    if (skip === 'out_of_time') {
      return notChecked('out_of_time', { reason: 'out of time' });
    }
    if (skip === 'neon_unavailable') {
      return notChecked('neon_unavailable', { reason: 'Neon unavailable' });
    }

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
      // Today's fetch failure is already captured by the history part, and
      // tomorrow's run checks today again. An earlier day's fetch is not seen
      // by the history part, and a later look retries it; only on its last
      // look is it lost for good (logged by `fetchEarlierDay`).
      if (day === 'today') return done('fetch_failed');
      return notChecked('fetch_failed', { reason: 'REST fetch failed' });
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
    // Check 5. A short minute REST has no flow for would be replaced with
    // zeros (a short close minute is listed too: it is never written, but a
    // missing one shows REST's answer ended inside the minute before). Write
    // nothing: end the check here, before the stored read, on real and shadow
    // checks alike. It never sets `stop`, so the run's later checks go on.
    const missing = zeroFilledMinutes(summary.minutes, short);
    const firstMissing = missing[0];
    if (firstMissing != null) {
      const skipped = {
        shortMinutes: short.length,
        restMissingMinutes: missing.length,
        restFirstMissing: new Date(firstMissing).toISOString(),
      };
      logger.warn(
        { source, date, day, ...skipped },
        'fetch-net-flow-history: REST has no flow in a short minute; net-flow repair check skipped',
      );
      return notChecked(
        'rest_incomplete',
        { reason: 'REST incomplete', ...skipped },
        skipped,
      );
    }
    // Check 6. The trading minutes the websocket was silent in and REST has no
    // flow for: this answer cannot say what traded in them.
    const unanswered = unansweredMinutes(
      summary.minutes,
      ws.gaps,
      netFlowTradingSpans(date, config.tradesPreOpen),
    );
    const [firstUnanswered] = unanswered;
    if (firstUnanswered != null) {
      holes = {
        shortMinutes: short.length,
        unansweredMinutes: unanswered.length,
        firstUnanswered: new Date(firstUnanswered).toISOString(),
      };
    }
    const repaired = repairedValues(grid, ws.buckets, summary.minutes, short);
    const plain = repairedValues(grid, ws.buckets, summary.minutes, []);
    // A shadow day's stored side is the rollup's own rebuild: `flow_data` still
    // holds the REST cron's rows for this source.
    const stored = shadow
      ? valuesAsStored(plain)
      : await readStoredLabels(date, source);
    const decision = decideRepair({ grid, repaired, plain, stored });
    const gap = unansweredGapText(unanswered);
    if (gap != null) {
      const held = holdsCorrection(grid, plain, stored);
      if (held) holes.heldCorrection = true;
      // Labels that hold a correction are left alone, whether or not the day
      // would trip: rewriting them from this answer could undo it. Without one,
      // a day that trips is written below. Ending here, the check could not
      // finish, and like check 5 it never stops the run.
      if (held || !decision.tripped) {
        return notChecked('rest_incomplete', {
          reason: 'REST incomplete',
          gap,
          heldCorrection: held,
          shortMinutes: short.length,
        });
      }
    }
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
                look: a.look,
                inserted: decision.inserts.length,
                updated: decision.updates.length,
                short,
                decision,
                shadow,
                unanswered,
              }),
            }
          : null,
      );
    }
    // A day that does not trip writes nothing and has no write to call.
    let written: WriteOutcome = { inserted: [], updated: [] };
    if (decision.tripped) {
      try {
        written = await writeNetFlowRepair(date, source, [
          ...decision.inserts,
          ...decision.updates,
        ]);
      } catch (err) {
        // Neon gave no answer (the 60 s abort, a cut connection): the save may
        // have landed. Anything else was rejected outright and falls through to
        // the outer catch as `failed`.
        if (!isRetryableDbError(err)) throw err;
        const message = errorMessage(err);
        logger.warn(
          { err, source, date, day },
          'fetch-net-flow-history: net-flow repair write got no answer from Neon',
        );
        return {
          ...done(
            'write_uncertain',
            { ...found, error: message },
            writeUncertainAlert(a, message),
            // A problem only on a last look: elsewhere the next look covers it.
            a.lastLook ? 'save did not answer' : null,
          ),
          stop: true,
        };
      }
    }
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
              look: a.look,
              inserted,
              updated,
              short,
              decision,
              shadow,
              unanswered,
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
      return {
        ...notChecked('neon_unavailable', { reason: 'Neon unavailable' }),
        stop: true,
      };
    }
    return failed(err);
  }
}

/**
 * An earlier trading day's `net-prem-ticks` answer for one ticker, or null
 * when the fetch fails. Nothing is stored for that day (the history part's rows
 * are today's only), and the failure is not captured here: it is silent while a
 * later look covers the day, and on a last look it joins the run's one
 * `net_flow_repair_unchecked` message.
 */
async function fetchEarlierDay(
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
      'fetch-net-flow-history: earlier-day UW fetch failed',
    );
    return null;
  }
}

function sendRepairAlert(
  alert: RepairAlert,
  check: Check,
  shadow: boolean,
): void {
  Sentry.captureMessage(alert.text, {
    level: alert.kind === 'net_flow_repair_failed' ? 'error' : 'warning',
    tags: {
      component: 'rollups',
      alert: alert.kind,
      source: check.source,
      repair_day: check.day,
      ...(check.look != null && { repair_look: String(check.look) }),
      ...(shadow && { shadow: 'true' }),
    },
    fingerprint: ['net-flow-repair', alert.kind, check.source],
  });
}

/**
 * A last look the run could not make, as `sendUncheckedAlert` names it: the
 * cause (a `REST incomplete` with check 5's or check 6's counts) on the check's
 * source and day.
 */
type LostLook = LostCause & { source: string; date: string; shadow: boolean };

const CENTRAL_CLOCK = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago',
  hour: '2-digit',
  minute: '2-digit',
  // `h23`, not `hour12: false`: that can print `24:05` just after midnight.
  hourCycle: 'h23',
});

/** `HH:MM` of an ISO instant on the Central clock: two digits each, 24-hour (`08:10`, `00:05`, `14:51`). */
function centralClockOf(iso: string): string {
  return CENTRAL_CLOCK.format(new Date(iso));
}

/**
 * What follows check 6's `<gap>` in an email item. A held correction says why
 * nothing was changed. Without one the day did not trip, so its short minutes,
 * if any, are under the floor.
 */
function afterGapText(heldCorrection: boolean, shortMinutes: number): string {
  if (heldCorrection) {
    return "; the labels already differ from the websocket's totals, most likely from an earlier repair, so nothing was changed";
  }
  if (shortMinutes === 0) return '';
  if (shortMinutes === 1) return '; 1 other short minute, under the floor';
  return `; ${shortMinutes} other short minutes, all under the floor`;
}

/**
 * What an email item says in its parentheses: the reason, and on a `REST
 * incomplete` the counts of the check that ended it. Check 5 gives its counts
 * and the Central time of the first minute REST has no flow for; there "short
 * minutes" is always plural, as a minute with no REST flow can never start a
 * short run (`classifyShortMinutes`), so the set also holds a short minute that
 * has REST flow: at least two. Check 6 gives `<gap>`, then `afterGapText`.
 */
function lostCauseText(cause: LostCause): string {
  if (cause.reason !== 'REST incomplete') return cause.reason;
  if ('gap' in cause) {
    const rest = afterGapText(cause.heldCorrection, cause.shortMinutes);
    return `REST incomplete: ${cause.gap}${rest}`;
  }
  return `REST incomplete: ${cause.shortMinutes} short minutes, ${cause.restMissingMinutes} without REST flow, first ${centralClockOf(cause.restFirstMissing)} CT`;
}

/**
 * The one message per run for last looks the run could not make. It is the only
 * alert that is not per source and day: `lost` is every source whose last-look
 * check ended `neon_unavailable`, `out_of_time`, `fetch_failed` or
 * `rest_incomplete`, in plan order, and the fingerprint carries no source, so
 * the run's lost looks are one issue. A last look is the check no later run
 * repeats, which is why this one emails while the same outcome on an earlier
 * look stays silent. A last look that ended `failed`, `write_uncertain` or
 * skipped has its own alert and is not here. The text names no manual step:
 * nothing is asked of anyone.
 *
 * A `REST incomplete` item carries the counts of the check that ended it, so
 * the reader sees from the email alone why nothing was written, with no log to
 * open. Check 5's: how many minutes the repair would have fixed, how many of
 * them REST has no flow for, and the first of those in Central time (many more
 * short minutes than minutes without REST flow is a real outage, not only an
 * edge of one). Check 6's: how many trading minutes neither feed has an answer
 * for and the first of them, then either that the labels already hold a
 * correction, or how many other short minutes there were, if any, all under
 * the floor.
 *
 * A lost shadow check is marked `(shadow)` in the text. "Stay as their last
 * check left them" is true of a real check's `flow_data` rows only: a shadow
 * check reads and writes none, so the text says that only its report is
 * missing.
 */
function sendUncheckedAlert(lost: readonly LostLook[]): void {
  const kind: RepairAlertKind = 'net_flow_repair_unchecked';
  const items = lost
    .map((l) => {
      const name = l.shadow ? `${l.source} (shadow)` : l.source;
      return `${name} ${l.date} (${lostCauseText(l)})`;
    })
    .join(', ');
  const realDates = [
    ...new Set(lost.filter((l) => !l.shadow).map((l) => l.date)),
  ];
  const shadowed = lost.filter((l) => l.shadow).map((l) => l.source);
  const stays =
    realDates.length === 0
      ? ''
      : ` Labels of ${realDates.join(', ')} stay as their last check left them; no later run looks at them.`;
  const note =
    shadowed.length === 0
      ? ''
      : ` A shadow check reads and writes no flow_data, so for ${shadowed.join(', ')} only the report is missing.`;
  Sentry.captureMessage(
    `net-flow repair: the last re-check did not run for ${items}.${stays}${note}`,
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
 * The run's checks, in the order they run: every check that is a last look on a
 * trading day (a real look-3 check and a shadow look-1 check) first, then the
 * other earlier days oldest first (look 2, then look 1), then today's; sources
 * in `NET_FLOW_SOURCES` order within each. With SPX in shadow: SPY look 3, QQQ
 * look 3, SPX look 1, SPY look 2, QQQ look 2, SPY look 1, QQQ look 1, SPY
 * today, QQQ today, SPX today. So a stop seldom costs a last look. A holiday's
 * run keeps the order.
 *
 * A shadow check runs on today and look 1 only: it writes nothing, so a later
 * look would only repeat its report and its alert.
 *
 * A check is a last look (`lastLook`) when it fills its slot above AND the run
 * can be the last to see the day: today is a trading day, and the run is at or
 * after today's close cutoff plus `REPAIR_START_DELAY_MS` (the point from which
 * today's own check runs). A run on a holiday has none (the next trading day's
 * run checks the same three days), nor has a manual run before that point (the
 * scheduled run checks the same days after it).
 */
function planChecks(today: string, nowMs: number): Check[] {
  const earlierDates = tradingDaysBefore(today, REPAIR_LOOKBACK_DAYS);
  const grid = netFlowLabelGrid(today);
  const lastLookRun =
    grid.length > 0 &&
    nowMs >= repairWindow(grid, today).closeCutoffMs + REPAIR_START_DELAY_MS;
  const ranked: { check: Check; rank: [number, number, number] }[] = [];
  for (const [sourceIndex, [source, config]] of Object.entries(
    NET_FLOW_SOURCES,
  ).entries()) {
    for (const [index, date] of earlierDates.entries()) {
      const look = (index + 1) as Look;
      const shadow = isBeforeCheckFrom(config.checkFrom, date);
      if (shadow && look > 1) continue;
      const slot = shadow ? look === 1 : look === REPAIR_LOOKBACK_DAYS;
      ranked.push({
        check: {
          source,
          config,
          day: 'previous',
          date,
          look,
          lastLook: slot && lastLookRun,
        },
        rank: slot ? [0, 0, sourceIndex] : [1, -look, sourceIndex],
      });
    }
    ranked.push({
      check: { source, config, day: 'today', date: today, lastLook: false },
      rank: [2, 0, sourceIndex],
    });
  }
  ranked.sort(
    (x, y) =>
      x.rank[0] - y.rank[0] || x.rank[1] - y.rank[1] || x.rank[2] - y.rank[2],
  );
  return ranked.map((r) => r.check);
}

/**
 * Today's and the three earlier days' repair check for each source, with its
 * alerts sent, in the order `planChecks` gives. `results` holds the history
 * part's answers, which carry today's raw REST bodies. The earlier days' fetches,
 * one per check, go through the same in-flight cap of 3 as the history fetches,
 * before the first check.
 *
 * The checks run one after another. A source before its `checkFrom` is checked
 * in shadow (`evaluateRepair`): it fetches and reads the websocket like the
 * others, and only its stored side differs. The first read rejected with a
 * `TransientDbError`, or write Neon did not answer, stops the rest: that check
 * and every later one is `neon_unavailable` with no read, the way a failed
 * history insert stops them all up front. The time budget stops them too
 * (`out_of_time`): it is tested before every check, ahead of the Neon stop, and
 * once spent stays spent. Both stops are per-run locals. The first to happen
 * gives the run message its `stopped early` item.
 *
 * So a `neon_unavailable`, `out_of_time`, `fetch_failed` or `rest_incomplete`
 * check is silent and no problem while a later look covers it, and the run's
 * status comes from the problems alone. Each last look lost that way, whatever
 * caused it (its own read, an earlier check's stop, the time budget, the REST
 * fetch, REST's answer lacking flow in a short minute or in a trading minute
 * the websocket missed, or the history store's skip), is a problem, and one
 * `net_flow_repair_unchecked` message names them all. This runs before the
 * handler's `reportStoreFailures`, so a rethrow cannot cost the message.
 *
 * `nowMs` is one reading of the clock, taken before the earlier-day fetches, for
 * both "too early for today" and "is this run a last look".
 */
async function runRepair(a: {
  apiKey: string;
  today: string;
  results: readonly TickerResult[];
  neonDown: boolean;
  /** The handler's start, in epoch ms: the time budget counts from it. */
  startedMs: number;
}): Promise<{
  status: CronStatus;
  message: string | undefined;
  reports: Record<string, { today: RepairReport; previous: RepairReport[] }>;
}> {
  const nowMs = Date.now();
  const checks = planChecks(a.today, nowMs);
  const earlier = checks.filter((c) => c.day === 'previous');
  const answers = await mapWithConcurrency(earlier, 3, (c) =>
    fetchEarlierDay(a.apiKey, c.config.restTicker, c.date),
  );
  const earlierRaw = new Map<Check, NetPremTick[] | null>(
    earlier.map((c, i) => [c, answers[i] ?? null]),
  );

  const problems: string[] = [];
  const lost: LostLook[] = [];
  const todayReports: Record<string, RepairReport> = {};
  const previousReports: Record<string, RepairReport[]> = {};
  // Set by the first check whose own read hits a Neon blip (or whose write got
  // no answer), and by the first check that finds the time budget spent; later
  // checks see them as `skip`. An object, not `let`s, so the reads after the loop
  // are not narrowed to the initial values.
  const stop: {
    neon: boolean;
    outOfTime: boolean;
    reason: StopReason | null;
  } = { neon: false, outOfTime: false, reason: null };
  for (const check of checks) {
    if (Date.now() - a.startedMs >= REPAIR_TIME_BUDGET_MS) {
      stop.outOfTime = true;
    }
    let skip: 'out_of_time' | 'neon_unavailable' | null = null;
    if (stop.outOfTime) skip = 'out_of_time';
    else if (a.neonDown || stop.neon) skip = 'neon_unavailable';
    const raw =
      check.day === 'today'
        ? (a.results.find((r) => r.ticker === check.config.restTicker)?.raw ??
          null)
        : (earlierRaw.get(check) ?? null);
    const result = await evaluateRepair({ ...check, raw, skip, nowMs });
    if (skip === 'out_of_time') stop.reason ??= 'out of time';
    if (result.stop) {
      stop.neon = true;
      stop.reason ??= 'Neon unavailable';
    }
    const shadow = result.report.shadow === true;
    if (result.alert != null) sendRepairAlert(result.alert, check, shadow);
    if (result.problem != null) {
      problems.push(
        `${check.source} ${check.date} ${dayLabel(check)}: ${result.problem}`,
      );
    }
    if (result.lost != null) {
      lost.push({
        source: check.source,
        date: check.date,
        shadow,
        ...result.lost,
      });
    }
    if (check.day === 'today') {
      todayReports[check.source] = result.report;
    } else {
      const earlierReports = previousReports[check.source] ?? [];
      earlierReports.push(result.report);
      previousReports[check.source] = earlierReports;
    }
  }

  const reports: Record<
    string,
    { today: RepairReport; previous: RepairReport[] }
  > = {};
  for (const source of Object.keys(NET_FLOW_SOURCES)) {
    const today = todayReports[source];
    if (today == null) continue;
    reports[source] = {
      today,
      // Look 1 first, whatever order the checks ran in.
      previous: (previousReports[source] ?? []).sort(
        (x, y) => (x.look ?? 0) - (y.look ?? 0),
      ),
    };
  }

  if (lost.length > 0) sendUncheckedAlert(lost);
  let message: string | undefined;
  if (a.neonDown) {
    message = 'net-flow repair skipped: Neon unavailable';
  } else if (problems.length > 0 || stop.reason != null) {
    const items =
      stop.reason != null
        ? [...problems, `stopped early: ${stop.reason}`]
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
    // The repair's time budget counts from here, jitter included.
    const startedMs = Date.now();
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
    // last look lost either way alerts once for the run, here, so the
    // store-failure rethrow below cannot cost the message.
    const repairStartMs = Date.now() - startedMs;
    const repair = await runRepair({
      apiKey,
      today,
      results,
      neonDown: storeGate.transientError != null,
      startedMs,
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
        // Milliseconds after the handler's start when the repair began: what
        // the history part cost, which `REPAIR_TIME_BUDGET_MS` counts. Inside
        // `meta` in Axiom (not a top-level key).
        repairStartMs,
      },
    };
  },
  // Scheduled at 21:25 UTC, which is 16:25 ET in winter and 17:25 ET under
  // daylight time: 20 to 80 min past the market-hours gate's 16:05 ET
  // close-buffer. Disable the gate so the run actually happens (the cron
  // snapshot's whole purpose is post-close persistence).
  { marketHours: false },
);
