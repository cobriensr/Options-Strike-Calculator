/**
 * The Lottery Finder detector's work on a fire, cut out of
 * api/cron/detect-lottery-fires.ts so it can also be run one fire at a time:
 * Pass 1 (detect, enrich, score) and the two Take-It lookbacks.
 *
 * Nothing here reads a run's clock for a time limit: the caller's deadlines
 * come in on the context. Never import api-helpers.ts, cron-instrumentation.ts
 * or @vercel/functions: a service outside Vercel is to bundle this module.
 */

import { getETDateStr } from '../../src/utils/timezone.js';
import { isRetryableDbError, withDbRetry } from './db.js';
import { DeadlineError, withDeadline } from './deadline.js';
import type logger from './logger.js';
import {
  detectChainFires,
  enrichFires,
  type LotteryFireRecord,
} from './lottery-finder.js';
import type { DbClient } from './lottery-macro-snapshot.js';
import {
  isAlignedFire,
  scoreLotteryV2,
  weekdayOf,
  type LotteryScoreInput,
} from './lottery-score-weights-v2.js';
import { PER_CHAIN_MIN_PRINTS, type ChainGroup } from './lottery-tick-scan.js';
import type { VersionedWeights } from './lottery-weights-loader.js';
import type {
  RecentCofireRow,
  RecentFireRow,
  TakeitContextDeps,
  TakeitDetectContext,
} from './takeit-detect.js';
import {
  fetchTickerFlowSeries,
  flowAtFireTime,
  type TickerFlowSeries,
} from './ticker-flow-snapshot.js';
import type { UWStockCandle } from './uw-stock-candles.js';

/** What a run counts. createLotteryRunCounters() starts every one empty. */
export interface LotteryRunCounters {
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
  // because the run was past the cron's CANDLE_RUN_CUTOFF_MS. All go in
  // the Axiom payload (→ `meta`). Failures and empty days each raise one
  // Sentry warning per run, after the insert loop, and all but the index
  // skips make a run that wrote fires 'partial' (see the cron's Status
  // comment). A cutoff skip alone raises no warning: the counter and the
  // status show it.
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
   * `active` scores the feed; `takeit` is the version Take-It was trained on.
   * Never mutate either: the loader's cache shares them.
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
  /** The feed's score: the `active` weights version's. */
  score: number | null;
  /** Take-It's input score: the `takeit` pointer's version's. */
  takeitScore: number | null;
  isAligned: boolean;
  cumNcpAtFire: number | null;
  cumNppAtFire: number | null;
}

/**
 * Pass 1 for one record: the flow at the fire's own trigger, its alignment,
 * and its V2 score by `active`, plus by `takeit` when the versions differ. A
 * series that fails or is past the deadline is counted, not thrown: the fire
 * gets null flow.
 */
export async function scoreFireRecord(
  ctx: LotteryScoringContext,
  rec: LotteryFireRecord,
): Promise<PreparedFire> {
  const { counters } = ctx;
  const { active, takeit } = ctx.weights;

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
    // spxSpotGammaOi) removed 2026-05-23 — walk-forward found them
    // systematically overfit (+0.099 OOS Sharpe gain from removal).
  };
  const score = scoreLotteryV2(active.weights, scoreInput);
  // Take-It's input stays on its own pinned version: the same score
  // when the pointers agree, else one more scoring of the same fire.
  const takeitScore =
    takeit.version === active.version
      ? score
      : scoreLotteryV2(takeit.weights, scoreInput);

  return {
    rec,
    score,
    takeitScore,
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

function daysBetween(fromYmd: string, toYmd: string): number {
  const a = Date.parse(`${fromYmd}T00:00:00Z`);
  const b = Date.parse(`${toYmd}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}
