/**
 * The Lottery Finder detector's work on a fire, cut out of
 * api/cron/detect-lottery-fires.ts so it can also be run one fire at a time:
 * Pass 1 (detect, enrich, score), the two Take-It lookbacks, and Pass 2's
 * steps (anchors, macro, range_pos, cluster bonus, Take-It, GexBot). The INSERT
 * stays in the cron.
 *
 * Nothing here reads a run's clock for a time limit: the caller's deadlines
 * come in on the context. A service outside Vercel is to bundle this module, so
 * never import the API helpers barrel, the cron wrapper or Vercel's functions
 * package.
 */

import { getETDateStr } from '../../src/utils/timezone.js';
import {
  lookupAnchorLegs,
  type AnchorLegs,
  type AnchorRequest,
} from './anchor-legs.js';
import { CASH_INDEX_ROOTS } from './constants.js';
import { isRetryableDbError, withDbRetry } from './db.js';
import { DeadlineError, withDeadline } from './deadline.js';
import {
  getLatestGexbotSnapshotAt,
  mapToGexbotTicker,
  type FireTimeGexbotSnapshot,
} from './gexbot-queries.js';
import type logger from './logger.js';
import {
  detectChainFires,
  enrichFires,
  type LotteryFireRecord,
} from './lottery-finder.js';
import {
  EMPTY_MACRO,
  fetchMacroSnapshot,
  type DbClient,
  type MacroSnapshot,
} from './lottery-macro-snapshot.js';
import {
  isAlignedFire,
  scoreLotteryV2,
  weekdayOf,
  type LotteryScoreInput,
} from './lottery-score-weights-v2.js';
import { computeLotteryScore } from './lottery-score-weights.js';
import { PER_CHAIN_MIN_PRINTS, type ChainGroup } from './lottery-tick-scan.js';
import type { VersionedWeights } from './lottery-weights-loader.js';
import { Sentry } from './sentry.js';
import {
  scoreLottery,
  type RecentCofireRow,
  type RecentFireRow,
  type TakeitContextDeps,
  type TakeitDetectContext,
} from './takeit-detect.js';
import type { LotteryAlertRow } from './takeit-features.js';
import {
  fetchTickerFlowSeries,
  flowAtFireTime,
  type TickerFlowSeries,
} from './ticker-flow-snapshot.js';
import { parseUwHttpStatus, withRetry } from './uw-fetch.js';
import {
  computeRangePos,
  fetchStockCandles1m,
  type UWStockCandle,
} from './uw-stock-candles.js';

/** What a run counts. createLotteryRunCounters() starts every one empty. */
export interface LotteryRunCounters {
  // Every fire the detector found, the OUT_OF_UNIVERSE ones (never scored or
  // written) included.
  totalFires: number;
  inserted: number;
  skippedShort: number;
  skippedNoOi: number;
  // GexBot lookup counters (migration #181). Same observability shape
  // as detect-silent-boom — a successful-but-null return is the silent
  // failure mode, so without these counts we have no signal when
  // GexBot polling regresses or the freshness window starts missing.
  gexHits: number;
  gexMisses: number;
  gexOutOfUniverse: number;
  // GexBot lookups that threw. They still count in gexMisses (no
  // snapshot bound), so hits + misses + out-of-universe stays one per
  // fire; this is the subset that failed rather than found nothing.
  gexLookupFailures: number;
  // Fires whose macro snapshot lookup threw and fell back to EMPTY_MACRO:
  // no tide or flow diffs, no SPX spot exposures, no strike GEX, and
  // direction_gated false.
  macroSnapshotFailures: number;
  // Fires whose Take-It scoring threw although the run had a Take-It
  // context (scoreLottery caught it and sent the Sentry event): written
  // with takeit_* NULL.
  takeitScoreFailures: number;
  // Ticker-days whose flow series failed or was skipped this run. Their
  // fires are still written, with cum_ncp/cum_npp NULL and so no V2
  // score (a fire with no flow isn't aligned). The empty series is
  // cached, so the ticker's other fires don't retry. The cron reports
  // them once per run, after its insert loop:
  //   - a deadline or transient (Neon) failure: warning, 'partial'. The
  //     second one opens the breaker, and so does a phase budget that
  //     slow answers have spent, or a run that is 30 s old: the remaining
  //     ticker-days are skipped (nextFlowSeriesDeadlineMs,
  //     ticker-flow-snapshot.ts, has the numbers and why). A skip is
  //     reported like a failure, under the same fingerprint, and its
  //     message says "skipped" when nothing failed;
  //   - any other error (a broken query): error, the run reports 'error'.
  flowSeriesFailures: number;
  flowSeriesSkippedBreaker: number;
  flowSeriesGenuineFailures: number;
  // Time spent waiting on flow series, against the phase budget.
  flowSeriesSpentMs: number;
  firstFlowSeriesError: {
    ticker: string;
    date: string;
    error: string;
  } | null;
  firstFlowSeriesGenuineError: {
    ticker: string;
    date: string;
    err: unknown;
  } | null;
  // Candle lookups this run, one per ticker-day: UW failures (deadline
  // included), days UW returned no candles for, cash-index days skipped
  // by design, days skipped once the breaker opened, and days skipped
  // because deadlines.candlesAllowed() said no (for the cron: the run was
  // past CANDLE_RUN_CUTOFF_MS). All go in the Axiom payload (→ `meta`).
  // Failures and empty days each raise one Sentry warning per run, after the
  // insert loop, and all but the index skips make a run that wrote fires
  // 'partial' (see the cron's Status comment). A cutoff skip alone raises no
  // warning: the counter and the status show it.
  candleFetchFailures: number;
  candleFetchEmpty: number;
  candleFetchSkippedIndex: number;
  candleFetchSkippedBreaker: number;
  candleFetchSkippedCutoff: number;
  candleBreakerOpen: boolean;
  firstCandleFetchError: {
    ticker: string;
    date: string;
    error: string;
  } | null;
  firstCandleFetchEmpty: { ticker: string; date: string } | null;
  anchorsFound: number;
  anchorsMissing: number;
  anchorsNoCode: number;
}

export function createLotteryRunCounters(): LotteryRunCounters {
  return {
    totalFires: 0,
    inserted: 0,
    skippedShort: 0,
    skippedNoOi: 0,
    gexHits: 0,
    gexMisses: 0,
    gexOutOfUniverse: 0,
    gexLookupFailures: 0,
    macroSnapshotFailures: 0,
    takeitScoreFailures: 0,
    flowSeriesFailures: 0,
    flowSeriesSkippedBreaker: 0,
    flowSeriesGenuineFailures: 0,
    flowSeriesSpentMs: 0,
    firstFlowSeriesError: null,
    firstFlowSeriesGenuineError: null,
    candleFetchFailures: 0,
    candleFetchEmpty: 0,
    candleFetchSkippedIndex: 0,
    candleFetchSkippedBreaker: 0,
    candleFetchSkippedCutoff: 0,
    candleBreakerOpen: false,
    firstCandleFetchError: null,
    firstCandleFetchEmpty: null,
    anchorsFound: 0,
    anchorsMissing: 0,
    anchorsNoCode: 0,
  };
}

/** What the pipeline needs besides the fires. The caller builds it. */
export interface LotteryScoringContext {
  db: DbClient;
  apiKey: string;
  logger: typeof logger;
  /** Names the caller in log messages and Sentry `cron` tags. */
  source: string;
  deadlines: {
    /** The next flow series' deadline, or null to stop asking. */
    flowSeriesMs: () => number | null;
    /** Whether a stock candle lookup may still start. */
    candlesAllowed: () => boolean;
  };
  /**
   * `active` scores the feed. `takeit` scores nothing: Take-It's `score` input
   * is the V1 formula (`computeLotteryScore`), which its model was trained on,
   * not any version in the weights store. The slot stays until Phase 3 of spec
   * 2027-01-01-takeit-score-input-design.md removes it. Never mutate either:
   * the loader's cache shares them.
   */
  weights: { active: VersionedWeights; takeit: VersionedWeights };
  takeitCtx: TakeitDetectContext | null;
  /** Ticker-day net-flow series, keyed `${ticker}_${date}`. */
  tickerFlowCache: Map<string, TickerFlowSeries>;
  /** Ticker-day 1-min stock candles, keyed `${ticker}_${date}`. */
  candleCache: Map<string, UWStockCandle[]>;
  counters: LotteryRunCounters;
  /** Stage times in ms. */
  stageMs: {
    pass1Flow: number;
    anchors: number;
    pass2: number;
    insert: number;
    candles: number;
  };
}

/** One fire after Pass 1. */
export interface PreparedFire {
  rec: LotteryFireRecord;
  /**
   * The feed's score: V2 by the `active` weights version, null for a fire
   * against the ticker's flow. Not Take-It's `score` input, which
   * scoreFireTakeit computes by the V1 formula.
   */
  score: number | null;
  isAligned: boolean;
  cumNcpAtFire: number | null;
  cumNppAtFire: number | null;
}

/**
 * Pass 1 for one record: the flow at the fire's own trigger, its alignment,
 * and its V2 score by `active`. That is the feed's score only: Take-It was
 * trained on the V1 formula, which reads the entry price, so scoreFireTakeit
 * computes its input from the record it is given. A series that fails or is
 * past the deadline is counted, not thrown: the fire gets null flow.
 */
export async function scoreFireRecord(
  ctx: LotteryScoringContext,
  rec: LotteryFireRecord,
): Promise<PreparedFire> {
  const { counters } = ctx;
  const { active } = ctx.weights;

  // Snapshot the ticker cumulative net call/put premium at fire
  // time. Cached per (ticker, date) so multiple fires reuse one SQL
  // fetch + binary-search.
  const flowCacheKey = `${rec.underlyingSymbol}_${rec.date}`;
  let flowSeries = ctx.tickerFlowCache.get(flowCacheKey);
  if (flowSeries == null) {
    flowSeries = { ts: [], cumNcp: [], cumNpp: [] };
    const flowDeadlineMs = ctx.deadlines.flowSeriesMs();
    if (flowDeadlineMs == null) {
      counters.flowSeriesSkippedBreaker += 1;
    } else {
      const flowStartedAt = performance.now();
      try {
        flowSeries = await withDeadline(
          fetchTickerFlowSeries(ctx.db, rec.underlyingSymbol, rec.date),
          flowDeadlineMs,
          'ticker flow series',
        );
      } catch (err) {
        if (err instanceof DeadlineError || isRetryableDbError(err)) {
          // Neon slow or blipping: counts toward the breaker.
          counters.flowSeriesFailures += 1;
          counters.firstFlowSeriesError ??= {
            ticker: rec.underlyingSymbol,
            date: rec.date,
            error: err instanceof Error ? err.message : String(err),
          };
        } else {
          // A broken query fails fast; keep asking so the count
          // shows its reach.
          counters.flowSeriesGenuineFailures += 1;
          counters.firstFlowSeriesGenuineError ??= {
            ticker: rec.underlyingSymbol,
            date: rec.date,
            err,
          };
        }
      } finally {
        counters.flowSeriesSpentMs += performance.now() - flowStartedAt;
      }
    }
    ctx.tickerFlowCache.set(flowCacheKey, flowSeries);
  }
  const { cumNcp: cumNcpAtFire, cumNpp: cumNppAtFire } = flowAtFireTime(
    flowSeries,
    rec.triggerTimeCt,
  );

  // V2 score — null for misaligned fires or DTE > 3.
  // applyEmpiricalBonuses is NOT called: V2's quintile weights for
  // vol/OI already encode the same population signal; calling
  // applyEmpiricalBonuses on top would double-count the vol/OI
  // bonus and inflate scores systematically.
  const isAligned = isAlignedFire(rec.optionType, cumNcpAtFire, cumNppAtFire);
  const scoreInput: LotteryScoreInput = {
    ticker: rec.underlyingSymbol,
    tod: rec.tod,
    dte: rec.dte,
    volOiWindow: rec.triggerVolToOiWindow,
    gammaAtTrigger: rec.triggerGamma ?? null,
    triggerAskPct: rec.triggerAskPct,
    optionType: rec.optionType,
    isAligned,
    dayOfWeek: weekdayOf(rec.date),
    // NOTE: Phase D context features (spxSpotCharmOi, spxSpotVannaOi,
    // mktTideNcp, mktTideNpp, mktTideDiff, mktTideOtmDiff,
    // spxSpotGammaOi) removed 2026-05-23, after a walk-forward run read them
    // as overfit (+0.099 OOS Sharpe gain from removal). That v22 run had a
    // time-unit bug, found later: it read pandas 3 timestamps as ns, which
    // broke its cluster bonus. The figure is due to be re-checked.
  };
  const score = scoreLotteryV2(active.weights, scoreInput);

  return {
    rec,
    score,
    isAligned,
    cumNcpAtFire,
    cumNppAtFire,
  };
}

/**
 * Pass 1 over scanned chains: detect each eligible chain's fires, enrich
 * them, drop the out-of-universe ones and score the rest, in group order.
 * `priorByChain` is each chain's latest fire (epoch ms), which seeds its
 * cooldown.
 */
export async function prepareFires(
  ctx: LotteryScoringContext,
  groups: ReadonlyMap<string, ChainGroup>,
  priorByChain: ReadonlyMap<string, number>,
): Promise<PreparedFire[]> {
  const { counters } = ctx;
  const preparedFires: PreparedFire[] = [];
  for (const g of groups.values()) {
    if (g.ticks.length < PER_CHAIN_MIN_PRINTS) {
      counters.skippedShort += 1;
      continue;
    }
    if (g.oi <= 0) {
      counters.skippedNoOi += 1;
      continue;
    }

    // Session day + DTE are derived from the fire's OWN timestamp in ET,
    // NOT the cron's ctx.today (the cron-RUN wall-clock ET date). On a late
    // or retried run — or any tick firing after the ET date rolls relative
    // to the trade window — that date would file the fire under the wrong
    // day and skew dte by one. The read endpoints filter `date = ...::date`
    // off the same per-fire timestamp, so deriving the stamp from the
    // tick keeps insert and read aligned. The group-level value seeds
    // detection (detectChainFires + classifyMode gate on dte); it's taken
    // from the chain's first tick. Each fire's own date/dte is re-derived
    // per-fire below (rare cross-midnight chains). g.expiry is the raw
    // YYYY-MM-DD string from `expiry::text` so no driver-side TZ round-trip
    // can shift the date.
    //
    // NOTE: the cron's ctx.today stays the run-scoped key for cooldown/dedup
    // seeding and the PIT win-rate + feed-tier monitor queries — only the
    // PER-FIRE stamped date/dte move to the fire timestamp.
    const firstTick = g.ticks[0]!;
    const tradeDateStr = getETDateStr(firstTick.executedAt);
    const expiryStr = g.expiry;
    const dte = daysBetween(tradeDateStr, expiryStr);

    const priorMs = priorByChain.get(g.optionChain) ?? null;
    const fires = detectChainFires(g.ticks, g.oi, dte, priorMs);
    if (fires.length === 0) continue;
    counters.totalFires += fires.length;

    const records = enrichFires(fires, {
      date: tradeDateStr,
      optionChainId: g.optionChain,
      underlyingSymbol: g.ticker,
      optionType: g.optionType,
      strike: g.strike,
      expiry: expiryStr,
      dte,
    });
    // Suppress fires the universe doesn't claim — keeps the table
    // focused on Mode A + Mode B and prevents far-OTM stock chains
    // from polluting the UI.
    const inUniverse = records.filter((r) => r.mode !== 'OUT_OF_UNIVERSE');
    if (inUniverse.length === 0) continue;

    for (const rec of inUniverse) {
      // Re-derive THIS fire's session day + dte from its OWN trigger
      // timestamp in ET (not the chain-level firstTick day, and never
      // the run's date). For the overwhelmingly common case where all of a
      // chain's fires share one ET day this is a no-op vs the group
      // value; it only diverges for a chain that straddles the ET
      // midnight boundary. Mutating rec here keeps every downstream
      // consumer (INSERT date/dte binds, takeit row, cache keys) on the
      // per-fire stamp.
      rec.date = getETDateStr(rec.triggerTimeCt);
      rec.dte = daysBetween(rec.date, expiryStr);

      preparedFires.push(await scoreFireRecord(ctx, rec));
    }
  }
  return preparedFires;
}

/** The table Take-It's same-type read goes to. */
export type LotteryFiresTable =
  'lottery_finder_fires' | 'lottery_finder_fires_shadow';

/**
 * The two recent-fire reads behind Take-It's sequential features, as
 * loadTakeitDetectContext takes them. Each looks back `lookbackMin` minutes
 * from `asOfIso`, not from the database's clock, and has no upper bound. The
 * same-type read goes to `firesTable`; the co-fire read is always
 * silent_boom_alerts.
 *
 * Both carry a `date` bound from `today` (an ET date) too: it is the leading
 * column of the (date, trigger_time_ct) and (date, bucket_ct) indexes, so the
 * scan is a two-day range instead of the whole index (planner cost ~41,500 →
 * ~190, 2026-10-28). That makes them sub-second, so each gets one retry for a
 * Neon blip (after a 1 s backoff). No per-attempt cap: the 5 s prefetch
 * deadline bounds the total, and a cap would turn a slow success into a
 * failure plus a second, uncancelled copy of the query on Neon. Yesterday is
 * included so a lookback that crosses ET midnight still sees its fires.
 */
export function lotteryTakeitLookbacks(
  db: DbClient,
  today: string,
  asOfIso: string,
  firesTable: LotteryFiresTable,
): Pick<
  TakeitContextDeps,
  'fetchRecentSameType' | 'fetchRecentOtherTypeByChain'
> {
  // Two literal statements, one per table: a table name is never
  // interpolated. Change one and the other with it.
  const readSameType = (lookbackMin: number) =>
    firesTable === 'lottery_finder_fires_shadow'
      ? db`
          SELECT trigger_time_ct AS fire_time, underlying_symbol, option_type
          FROM lottery_finder_fires_shadow
          WHERE date >= ${today}::date - 1
            AND trigger_time_ct >= ${asOfIso}::timestamptz - (${lookbackMin}::int * INTERVAL '1 minute')
        `
      : db`
          SELECT trigger_time_ct AS fire_time, underlying_symbol, option_type
          FROM lottery_finder_fires
          WHERE date >= ${today}::date - 1
            AND trigger_time_ct >= ${asOfIso}::timestamptz - (${lookbackMin}::int * INTERVAL '1 minute')
        `;
  return {
    fetchRecentSameType: async (lookbackMin) =>
      (await withDbRetry(
        () => readSameType(lookbackMin),
        1,
      )) as RecentFireRow[],
    // Pulls underlying_symbol + option_type too so the same row
    // set powers both the chain-keyed cofire map AND the
    // sibling-chain (ticker+dir) cofire map. One round-trip.
    fetchRecentOtherTypeByChain: async (lookbackMin) =>
      (await withDbRetry(
        () => db`
          SELECT
            option_chain_id,
            underlying_symbol,
            option_type,
            bucket_ct AS fire_time
          FROM silent_boom_alerts
          WHERE date >= ${today}::date - 1
            AND bucket_ct >= ${asOfIso}::timestamptz - (${lookbackMin}::int * INTERVAL '1 minute')
        `,
        1,
      )) as RecentCofireRow[],
  };
}

// ============================================================
// Pass 2: the steps between a scored fire and its INSERT
// ============================================================

// Deadline for one UW candle lookup (range_pos), retry included. The cron
// runs the lookups one at a time inside Pass 2, ahead of each fire's INSERT;
// maxDuration is 60 s (vercel.json), and a run killed mid-Pass-2 loses
// its remaining INSERTs. Unbounded, one stalled lookup could hold the
// run well past that: each UW semaphore wait alone can take 15–30 s,
// and the 15 s UW timeout can hit twice with the retry (the deadline
// now bounds all of it). Sentry's per-ticker `ohlc/1m` p99 over 3 days
// is 0.4–2.5 s, so 5 s only cuts off a stall. The deadline error has
// no UW status, so it opens the breaker: a stall costs a run
// at most 5 s, once, and the remaining ticker-days are skipped with
// range_pos NULL. The losing uwFetch keeps running until its own 15 s
// abort, holding one UW semaphore slot until its finally releases it
// (the slot's lease expires after 30 s regardless). A timeout knob:
// change it with care.
export const CANDLE_FETCH_DEADLINE_MS = 5_000;

// How far into a cron run (the wrapper's clock, `Date.now() - startTimeMs`,
// the same one the flow series cutoff reads) Pass 2 still starts a candle
// lookup: the cron's deadlines.candlesAllowed turns false here. The 5 s
// deadline caps each lookup, but the breaker opens only on a
// failure, so a run of slow answers just under it is capped by nothing, and
// the per-fire INSERTs share the same Pass 2 and the same 60 s. Past this mark
// the lookups stop: a fire is written without range_pos, as after a failed
// lookup (range_pos is research-only), and the skip is counted. A lookup
// started at the mark ends by 50 s at the latest, which leaves 10 s of the
// 60 s for the remaining INSERTs, which are never skipped. Stops candle
// lookups only; the flow series have their own 30 s mark.
export const CANDLE_RUN_CUTOFF_MS = 45_000;

// Cluster bonus constants — V2.2 Phase C.4
// (spec: docs/tmp/v22-co-fire-analysis-2026-05-22.md).
// Non-monotonic: peak lift at 2-4 tickers; 5+ dilutes back toward baseline.
const CLUSTER_WINDOW_MS = 5 * 60 * 1_000; // 5 minutes in milliseconds
const CLUSTER_BONUS_ISOLATED = 0; // cluster_size 1
const CLUSTER_BONUS_PAIR = 1; // cluster_size 2
const CLUSTER_BONUS_SMALL = 2; // cluster_size 3-4 (peak empirical lift)
const CLUSTER_BONUS_LARGE = 1; // cluster_size 5+ (signal dilutes)

// Phase 4 direction gate (spec:
// docs/superpowers/specs/silent-boom-direction-gate-and-trail-ui-2026-05-14.md).
// V2.2 Phase C.9 ASYMMETRIC FIX (2026-05-22, audit memo:
// docs/tmp/v22-direction-gate-audit-2026-05-22.md):
//
// Original gate flagged BOTH counter-trend puts (otm > +150M)
// AND counter-trend calls (otm < -150M). The 30-day audit
// revealed the put side was catastrophically wrong:
//   Gated puts (otm > +150M): mean +1950% — BEST cohort
//   Gated calls (otm < -150M): mean +21.9% vs ungated +83.1%
//                              — gate correctly demotes calls
//
// Put gate removed. Call gate kept. See audit memo for full
// bucket-level breakdown. STRICT < per spec — exactly -T is NOT
// gated.
export const LOTTERY_DIRECTION_GATE_T = 150_000_000;

/** The key a fire's anchor request and answer go by. */
export function anchorKey(rec: LotteryFireRecord): string {
  return `${rec.optionChainId}|${rec.triggerTimeCt.toISOString()}`;
}

export interface FireAnchors {
  /**
   * Each asked fire's anchor by anchorKey: null when it had no anchor print.
   * Empty after a failed lookup.
   */
  byKey: Map<string, AnchorLegs | null>;
  /** What the lookup rejected with, or null when it answered. */
  error: unknown | null;
}

/**
 * Anchor print + spread legs, one batched lookup for all of `recs`.
 *
 * The anchor is the top price × size print on the fire's own chain in
 * [trigger − 30 s, trigger + 30 s). Its exchange trade code says whether it
 * was one leg of a spread, and for a spread leg the lookup also groups the
 * other legs (spec 2026-10-28-classifier-replacement-design.md, migration #197
 * columns; it replaces the Railway classifier, whose four migration #160
 * columns are no longer written). At most two queries for the whole batch
 * (R5), made before any INSERT. Fires that will hit ON CONFLICT are looked up
 * too: they can't be told apart in advance, and in a batch they cost nothing
 * extra.
 *
 * A fire with no anchor print gets NULL columns, and that is not a failure
 * (counted as anchorsMissing; an anchor whose print has no trade code is
 * counted as anchorsNoCode). A failed lookup also leaves the columns NULL, on
 * every fire, so it is reported apart: a Sentry event and a log line named
 * anchor_legs.lookup_failed here, and `error` for the caller (the cron puts it
 * in the run payload as anchorLookupError and reports 'partial' when the run
 * wrote fires). It is never thrown.
 *
 * Retry budget: the two queries take 7–40 ms warm and ~0.4 s cold (EXPLAIN on
 * prod, 2026-10-29), so a 5 s attempt cap only cuts off a stall. With one
 * retry the worst case is 5 + 1 + 5 = 11 s ahead of the INSERTs, inside the
 * 60 s maxDuration that the cron's setup and Pass 2 share.
 */
export async function lookupFireAnchors(
  ctx: LotteryScoringContext,
  recs: readonly LotteryFireRecord[],
): Promise<FireAnchors> {
  const { counters } = ctx;
  const anchorRequests: AnchorRequest[] = recs.map((rec) => {
    const triggerMs = rec.triggerTimeCt.getTime();
    return {
      key: anchorKey(rec),
      // The ticker and chain exactly as the tick scan read them from
      // ws_option_trades; the anchor query matches both.
      ticker: rec.underlyingSymbol,
      optionChain: rec.optionChainId,
      windowStart: new Date(triggerMs - 30_000),
      windowEnd: new Date(triggerMs + 30_000),
    };
  });
  let anchorsByKey = new Map<string, AnchorLegs | null>();
  let lookupError: unknown = null;
  try {
    anchorsByKey = await withDbRetry(
      () => lookupAnchorLegs(anchorRequests),
      1,
      5_000,
    );
  } catch (err) {
    // A rejection with no value must still read as a failure.
    lookupError = err ?? new Error(String(err));
    // An exhausted Neon blip degrades quietly (warning); anything else
    // is a broken query and pages (error). Either way the fires are
    // still written.
    const transient = isRetryableDbError(err);
    const detail = { err, fires: anchorRequests.length, transient };
    const message = `${ctx.source}: anchor_legs.lookup_failed; fires written without anchor legs`;
    if (transient) ctx.logger.warn(detail, message);
    else ctx.logger.error(detail, message);
    Sentry.captureException(err, {
      level: transient ? 'warning' : 'error',
      fingerprint: [ctx.source, 'anchor_legs.lookup_failed'],
      tags: {
        'cron.job': ctx.source,
        'cron.anomaly': 'anchor_legs.lookup_failed',
      },
      extra: { fires: anchorRequests.length },
    });
  }
  // The counts take every looked-up fire, including fires that then hit
  // ON CONFLICT, not inserted rows. anchorsNoCode is the anchors found whose
  // print carried no trade code (legKind null): they keep their anchor id but
  // anchor_leg_kind is NULL. A failed lookup leaves the map empty, so a
  // failure never counts as missing.
  let found = 0;
  for (const anchor of anchorsByKey.values()) {
    if (anchor == null) continue;
    found += 1;
    if (anchor.legKind == null) counters.anchorsNoCode += 1;
  }
  counters.anchorsFound += found;
  counters.anchorsMissing += anchorsByKey.size - found;
  return { byKey: anchorsByKey, error: lookupError };
}

/**
 * The macro snapshot as of the fire. A transient flow_data / spot_exposures
 * issue must not drop the fire. Macro sets direction_gated and feeds the
 * Take-It row, but the fire is the load-bearing record, so a reject answers
 * EMPTY_MACRO (direction_gated false, Take-It without macro). The fallback is
 * counted (macroSnapshotFailures), which makes the cron's run 'partial'.
 */
export async function fetchFireMacro(
  ctx: LotteryScoringContext,
  rec: LotteryFireRecord,
): Promise<MacroSnapshot> {
  try {
    // As-of MUST be THIS fire's own trigger time — not the chain's
    // first-tick executedAt. A 2nd fire on the chain (or any fire
    // after the window's first tick) would otherwise snapshot macro
    // (market-tide diff, SPX gamma, strike GEX) AND the
    // direction_gated (Market-Tide-OTM) decision at a stale time.
    // Silent Boom already does this per-fire (tideDiffAt(bucketTs)).
    return await fetchMacroSnapshot(ctx.db, rec, rec.triggerTimeCt);
  } catch (macroErr) {
    ctx.counters.macroSnapshotFailures += 1;
    ctx.logger.warn(
      { err: macroErr, optionChain: rec.optionChainId },
      `${ctx.source} macro snapshot failed; using EMPTY_MACRO`,
    );
    // Surface to Sentry — prior to 2026-05-19 this was logger-only,
    // so a sustained macro-fetch outage silently degraded every
    // fire on that day to EMPTY_MACRO (no tide or flow diffs, no SPX
    // spot exposures, no strike GEX). Score quality regressions were
    // invisible.
    Sentry.captureException(macroErr, {
      level: 'warning',
      tags: {
        cron: ctx.source,
        stage: 'macro_snapshot',
      },
      extra: { optionChain: rec.optionChainId },
    });
    return EMPTY_MACRO;
  }
}

/**
 * Range position: the fire's spot in its underlying's session range up to the
 * trigger, from 1-min stock candles cached per ticker-day, so fires on the same
 * ticker share one UW lookup. Written to the row for research: nothing in the
 * UI or V2 scoring reads it, api/lottery-export.ts still passes it through via
 * f.*, and the ml/ research scripts read it. With no candles (index root, UW
 * failure, deadline, empty day, breaker skip, deadlines.candlesAllowed false)
 * it is null and the fire is still written. A failed or skipped lookup caches
 * [] so it isn't retried per fire.
 *
 * A cached entry is only good for fires triggered before its lookup: its bars
 * stop there, so a later fire would get a range_pos from a partial session,
 * with no error. A caller whose context outlives one run must evict it (the
 * cron's context lasts one run).
 */
export async function fetchFireRangePos(
  ctx: LotteryScoringContext,
  rec: LotteryFireRecord,
): Promise<number | null> {
  const { counters } = ctx;
  const cacheKey = `${rec.underlyingSymbol}_${rec.date}`;
  let candles = ctx.candleCache.get(cacheKey);
  if (candles == null) {
    candles = [];
    if (CASH_INDEX_ROOTS.has(rec.underlyingSymbol)) {
      // UW answers 422, code `cboe_index_access_missing` ("Prices for
      // the CBOE index SPXW require provisioned access and CBOE
      // approval."), for index roots (spec
      // uw-api-ws-alignment-2026-10-23.md, D8), so don't ask:
      // range_pos stays null for these fires by design.
      counters.candleFetchSkippedIndex += 1;
    } else if (counters.candleBreakerOpen) {
      counters.candleFetchSkippedBreaker += 1;
    } else if (!ctx.deadlines.candlesAllowed()) {
      // The empty array cached below makes the rest of this
      // ticker-day's fires skip it too, uncounted.
      counters.candleFetchSkippedCutoff += 1;
    } else {
      const candleStartedAt = performance.now();
      try {
        // One at a time on purpose: every UW call shares the global
        // 3-slot concurrency semaphore with the other crons.
        candles = await withDeadline(
          withRetry(
            () =>
              fetchStockCandles1m(ctx.apiKey, rec.underlyingSymbol, rec.date),
            1,
          ),
          CANDLE_FETCH_DEADLINE_MS,
          'stock candle fetch',
        );
        if (candles.length === 0) {
          counters.candleFetchEmpty += 1;
          counters.firstCandleFetchEmpty ??= {
            ticker: rec.underlyingSymbol,
            date: rec.date,
          };
        }
      } catch (err) {
        counters.candleFetchFailures += 1;
        const error = err instanceof Error ? err.message : String(err);
        counters.firstCandleFetchError ??= {
          ticker: rec.underlyingSymbol,
          date: rec.date,
          error,
        };
        // A definite 4xx (unknown ticker, plan or auth) is about this
        // one request. Anything else (5xx, 429, timeout, network, an
        // unreadable body, the deadline) means UW itself is
        // struggling: stop asking for the rest of the run so stalls
        // can't eat the minute.
        const status = parseUwHttpStatus(error);
        if (status == null || status >= 500 || status === 429) {
          counters.candleBreakerOpen = true;
        }
      }
      // Only lookups that went out count; skips cost nothing.
      ctx.stageMs.candles += performance.now() - candleStartedAt;
    }
    ctx.candleCache.set(cacheKey, candles);
  }
  return computeRangePos(candles, rec.triggerTimeCt, rec.spotAtFirst);
}

/** A scored fire's ticker, time and feed score: what the cluster bonus reads. */
export interface CommittedFireEntry {
  ticker: string;
  triggerTimeMs: number;
  score: number | null;
}

export function buildCofireEntries(
  fires: readonly PreparedFire[],
): CommittedFireEntry[] {
  return fires.map((p) => ({
    ticker: p.rec.underlyingSymbol,
    triggerTimeMs: p.rec.triggerTimeCt.getTime(),
    score: p.score,
  }));
}

/**
 * Count distinct other tickers (not `ticker`) that scored tier1
 * (score >= `tier1Cutoff`, the active weights version's `cutoffs.t1`)
 * within CLUSTER_WINDOW_MS of `triggerMs` in `entries`, plus one for this
 * fire itself: the distinct tickers of the cluster including self.
 *
 * `entries` is in memory — no DB round-trip. It only holds the fires of the
 * caller's current pass, so the window is naturally bounded to them.
 */
export function computeClusterSize(
  entries: readonly CommittedFireEntry[],
  ticker: string,
  triggerMs: number,
  tier1Cutoff: number,
): number {
  const otherTickers = new Set<string>();
  for (const fire of entries) {
    if (fire.ticker === ticker) continue;
    if (fire.score == null) continue;
    if (fire.score < tier1Cutoff) continue;
    if (Math.abs(fire.triggerTimeMs - triggerMs) <= CLUSTER_WINDOW_MS) {
      otherTickers.add(fire.ticker);
    }
  }
  // +1 for this fire itself → total distinct tickers in cluster including self
  return otherTickers.size + 1;
}

/**
 * Map a cluster size (total distinct tickers including self) to the
 * tiered bonus value per the V2.2 Phase C.4 spec.
 *
 * isolated (1)  → 0
 * pair (2)      → +1
 * small (3-4)   → +2  (peak empirical lift: +79% mean vs +10% baseline)
 * large (5+)    → +1  (signal dilutes back toward baseline)
 */
export function applyClusterBonus(size: number): number {
  if (size >= 5) return CLUSTER_BONUS_LARGE;
  if (size >= 3) return CLUSTER_BONUS_SMALL;
  if (size === 2) return CLUSTER_BONUS_PAIR;
  return CLUSTER_BONUS_ISOLATED;
}

export interface FireTakeitResult {
  directionGated: boolean;
  takeitProb: number | null;
  takeitVersion: string | null;
  takeitFeaturesJson: string | null;
}

/**
 * The direction gate (LOTTERY_DIRECTION_GATE_T, calls only), then the Take-It
 * probability (Phase 3c). Builds a feature vector from the same data persisted
 * on the row and walks the trained XGBoost tree dump fetched from Vercel Blob.
 * ctx.takeitCtx is null when the bundle is unreachable; both prob and version
 * then come back null and the row is written with the heuristic score alone.
 */
export function scoreFireTakeit(
  ctx: LotteryScoringContext,
  prepared: PreparedFire,
  macro: MacroSnapshot,
): FireTakeitResult {
  const { rec } = prepared;
  const directionGated = (() => {
    const otm = macro.mkt_tide_otm_diff;
    if (otm == null) return false;
    // Put gate intentionally removed (V2.2 Phase C.9): gated puts
    // outperformed ungated by +1900pp mean in 30-day audit.
    // Call gate kept: gated calls underperform ungated by -61pp.
    if (rec.optionType === 'C' && otm < -LOTTERY_DIRECTION_GATE_T) {
      return true;
    }
    return false;
  })();
  const takeitRow: LotteryAlertRow = {
    fire_time: rec.triggerTimeCt,
    date: new Date(`${rec.date}T00:00:00Z`),
    option_chain_id: rec.optionChainId,
    underlying_symbol: rec.underlyingSymbol,
    option_type: rec.optionType,
    strike: rec.strike,
    dte: rec.dte,
    trigger_vol_to_oi_window: rec.triggerVolToOiWindow,
    trigger_vol_to_oi_cum: rec.triggerVolToOiCum,
    trigger_iv: rec.triggerIv,
    trigger_delta: rec.triggerDelta,
    trigger_ask_pct: rec.triggerAskPct,
    trigger_window_size: rec.triggerWindowSize,
    trigger_window_prints: rec.triggerWindowPrints,
    entry_price: rec.entryPrice,
    open_interest: rec.openInterest,
    spot_at_first: rec.spotAtFirst,
    spot_at_trigger: rec.spotAtTrigger,
    alert_seq: rec.alertSeq,
    minutes_since_prev_fire: rec.minutesSincePrevFire,
    flow_quad: rec.flowQuad,
    tod: rec.tod,
    mode: rec.mode,
    reload_tagged: rec.reloadTagged,
    cheap_call_pm_tagged: rec.cheapCallPmTagged,
    burst_ratio_vs_prev: rec.burstRatioVsPrev,
    entry_drop_pct_vs_prev: rec.entryDropPctVsPrev,
    mkt_tide_ncp: macro.mkt_tide_ncp,
    mkt_tide_npp: macro.mkt_tide_npp,
    mkt_tide_diff: macro.mkt_tide_diff,
    mkt_tide_otm_diff: macro.mkt_tide_otm_diff,
    spx_flow_diff: macro.spx_flow_diff,
    spy_etf_diff: macro.spy_etf_diff,
    qqq_etf_diff: macro.qqq_etf_diff,
    zero_dte_diff: macro.zero_dte_diff,
    spx_spot_gamma_oi: macro.spx_spot_gamma_oi,
    spx_spot_gamma_vol: macro.spx_spot_gamma_vol,
    spx_spot_charm_oi: macro.spx_spot_charm_oi,
    spx_spot_vanna_oi: macro.spx_spot_vanna_oi,
    gex_strike_call_minus_put: macro.gex_strike_call_minus_put,
    gex_strike_call_ask_minus_bid: macro.gex_strike_call_ask_minus_bid,
    gex_strike_put_ask_minus_bid: macro.gex_strike_put_ask_minus_bid,
    // The V1 formula, which the Take-It model was trained on, not the feed's V2
    // score: that is on another scale, and null for a fire against the flow,
    // which the model would read as a score above every threshold. Computed
    // from the record that gives entry_price, so a caller that replaces a
    // fire's entry after Pass 1 and scores it again gets the new price's score.
    score: computeLotteryScore({
      ticker: rec.underlyingSymbol,
      mode: rec.mode,
      entryPrice: rec.entryPrice,
      tod: rec.tod,
      optionType: rec.optionType,
    }),
    direction_gated: directionGated,
  };
  const {
    prob: takeitProb,
    version: takeitVersion,
    features: takeitFeatures,
  } = scoreLottery(ctx.takeitCtx, takeitRow);
  // A loaded context always scores with the bundle's version, so a
  // null one means this row's scoring threw.
  if (ctx.takeitCtx != null && takeitVersion == null)
    ctx.counters.takeitScoreFailures += 1;
  // Stash the feature dict alongside prob so the SHAP fill cron has
  // the exact bundle-shaped input the explainer needs (one-hots,
  // derived flags, sequential context) without re-deriving from raw
  // row columns and risking drift.
  const takeitFeaturesJson =
    takeitFeatures === null ? null : JSON.stringify(takeitFeatures);
  return { directionGated, takeitProb, takeitVersion, takeitFeaturesJson };
}

/**
 * GexBot context snapshot at fire time (migration #181). Fail-open: a lookup
 * error must not block the alert insert — the gex_* columns are left NULL, it
 * is counted (gexLookupFailures, which makes the cron's run 'partial') and
 * reported. Mirrors the Silent Boom integration (migration #180, commit
 * 3c2069a0). Probe basis:
 * docs/superpowers/specs/silent-boom-gexbot-probe-findings-2026-05-26.md.
 */
export async function fetchFireGexbot(
  ctx: LotteryScoringContext,
  rec: LotteryFireRecord,
): Promise<FireTimeGexbotSnapshot | null> {
  const { counters } = ctx;
  const gexbotTicker = mapToGexbotTicker(rec.underlyingSymbol);
  let gexSnapshot: FireTimeGexbotSnapshot | null = null;
  if (gexbotTicker == null) {
    counters.gexOutOfUniverse += 1;
  } else {
    try {
      gexSnapshot = await getLatestGexbotSnapshotAt(
        gexbotTicker,
        rec.triggerTimeCt,
      );
    } catch (err) {
      counters.gexLookupFailures += 1;
      Sentry.captureException(err, {
        tags: {
          cron: ctx.source,
          op: 'getLatestGexbotSnapshotAt',
          ticker: rec.underlyingSymbol,
        },
      });
    }
    if (gexSnapshot == null) counters.gexMisses += 1;
    else counters.gexHits += 1;
  }
  return gexSnapshot;
}

function daysBetween(fromYmd: string, toYmd: string): number {
  const a = Date.parse(`${fromYmd}T00:00:00Z`);
  const b = Date.parse(`${toYmd}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}
