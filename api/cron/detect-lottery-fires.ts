/**
 * GET /api/cron/detect-lottery-fires
 *
 * Runs the v4 trigger detector on the rolling per-tick stream in
 * ws_option_trades for the Lottery Finder universe (86 tickers on 2026-12-17).
 * Each qualifying fire is enriched with the per-fire discriminators
 * (RE-LOAD, cheap-call-PM, mode, flow_quad, tod), a macro-context
 * snapshot at fire time and its anchor print's exchange leg kind, then
 * inserted into lottery_finder_fires with
 * ON CONFLICT (option_chain_id, trigger_time_ct) DO NOTHING.
 *
 * Cadence: every minute during market hours (13:30–21:00 UTC, Mon-Fri).
 * Each invocation scans the last 7 minutes of trades — wider than the
 * 5-min v4 window so a slow cron tick can still pick up a trigger that
 * landed at the front of its window. Cooldown + ON CONFLICT make
 * re-firing on the same chain idempotent.
 *
 * Macro snapshot is **display-only** (per spec Appendix A — every
 * macro-augmented selection rule UNDERPERFORMED the cheap-call-PM-only
 * baseline on total realized $ in the 15-day backtest). That has since
 * changed: macro now sets direction_gated (V2.2 Phase C.9) and feeds the
 * Take-It row.
 *
 * Calls UW once per ticker-day per run for 1-min stock candles
 * (range_pos), so cronGuard's default UW_API_KEY check applies: a
 * missing key fails the run with 500 like every other UW cron.
 */

import { getDb, withDbRetry } from '../_lib/db.js';
import {
  PER_CHAIN_MIN_PRINTS,
  PRIOR_FIRE_LOOKBACK_MIN,
  scanLotteryTicks,
} from '../_lib/lottery-tick-scan.js';
import { LOTTERY_SPEC_V4 } from '../_lib/lottery-finder.js';
import {
  anchorKey,
  applyClusterBonus,
  buildCofireEntries,
  CANDLE_RUN_CUTOFF_MS,
  computeClusterSize,
  createLotteryRunCounters,
  fetchFireGexbot,
  fetchFireMacro,
  fetchFireRangePos,
  lookupFireAnchors,
  lotteryTakeitLookbacks,
  prepareFires,
  scoreFireTakeit,
  type LotteryScoringContext,
} from '../_lib/lottery-fire-pipeline.js';
import { tierFromQas } from '../_lib/lottery-tier.js';
import { loadLotteryWeights } from '../_lib/lottery-weights-loader.js';
import { INVERSION_BONUS_CASE_SQL } from '../_lib/lottery-inversion-bonus.js';
import type { DbNullableNumeric } from '../_lib/lottery-macro-snapshot.js';
import type { UWStockCandle } from '../_lib/uw-stock-candles.js';
import {
  withCronInstrumentation,
  type CronResult,
  type CronStatus,
} from '../_lib/cron-instrumentation.js';
import { isPastCashOpen } from '../_lib/cron-helpers.js';
import {
  awaitWinRateWarmup,
  loadTakeitDetectContext,
  priorSessionWinRatesForDay,
  type PriorWinRateRow,
  type TakeitPrefetchFailure,
} from '../_lib/takeit-detect.js';
import {
  nextFlowSeriesDeadlineMs,
  type TickerFlowSeries,
} from '../_lib/ticker-flow-snapshot.js';
import { Sentry } from '../_lib/sentry.js';

// Milliseconds since a performance.now() reading. That clock is monotonic, so
// a stage can't come out negative if the system clock steps during a run.
const msSince = (startedAt: number): number => performance.now() - startedAt;

// Round every timing to a whole millisecond. Stages are summed unrounded
// (insert and candles add up over the per-fire loop) and rounded once here,
// so rounding never makes a total smaller than a stage it contains.
function wholeMs<K extends string>(
  timings: Record<K, number>,
): Record<K, number> {
  const rounded = {} as Record<K, number>;
  for (const key of Object.keys(timings) as K[]) {
    rounded[key] = Math.round(timings[key]);
  }
  return rounded;
}

// The value of a settled promise, or its rejection thrown.
function unwrap<T>(outcome: PromiseSettledResult<T>): T {
  if (outcome.status === 'rejected') throw outcome.reason;
  return outcome.value;
}

export default withCronInstrumentation(
  'detect-lottery-fires',
  async (ctx): Promise<CronResult> => {
    const runStartedAt = performance.now();
    // The one instant this run counts every time bound from: the tick window,
    // the seed lookback and both Take-It lookbacks. Captured once, before any
    // query goes out, and bound into each as a parameter, so no statement
    // reads the database's NOW() for a bound and the run is internally
    // consistent. (The fire INSERT still lets inserted_at default to NOW().)
    // The phase-E replay driver will pass its own instant here (plan
    // 2026-10-29).
    const scanEnd = new Date();
    const scanEndIso = scanEnd.toISOString();
    const db = getDb();

    // Where this run's time goes, in ms, reported as metadata.timingsMs and so
    // in Axiom `meta` (an object value is never a top-level column: read it
    // with `parse_json(meta).timingsMs`). Each stage is its own start-to-end
    // wall time, measured around the existing code:
    //   tickScan        the 7 one-minute slice queries, run in parallel, and
    //                   any split of a slice that Neon refused as too large:
    //                   the slowest slice, not their sum
    //   seeds           the cooldown seed query. It starts with the scan, so
    //                   it runs (and has a time) even when no chain qualifies
    //   takeitPrefetch  loadTakeitDetectContext, from its own start: the
    //                   bundle load, under its own 10 s deadline, then the
    //                   sequential-context prefetch, under a 5 s one. It
    //                   starts with the scan when the day's win-rate cache is
    //                   warm, else when that load settles or the scan answers
    //                   with ticks (see 3 below), and it joins the load, so a
    //                   cold run counts the part still pending at the join. 0
    //                   when it never started (an empty scan on a cold cache,
    //                   which is a skipped run and doesn't report it)
    //   pass1Flow       the whole Pass 1 loop: detect, enrich, score, and the
    //                   per-ticker-day flow-series fetch that is its I/O
    //   anchors         the batched anchor-legs lookup
    //   pass2           the whole Pass 2 loop: macro (its three queries run in
    //                   parallel), candles, GexBot, Take-It scoring, INSERT
    //   insert, candles summed over the per-fire loop, so both are inside
    //                   pass2
    //   tierMonitor     the post-loop feed-tier query and the repeat count,
    //                   run together
    //   total           handler start to the end, including untimed glue
    //                   such as grouping rows
    // tickScan and seeds start together, and takeitPrefetch with them or soon
    // after (since B1): each keeps its own duration, they overlap, and the
    // stages no longer sum to total, which counts the overlap once. The rest
    // run one after another.
    const stageMs = {
      tickScan: 0,
      seeds: 0,
      takeitPrefetch: 0,
      pass1Flow: 0,
      anchors: 0,
      pass2: 0,
      insert: 0,
      candles: 0,
      tierMonitor: 0,
    };
    // Runs `work` and records its start-to-end wall time as stageMs[stage],
    // on a rejection too: a failing dependency must not read as a fast one.
    const timed = async <T>(
      stage: keyof typeof stageMs,
      work: () => Promise<T>,
    ): Promise<T> => {
      const startedAt = performance.now();
      try {
        return await work();
      } finally {
        stageMs[stage] = msSince(startedAt);
      }
    };

    // Mean of daily win-rates (PIT-correct: only strictly-earlier dates)
    // per ticker, a Take-It input. A parallel seq scan of the whole table
    // (4.9 s idle on 2026-10-28, 44-60 s by 2026-11-13 at 1.75 GB), and its
    // answer only changes with the ET date, so it is loaded once per ET day
    // and shared across runs, and across instances through Upstash
    // (priorSessionWinRatesForDay, takeit-winrate-cache.ts: a key found
    // there costs milliseconds, not the scan). A cold load outlasts the
    // Take-It prefetch's 5 s deadline (WIN_RATE_LOAD_TIMEOUT_MS bounds it at
    // 120 s), and that deadline covers waiting for it, so the prefetch is
    // gated on it (see 3 below) rather than started with the scan. The call
    // is made before the scan's queries go out, but its first step is the
    // Upstash read (up to 1.5 s), so on a miss the Neon load starts once that
    // read answers, not ahead of the scan's queries. The pre-open runs
    // (08:25–08:30 CT) wait for it (see the empty-scan branch), which warms
    // the cache before the open. Not awaited here: the cache handles a
    // rejection, and the prefetch joins the load or retries it if this one
    // failed.
    const loadPriorWinRates = async (
      beforeDate: string,
    ): Promise<PriorWinRateRow[]> =>
      (await db`
        SELECT underlying_symbol, AVG(daily_rate)::float AS win_rate
        FROM (
          SELECT underlying_symbol, date,
                 AVG((peak_ceiling_pct >= 20)::int::float) AS daily_rate
          FROM lottery_finder_fires
          WHERE peak_ceiling_pct IS NOT NULL
            AND date < ${beforeDate}::date
          GROUP BY underlying_symbol, date
        ) per_day
        GROUP BY underlying_symbol
      `) as PriorWinRateRow[];
    const winRateWarmup = priorSessionWinRatesForDay(
      'lottery',
      ctx.today,
      loadPriorWinRates,
    );

    // Take-It prefetch failure, set by the helper's callback (best-effort:
    // the helper gives the bundle load 10 s (its own deadline) and then the
    // prefetch 5 s, and on any failure returns null, so takeit_prob stays
    // NULL, the heuristic INSERT still lands, and it tells us why through
    // the callback). A bad manifest entry is reported through it too, with
    // `servedVersion`, when the helper returns a context on the last good
    // model.
    let takeitPrefetchFailure = null as TakeitPrefetchFailure | null;

    // ── Setup: three independent reads, in parallel ────────────────────
    // Nothing here needs another's answer, so the run waits for the slowest
    // instead of their sum. The scan and the seed query start together; the
    // Take-It prefetch starts with them unless the win-rate cache is cold
    // (see 3).
    //
    // 1. The tick window, 7 one-minute slices read once (lottery-tick-scan.ts;
    //    it replaced three hash partitions that each scanned the whole
    //    window). withDbRetry covers transient Neon HTTP failures inside it
    //    (SENTRY-EMERALD-DESERT-8X, 2026-05-18, 2h Neon blip that silently
    //    zeroed out hours 18-20 UTC), and a slice Neon refuses as too large
    //    is split in half (SENTRY-EMERALD-DESERT-CB, 2026-05-22).
    const scanPromise = timed('tickScan', () => scanLotteryTicks(db, scanEnd));

    // 2. The cooldown seed: every chain's latest fire in the last
    //    PRIOR_FIRE_LOOKBACK_MIN minutes (12: the scan window plus the
    //    cooldown, so every stored fire that can block a tick of the slice),
    //    so successive cron runs don't re-qualify the next tick within the
    //    5-min window. Without this, the in-memory cooldown in
    //    detectChainFires resets each invocation and
    //    the same logical trigger emits 2-7 rows with slightly later
    //    trigger_time_ct values — bypassing the unique index. It can't wait
    //    for the scan to learn which chains qualify, so it asks for all of
    //    them (a handful of rows) and the run keeps the eligible ones below.
    //    The `date` bound is the leading column of
    //    lottery_finder_fires_date_ts_idx (date DESC, trigger_time_ct DESC):
    //    a two-day range (yesterday covers a window that crosses ET
    //    midnight), then the time bound inside it.
    //
    //    A failure is held, not thrown: it only matters if some chain turns
    //    out to need a seed (see below), as when the query ran after the scan
    //    and only for eligible chains.
    const seedsPromise = timed(
      'seeds',
      async () =>
        (await withDbRetry(
          () => db`
            SELECT
              option_chain_id,
              EXTRACT(EPOCH FROM MAX(trigger_time_ct)) * 1000 AS last_ms
            FROM lottery_finder_fires
            WHERE date >= ${ctx.today}::date - 1
              AND trigger_time_ct >= ${scanEndIso}::timestamptz - (${PRIOR_FIRE_LOOKBACK_MIN}::int * INTERVAL '1 minute')
            GROUP BY option_chain_id
          `,
          2,
          10_000,
        )) as { option_chain_id: string; last_ms: DbNullableNumeric }[],
    ).then(
      (rows) => ({ ok: true as const, rows }),
      (err: unknown) => ({ ok: false as const, err }),
    );

    // 3. The Take-It bundle + sequential context: two recent-fire queries
    //    (lotteryTakeitLookbacks, in lottery-fire-pipeline.ts) plus the
    //    win-rate day cache (started at the top of the run), once per cron
    //    tick.
    //
    //    When it starts depends on that cache, because the prefetch's 5 s
    //    deadline covers waiting for a cold load (4.9 s idle, over 10 s under
    //    load):
    //      - warm cache: the load promise has already settled, so it
    //        resolves within a few microtasks, long before the scan's round
    //        trips, and the prefetch starts with the scan;
    //      - cold cache: it starts when the load settles (success or
    //        failure: the prefetch then joins or retries it) or when the scan
    //        answers with ticks, whichever comes first, which gives the load
    //        the scan's time as a head start;
    //      - cold cache and an empty scan: it never starts. That is the
    //        08:25 CT run of each instance's first ET day, which only warms
    //        the cache (see the empty-scan branch).
    const winRatesSettled = winRateWarmup.then(
      () => true,
      () => true,
    );
    const scanHasTicks = scanPromise.then(
      (s) => s.scanned > 0,
      () => false,
    );
    const takeitPromise = Promise.race([winRatesSettled, scanHasTicks]).then(
      (start) =>
        start
          ? timed('takeitPrefetch', () =>
              loadTakeitDetectContext(
                'lottery',
                {
                  ...lotteryTakeitLookbacks(
                    db,
                    ctx.today,
                    scanEndIso,
                    'lottery_finder_fires',
                  ),
                  // Joins the load started at the top of the run, or retries
                  // it if that one already failed (see loadPriorWinRates).
                  fetchPriorSessionWinRateByTicker: () =>
                    priorSessionWinRatesForDay(
                      'lottery',
                      ctx.today,
                      loadPriorWinRates,
                    ),
                },
                (failure) => {
                  takeitPrefetchFailure = failure;
                },
              ),
            )
          : null,
    );

    // All three are in flight before the first await, so none can go
    // unhandled. Wait for every one to settle even when the scan has failed,
    // so the seed query, the Take-It prefetch (which reports to Sentry and
    // sets the failure above) and the scan's other slices are not left
    // running behind the 500; then fail the run on the scan's reason. The
    // wait is bounded by the seed query's retries (about 33 s) and by the
    // Take-It load, which ran alongside the scan: the bundle load's own
    // 10 s deadline (BUNDLE_LOAD_DEADLINE_MS in takeit-bundle-loader.ts),
    // then the prefetch's 5 s one. The seed promise never rejects (held
    // above) and the helper never throws, so only the scan can fail here; a
    // rejection from either of the others would still fail the run.
    const [scanOutcome, seedsOutcome, takeitOutcome] = await Promise.allSettled(
      [scanPromise, seedsPromise, takeitPromise],
    );
    const scan = unwrap(scanOutcome);
    const seeds = unwrap(seedsOutcome);
    const takeitCtx = unwrap(takeitOutcome);
    const { groups } = scan;
    const scanned = scan.scanned;
    // A seed query that failed matters only when a chain needs its answer
    // (below). When none does, as before B1 when it ran only for eligible
    // chains, the run goes on, but the failure is logged: it is Neon
    // misbehaving, and nothing else would show it.
    const warnUnneededSeedFailure = (): void => {
      if (!seeds.ok) {
        ctx.logger.warn(
          { err: seeds.err },
          'detect-lottery-fires: cooldown seed query failed; no chain needed it this run',
        );
      }
    };

    if (scanned === 0) {
      // We're inside the market-hours-gated handler, so an empty trade
      // window is anomalous — ws_option_trades fills continuously during
      // open hours. Most likely cause: a Neon read failure that withDbRetry
      // exhausted, or upstream ws-stream daemon stalling. Capture as a
      // warning so the silent-skip pattern from 2026-05-18 (where hours
      // 18-20 UTC showed zero fires with no Sentry event) can't recur
      // without surfacing.
      //
      // BUT: the cronGuard gate (isMarketHours) opens 5 min before the
      // cash open to catch the auction, and the scan window itself reaches
      // back into the pre-open minutes. An empty scan in that pre-open
      // sliver is normal, not a stall — gate the alarm on isPastCashOpen()
      // (with a 2-min grace for the tape to start printing) so we stop
      // false-paging at 8:25-8:31 CT while still catching real stalls
      // once the session is genuinely active.
      if (isPastCashOpen(2)) {
        Sentry.captureMessage(
          'detect-lottery-fires: empty trade scan during market hours',
          {
            level: 'warning',
            tags: {
              'cron.job': 'detect-lottery-fires',
              'cron.anomaly': 'empty-window',
            },
          },
        );
      }
      warnUnneededSeedFailure();
      // Nothing else to do. The scan, the seed query and the Take-It prefetch
      // (if it started) have all settled, so the only thing still running is
      // the win-rate load started above, which later runs share. Wait for it,
      // so the 08:25–08:30 CT pre-open runs warm the cache instead of leaving
      // the load to freeze with the instance. Bounded from the run's start
      // (45 s), so a slow tick scan plus the wait can't pass maxDuration.
      await awaitWinRateWarmup(winRateWarmup, ctx.startTimeMs);
      return {
        status: 'skipped',
        message: 'no ticks in scan window',
        metadata: {
          scanned: 0,
          // Only the stage that decided the run. The seed stage ran too (and
          // the Take-It one, on a warm cache), but they are reported for runs
          // that go on to fire, so their distributions stay comparable run to
          // run. The warm-up wait above is in total, not in tickScan.
          timingsMs: wholeMs({
            tickScan: stageMs.tickScan,
            total: msSince(runStartedAt),
          }),
        },
      };
    }

    const takeitPrefetchError = takeitPrefetchFailure?.reason ?? null;
    const takeitPrefetchFailureKind = takeitPrefetchFailure?.kind ?? null;
    const takeitServedVersion = takeitPrefetchFailure?.servedVersion;
    // The helper or the bundle loader already sent this run's Sentry event.
    // 'error' is a broken query, an invalid bundle or a bad manifest entry
    // (such as one naming no lottery bundle). With `servedVersion` the entry
    // is bad, and the run still scores, with the last good model.
    if (takeitPrefetchFailureKind === 'error') {
      ctx.logger.error(
        { takeitPrefetchError, takeitPrefetchFailureKind },
        takeitServedVersion == null
          ? 'detect-lottery-fires: Take-It prefetch error; takeit_prob left null'
          : `detect-lottery-fires: bad Take-It manifest entry; scoring with last good model ${takeitServedVersion}`,
      );
    } else if (takeitPrefetchFailureKind != null) {
      ctx.logger.warn(
        { takeitPrefetchError, takeitPrefetchFailureKind },
        'detect-lottery-fires: Take-It prefetch failed; takeit_prob left null',
      );
    }

    // The counts the fire pipeline and Pass 2 below add to
    // (LotteryRunCounters).
    //
    // Phase 6 observability: per-tier counts on each cron run. Lets us
    // detect "zero tier1+ for N consecutive runs" without re-querying
    // the DB. The per-tier counts are computed AFTER the insert loop by
    // querying today's fires through the exact feed tier logic (see the
    // post-loop block below) — not bucketed per-insert, because the feed
    // tier needs the read-time qas (score floored at 0 + per-ticker
    // inversion bonus) which isn't available at insert time. See spec
    // docs/superpowers/specs/lottery-rescore-2026-05-22.md Phase 6 and
    // lottery-feed-tier-recalibration-2026-06-03.md.
    const counters = createLotteryRunCounters();

    // Seed the detector's cooldown from the seed query's answer, for the
    // chains it will actually run (those with the print floor and open
    // interest). The query didn't know which chains those are, so it
    // returned every chain with a fire in the lookback; the rest are
    // dropped here, which is what keeps `priorSeeds` meaning "eligible
    // chains with a recent fire". Only now does a failed query matter.
    const eligibleChains = new Set<string>();
    for (const g of groups.values()) {
      if (g.ticks.length >= PER_CHAIN_MIN_PRINTS && g.oi > 0) {
        eligibleChains.add(g.optionChain);
      }
    }
    const priorByChain = new Map<string, number>();
    if (eligibleChains.size > 0) {
      // Without the seed an eligible chain would re-fire a trigger the last
      // run already wrote (the duplicate pattern above), so this fails the
      // run as the awaited query did when it ran after the scan.
      if (!seeds.ok) throw seeds.err;
      for (const r of seeds.rows) {
        if (r.last_ms != null && eligibleChains.has(r.option_chain_id)) {
          priorByChain.set(r.option_chain_id, Number(r.last_ms));
        }
      }
    } else {
      warnUnneededSeedFailure();
    }

    // Per-(ticker, date) ticker net-flow cumulative series cache. Shared
    // across all chain groups so two TSLA chains in the same cron tick
    // only fetch the TSLA flow series once. Scoped to handler lifetime
    // (cleared when handler returns). Spec:
    // docs/superpowers/specs/lottery-silentboom-feed-perf-2026-05-17.md.
    const tickerFlowCache = new Map<string, TickerFlowSeries>();

    // Per-(ticker, date) candle cache, so fires across chains of the same
    // ticker share one UW lookup (fetchFireRangePos). Cleared when the
    // handler returns.
    const candleCache = new Map<string, UWStockCandle[]>();

    // The weights store's two pointers, read once (the loader never throws: on
    // a store failure both come back as the frozen seed, with `fallback` saying
    // why). `active` scores the feed, its `cutoffs.t1` gates the cluster bonus
    // and its `feed_cutoffs` tier the monitor below. `takeit` scores nothing:
    // Take-It's `score` input is the V1 formula its model was trained on
    // (scoreFireTakeit, lottery-fire-pipeline.ts). Never mutate either: the
    // loader's cache shares them.
    const {
      active,
      takeit,
      fallback: weightsFallback,
    } = await loadLotteryWeights();

    // What the fire pipeline (lottery-fire-pipeline.ts) reads and counts into,
    // one for the whole run.
    const scoringCtx: LotteryScoringContext = {
      db,
      apiKey: ctx.apiKey,
      logger: ctx.logger,
      source: 'detect-lottery-fires',
      deadlines: {
        // A series fetch is one attempt under a 15 s deadline, so the run's
        // flow phase is at most 25 s, and none of it is spent after the run's
        // 30 s mark (Pass 1 comes before every INSERT, and a missed fire is
        // not found again), of the function's 60 s. The run's age is the
        // wrapper's clock (set before its in-progress check-in), the one
        // silent boom and the win-rate warm-up use, so the two detectors cut
        // off at the same moment of a run.
        flowSeriesMs: () =>
          nextFlowSeriesDeadlineMs(
            counters.flowSeriesFailures,
            counters.flowSeriesSpentMs,
            Date.now() - ctx.startTimeMs,
          ),
        candlesAllowed: () =>
          Date.now() - ctx.startTimeMs < CANDLE_RUN_CUTOFF_MS,
      },
      weights: { active, takeit },
      takeitCtx,
      tickerFlowCache,
      candleCache,
      counters,
      // The run's own timings object: it becomes metadata.timingsMs.
      stageMs,
    };

    // V2.2 Phase C.4 cluster bonus is computed in a SYMMETRIC PRE-PASS
    // (Fix 3, 2026-06-09): the prior form computed the bonus inline while
    // iterating groups, so the first-iterated chain saw an empty
    // committedFires list (clusterSize 1, bonus 0) while a later chain saw
    // the full set — two simultaneous fires got DIFFERENT bonuses purely
    // by Map iteration order. We now score EVERY in-universe fire first
    // (Pass 1), build the full co-fire membership over all this-tick fires
    // (pre-pass), then do the heavy per-fire work + INSERT (Pass 2) so
    // every member sees the same symmetric ±5-min window. Silent Boom
    // already uses this pre-pass shape (cofireKeyset).

    // ── Pass 1: detect + score every in-universe fire ──────────────────
    const pass1StartedAt = performance.now();
    const preparedFires = await prepareFires(scoringCtx, groups, priorByChain);
    stageMs.pass1Flow = msSince(pass1StartedAt);

    // ── Pre-pass: symmetric co-fire membership over ALL this-tick fires ─
    // Includes ALL scored fires (even those that will hit ON CONFLICT) so
    // an idempotent re-run sees the same cluster window. Every fire is
    // scored against the identical ±5-min set — no iteration-order skew.
    const allCofireEntries = buildCofireEntries(preparedFires);

    // ── Anchor print + spread legs: one batched lookup per tick ────────
    // lookupFireAnchors reports a failed lookup itself; the run payload and
    // the status carry it from here.
    const anchorsStartedAt = performance.now();
    const anchors = await lookupFireAnchors(
      scoringCtx,
      preparedFires.map((p) => p.rec),
    );
    stageMs.anchors = msSince(anchorsStartedAt);
    let anchorLookupError: string | null = null;
    if (anchors.error != null) {
      anchorLookupError =
        anchors.error instanceof Error
          ? anchors.error.message
          : String(anchors.error);
    }

    // ── Pass 2: macro / gexbot / takeit + INSERT ───────────────────────
    const pass2StartedAt = performance.now();
    for (const prepared of preparedFires) {
      const { rec, score, cumNcpAtFire, cumNppAtFire } = prepared;
      const macro = await fetchFireMacro(scoringCtx, rec);
      const rangePosAtTrigger = await fetchFireRangePos(scoringCtx, rec);

      // This fire's anchor from the batched lookup above: null when it had
      // no anchor print or the lookup failed. spread_legs stores the
      // SpreadLeg objects as returned (camelCase keys), serialised for jsonb.
      const anchor = anchors.byKey.get(anchorKey(rec)) ?? null;
      const spreadLegsJson =
        anchor?.spreadLegs == null ? null : JSON.stringify(anchor.spreadLegs);

      // V2.2 Phase C.4 cluster bonus: count distinct other tier1 tickers
      // that fired within ±5 min of this fire across the WHOLE cron tick
      // (symmetric pre-pass set), then apply the tiered bonus. The bonus
      // is stored separately from `score` so audits can attribute the
      // delta to clustering. Applies even to fires that hit ON CONFLICT
      // — the idempotent re-run sees the same cluster window.
      const clusterSize = computeClusterSize(
        allCofireEntries,
        rec.underlyingSymbol,
        rec.triggerTimeCt.getTime(),
        active.weights.cutoffs.t1,
      );
      const clusterBonus = applyClusterBonus(clusterSize);

      const { directionGated, takeitProb, takeitVersion, takeitFeaturesJson } =
        scoreFireTakeit(scoringCtx, prepared, macro);
      const gexSnapshot = await fetchFireGexbot(scoringCtx, rec);

      const insertStartedAt = performance.now();
      const result = (await withDbRetry(
        () => db`
        INSERT INTO lottery_finder_fires (
          date, trigger_time_ct, entry_time_ct, option_chain_id,
          underlying_symbol, option_type, strike, expiry, dte,
          trigger_vol_to_oi_window, trigger_vol_to_oi_cum,
          trigger_iv, trigger_delta, trigger_ask_pct,
          trigger_window_size, trigger_window_prints,
          entry_price, open_interest, spot_at_first, spot_at_trigger,
          alert_seq, minutes_since_prev_fire,
          flow_quad, tod, mode,
          reload_tagged, cheap_call_pm_tagged,
          burst_ratio_vs_prev, entry_drop_pct_vs_prev,
          mkt_tide_ncp, mkt_tide_npp, mkt_tide_diff, mkt_tide_otm_diff,
          spx_flow_diff, spy_etf_diff, qqq_etf_diff, zero_dte_diff,
          spx_spot_gamma_oi, spx_spot_gamma_vol, spx_spot_charm_oi, spx_spot_vanna_oi,
          gex_strike_call_minus_put, gex_strike_call_ask_minus_bid,
          gex_strike_put_ask_minus_bid, gex_strike_actual_strike,
          score, direction_gated, range_pos_at_trigger,
          cum_ncp_at_fire, cum_npp_at_fire,
          takeit_prob, takeit_model_version, takeit_features,
          gamma_at_trigger, cluster_bonus,
          gex_one_cvroflow, gex_net_put_dex, gex_one_dexoflow, gex_one_gexoflow,
          gex_zcvr, gex_zero_gamma, gex_spot, gex_captured_at,
          anchor_ws_trade_id, anchor_trade_code, anchor_leg_kind,
          spread_shape, spread_legs, score_version
        ) VALUES (
          ${rec.date}::date, ${rec.triggerTimeCt.toISOString()}, ${rec.entryTimeCt.toISOString()},
          ${rec.optionChainId}, ${rec.underlyingSymbol}, ${rec.optionType},
          ${rec.strike}, ${rec.expiry}::date, ${rec.dte},
          ${rec.triggerVolToOiWindow}, ${rec.triggerVolToOiCum},
          ${rec.triggerIv}, ${rec.triggerDelta}, ${rec.triggerAskPct},
          ${rec.triggerWindowSize}, ${rec.triggerWindowPrints},
          ${rec.entryPrice}, ${rec.openInterest}, ${rec.spotAtFirst}, ${rec.spotAtTrigger},
          ${rec.alertSeq}, ${rec.minutesSincePrevFire},
          ${rec.flowQuad}, ${rec.tod}, ${rec.mode},
          ${rec.reloadTagged}, ${rec.cheapCallPmTagged},
          ${rec.burstRatioVsPrev}, ${rec.entryDropPctVsPrev},
          ${macro.mkt_tide_ncp}, ${macro.mkt_tide_npp}, ${macro.mkt_tide_diff}, ${macro.mkt_tide_otm_diff},
          ${macro.spx_flow_diff}, ${macro.spy_etf_diff}, ${macro.qqq_etf_diff}, ${macro.zero_dte_diff},
          ${macro.spx_spot_gamma_oi}, ${macro.spx_spot_gamma_vol}, ${macro.spx_spot_charm_oi}, ${macro.spx_spot_vanna_oi},
          ${macro.gex_strike_call_minus_put}, ${macro.gex_strike_call_ask_minus_bid},
          ${macro.gex_strike_put_ask_minus_bid}, ${macro.gex_strike_actual_strike},
          ${score}, ${directionGated}, ${rangePosAtTrigger},
          ${cumNcpAtFire}, ${cumNppAtFire},
          ${takeitProb}, ${takeitVersion}, ${takeitFeaturesJson}::jsonb,
          ${rec.triggerGamma}, ${clusterBonus},
          ${gexSnapshot?.oneCvroflow ?? null},
          ${gexSnapshot?.netPutDex ?? null},
          ${gexSnapshot?.oneDexoflow ?? null},
          ${gexSnapshot?.oneGexoflow ?? null},
          ${gexSnapshot?.zcvr ?? null},
          ${gexSnapshot?.zeroGamma ?? null},
          ${gexSnapshot?.spot ?? null},
          ${gexSnapshot?.capturedAt.toISOString() ?? null},
          ${anchor?.anchorWsTradeId ?? null}, ${anchor?.anchorTradeCode ?? null},
          ${anchor?.legKind ?? null}, ${anchor?.spreadShape ?? null},
          ${spreadLegsJson}::jsonb, ${active.version}
        )
        ON CONFLICT (option_chain_id, trigger_time_ct) DO NOTHING
        RETURNING id
      `,
        2,
        10_000,
      )) as { id: number }[];
      stageMs.insert += msSince(insertStartedAt);
      if (result.length > 0) {
        counters.inserted += 1;
      }
    }
    stageMs.pass2 = msSince(pass2StartedAt);

    // Every count is final here: the reporting below reads them by name.
    const {
      totalFires,
      inserted,
      skippedShort,
      skippedNoOi,
      gexHits,
      gexMisses,
      gexOutOfUniverse,
      gexLookupFailures,
      macroSnapshotFailures,
      takeitScoreFailures,
      flowSeriesFailures,
      flowSeriesSkippedBreaker,
      flowSeriesGenuineFailures,
      flowSeriesSpentMs,
      firstFlowSeriesError,
      firstFlowSeriesGenuineError,
      candleFetchFailures,
      candleFetchEmpty,
      candleFetchSkippedIndex,
      candleFetchSkippedBreaker,
      candleFetchSkippedCutoff,
      firstCandleFetchError,
      firstCandleFetchEmpty,
      anchorsFound,
      anchorsMissing,
      anchorsNoCode,
    } = counters;

    // Feed-tier monitor (Phase 6 + lottery-feed-tier-recalibration-2026-06-03).
    // Count today's fires through the EXACT feed tier logic so the
    // "zero tier1 for N consecutive days" Sentry alert (keyed on feedTier1:0)
    // shares fate with what the user actually sees. We compute the SAME
    // quality-adjusted score (qas) the feed gates + badges on
    // (api/lottery-finder.ts qasExprText):
    //   qas = GREATEST(0, score)
    //         + INVERSION_BONUS_CASE(s.inversion_quintile)
    // (no round-trip deduct term: the deduct lands about an hour after the
    // fire, so the tier is the one shown at the fire, spec
    // docs/superpowers/specs/2026-11-17-freeze-tier-at-fire-design.md; no
    // fire-count term: that adjustment was retired on 2026-11-15; the
    // detect test pins this SQL to the feed's text) and classify it with
    // tierFromQas (api/_lib/lottery-tier.ts) on the
    // active version's feed_cutoffs — the same cutoffs the feed uses — so the
    // monitor cannot silently diverge from the feed again (the 24/22-vs-V2-scale
    // bug that hid for weeks).
    //
    // We DELIBERATELY do NOT read the `combined_score` GENERATED column here:
    // it still folds in a +1 gamma CASE term (migration #168) that the feed
    // DROPPED post-Fix-B (gamma is already credited via the V2 gamma-quintile
    // weight baked into the stored `score`). Reading combined_score would make
    // the monitor over-count by up to +1 on high-gamma rows near a tier
    // boundary. `combined_score` is now VESTIGIAL — unused by both feed and
    // monitor; left in place (gamma-inclusive legacy column) to avoid a
    // migration. The bonus is computed in SQL via INVERSION_BONUS_CASE_SQL (the
    // single source of truth the feed splices) so the qas is byte-identical.
    //
    // Mirrors the DEFAULT feed view (per-row demotion below: null score /
    // direction_gated / Q1-Q2 suppression → tier3, else tier on qas).
    // Best-effort: a failure here logs but never aborts the cron (inserts
    // already succeeded).
    let feedTier1 = 0;
    let feedTier2 = 0;
    let feedTier3 = 0;
    const tierMonitorStartedAt = performance.now();
    // Repeat guard (spec 2026-12-30-lottery-cooldown-seed-fix.md, 1a): today's
    // stored fires that came under the cooldown after the chain's previous
    // one, which the seed above is meant to stop. Of the cron's own runs, only
    // two that overlap can still write one. It is a statement of its own beside
    // the tier query: a failed tier query is only logged, while a failed count
    // also goes to Sentry, and running the two together keeps the step within
    // one query's retry time. Its failure is held here, so the count can read
    // null (unknown), never 0.
    const repeatsPromise = withDbRetry(
      () => db`
        SELECT option_chain_id, COUNT(*)::int AS repeats
        FROM (
          SELECT option_chain_id,
                 trigger_time_ct - LAG(trigger_time_ct) OVER (
                   PARTITION BY option_chain_id ORDER BY trigger_time_ct
                 ) AS gap
          FROM lottery_finder_fires
          WHERE date = ${ctx.today}::date
        ) g
        WHERE gap < ${LOTTERY_SPEC_V4.cooldownMin}::int * INTERVAL '1 minute'
        GROUP BY option_chain_id
        ORDER BY repeats DESC, option_chain_id
      `,
      2,
      10_000,
    ).then(
      (rows) => ({
        ok: true as const,
        rows: rows as { option_chain_id: string; repeats: number }[],
      }),
      (err: unknown) => ({ ok: false as const, err }),
    );
    try {
      const todays = (await withDbRetry(
        () => db`
          SELECT f.score, f.direction_gated,
                 s.inversion_quintile,
                 (GREATEST(0, COALESCE(f.score, 0))
                  + ${db.unsafe(INVERSION_BONUS_CASE_SQL)}) AS qas
          FROM lottery_finder_fires f
          LEFT JOIN lottery_ticker_stats s
            ON s.ticker = f.underlying_symbol
          WHERE f.date = ${ctx.today}::date
        `,
        2,
        10_000,
      )) as {
        score: number | null;
        direction_gated: boolean | null;
        inversion_quintile: number | null;
        qas: number | null;
      }[];
      for (const f of todays ?? []) {
        // Mirror the DEFAULT feed view: null score / direction_gated / the
        // quintile-1-2 suppression (lottery-finder.ts: `showAll OR
        // inversion_quintile IS NULL OR inversion_quintile > 2`) all render
        // as tier3, else tier on the qas computed in SQL above (identical
        // expression to the feed's qasExprText('f.')).
        const suppressed =
          f.inversion_quintile === 1 || f.inversion_quintile === 2;
        const tier =
          f.score == null || f.direction_gated === true || suppressed
            ? 'tier3'
            : tierFromQas(
                f.qas == null ? null : Number(f.qas),
                active.weights.feed_cutoffs,
              );
        if (tier === 'tier1') feedTier1 += 1;
        else if (tier === 'tier2') feedTier2 += 1;
        else feedTier3 += 1;
      }
    } catch (err) {
      ctx.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'detect-lottery-fires: feed-tier monitor query failed (non-fatal)',
      );
    }
    const repeats = await repeatsPromise;
    stageMs.tierMonitor = msSince(tierMonitorStartedAt);

    let cooldownRepeatsToday: number | null = null;
    if (repeats.ok) {
      cooldownRepeatsToday = repeats.rows.reduce((n, r) => n + r.repeats, 0);
      if (cooldownRepeatsToday > 0) {
        const chains = repeats.rows.slice(0, 5).map((r) => r.option_chain_id);
        const detail = { cooldownRepeatsToday, chains };
        ctx.logger.warn(
          detail,
          'detect-lottery-fires: stored fires inside the cooldown',
        );
        // The date is in the fingerprint: one issue a day, not one a minute.
        Sentry.captureMessage(
          `detect-lottery-fires: ${cooldownRepeatsToday} repeat fire(s) stored today, under ${LOTTERY_SPEC_V4.cooldownMin} min after the chain's previous fire: ${chains.join(', ')}`,
          {
            level: 'warning',
            fingerprint: ['detect-lottery-fires', 'cooldown-repeat', ctx.today],
            tags: {
              'cron.job': 'detect-lottery-fires',
              'cron.anomaly': 'cooldown-repeat',
            },
            extra: detail,
          },
        );
      }
    } else {
      ctx.logger.warn(
        { err: repeats.err },
        'detect-lottery-fires: cooldown repeat count failed (non-fatal)',
      );
      Sentry.captureException(repeats.err, {
        level: 'warning',
        fingerprint: ['detect-lottery-fires', 'cooldown-repeat-count-failed'],
        tags: {
          'cron.job': 'detect-lottery-fires',
          'cron.anomaly': 'cooldown-repeat-count-failed',
        },
      });
    }

    // Candle and flow-series problems leave columns null on the row; the
    // fire itself is written. Each kind is reported once per run, with its
    // first case, not once per fire, so an outage is one Sentry event per
    // tick.
    const reportRunProblem = (
      slug: string,
      message: string,
      detail: Record<string, unknown>,
    ): void => {
      ctx.logger.warn(detail, message);
      Sentry.captureMessage(message, {
        level: 'warning',
        fingerprint: ['detect-lottery-fires', slug],
        tags: { 'cron.job': 'detect-lottery-fires', 'cron.anomaly': slug },
        extra: detail,
      });
    };
    if (flowSeriesFailures > 0 || flowSeriesSkippedBreaker > 0) {
      // One fingerprint for both, so one issue; the text tells a failure from
      // a skip on time alone (no query failed at all: slow answers spent the
      // budget, or setup used the run's time). A broken query counts as a
      // failure here though it never opens the breaker, so the text goes by
      // both counts, and the detail carries them with the skip count.
      reportRunProblem(
        'flow-series-failed',
        flowSeriesFailures > 0 || flowSeriesGenuineFailures > 0
          ? 'detect-lottery-fires: ticker flow series failed; fires written without flow features'
          : 'detect-lottery-fires: ticker flow series skipped, run time spent and no query failed; fires written without flow features',
        {
          flowSeriesFailures,
          flowSeriesSkippedBreaker,
          flowSeriesGenuineFailures,
          firstFlowSeriesError,
        },
      );
    }
    // A flow-series error that isn't Neon being slow is a broken query: the
    // fires still land (without flow features), but it pages and the run
    // reports 'error'.
    const firstFlowSeriesGenuineErrorMeta =
      firstFlowSeriesGenuineError == null
        ? null
        : {
            ticker: firstFlowSeriesGenuineError.ticker,
            date: firstFlowSeriesGenuineError.date,
            error:
              firstFlowSeriesGenuineError.err instanceof Error
                ? firstFlowSeriesGenuineError.err.message
                : String(firstFlowSeriesGenuineError.err),
          };
    if (firstFlowSeriesGenuineError != null) {
      const message =
        'detect-lottery-fires: ticker flow series query error; fires written without flow features';
      ctx.logger.error(
        {
          err: firstFlowSeriesGenuineError.err,
          flowSeriesGenuineFailures,
          firstFlowSeriesGenuineError: firstFlowSeriesGenuineErrorMeta,
        },
        message,
      );
      Sentry.captureException(firstFlowSeriesGenuineError.err, {
        level: 'error',
        fingerprint: ['detect-lottery-fires', 'flow-series-error'],
        tags: {
          'cron.job': 'detect-lottery-fires',
          'cron.anomaly': 'flow-series-error',
        },
        extra: {
          flowSeriesGenuineFailures,
          firstFlowSeriesGenuineError: firstFlowSeriesGenuineErrorMeta,
        },
      });
    }
    if (candleFetchFailures > 0) {
      reportRunProblem(
        'candle-fetch-failed',
        'detect-lottery-fires: stock candle fetch failed; range_pos left null',
        {
          candleFetchFailures,
          candleFetchSkippedBreaker,
          firstCandleFetchError,
        },
      );
    }
    if (candleFetchEmpty > 0) {
      reportRunProblem(
        'candle-fetch-empty',
        'detect-lottery-fires: UW returned no stock candles; range_pos left null',
        { candleFetchEmpty, firstCandleFetchEmpty },
      );
    }
    // A fire's own trigger print always qualifies as its anchor (a scanned
    // tick: same chain and ticker, price > 0, not canceled, inside the
    // window). So a fire with no anchor means the tick scan and the lookup
    // disagree on ticker or time, a regression and not a quiet market. The
    // rows are written and the status stays 'success'; this makes it visible.
    if (anchorsMissing > 0) {
      reportRunProblem(
        'anchor-missing',
        'detect-lottery-fires: no anchor print found for a fresh fire; anchor columns left null',
        { anchorsMissing, anchorsFound },
      );
    }
    // An anchor was found but its print carried no trade code (UW sends ''
    // or omits it on some prints), so the fire is stored with an anchor id
    // and anchor_leg_kind NULL, which is not 'single'. Neither the badge nor
    // the refit filter can use it, and without this warning nothing shows
    // that the code stopped arriving. The rows are written and the status
    // stays 'success', as for anchor-missing.
    if (anchorsNoCode > 0) {
      reportRunProblem(
        'anchor-no-trade-code',
        'detect-lottery-fires: anchor print carries no trade code; anchor_leg_kind left null',
        { anchorsNoCode, anchorsFound },
      );
    }

    // Phase 6: per-tier counts live in the structured log payload below.
    // Sentry alert for "zero tier1 fires for N consecutive trading days"
    // MUST be (re)configured in the Sentry UI to query
    // `message:"detect-lottery-fires completed" feedTier1:0` — the feedTier*
    // counts are computed above through the exact feed tier logic (today's
    // fires, qas = GREATEST(0, score) + inversion bonus — no round-trip
    // deduct, no gamma, no fire count, matching the feed's qasExprText), so
    // a cutoff/scale mismatch that zeroes the feed's tier1 (the 2026-06-03
    // bug) also zeroes feedTier1 and trips the alert. NOTE: the legacy alert
    // keyed on `insertedTier1` (per-insert bare-score 9/7) is now stale —
    // that field was removed; repoint the Sentry query to feedTier1.
    ctx.logger.info(
      {
        scanned,
        chains: groups.size,
        skippedShort,
        skippedNoOi,
        totalFires,
        inserted,
        feedTier1,
        feedTier2,
        feedTier3,
        cooldownRepeatsToday,
        priorSeeds: priorByChain.size,
        gexHits,
        gexMisses,
        gexOutOfUniverse,
        gexLookupFailures,
        macroSnapshotFailures,
        candleFetchFailures,
        candleFetchEmpty,
        candleFetchSkippedIndex,
        candleFetchSkippedBreaker,
        candleFetchSkippedCutoff,
        takeitPrefetchFailures: takeitPrefetchError == null ? 0 : 1,
        takeitScoreFailures,
        weightsFallback: weightsFallback?.kind ?? null,
        flowSeriesFailures,
        flowSeriesSkippedBreaker,
        flowSeriesGenuineFailures,
        anchorsFound,
        anchorsMissing,
        anchorsNoCode,
        anchorLookupFailures: anchorLookupError == null ? 0 : 1,
      },
      'detect-lottery-fires completed',
    );

    // Status:
    //   - a genuine flow-series error or a Take-It prefetch error (a broken
    //     query, an invalid bundle, or a bad manifest entry such as one
    //     naming no lottery bundle, whether or not the last good model scored
    //     in its place) → 'error', whatever was written: it is a bug or bad
    //     config, and the cron monitor goes red;
    //   - else a Take-It prefetch that timed out or hit a Neon blip, or Blob
    //     unreachable with no bundle cached (takeit_prob NULL on every
    //     fire), a fire whose Take-It scoring threw (takeit_* NULL on that
    //     fire), a flow series that failed or was skipped by the breaker
    //     (no flow features or V2 score on that ticker's fires), a failed
    //     anchor-legs lookup, transient or not (anchor columns NULL on every
    //     fire), a stock candle lookup that failed, was skipped by the
    //     breaker or the 45 s run cutoff, or came back empty (range_pos NULL
    //     on that ticker's fires), a macro snapshot lookup that threw (that
    //     fire written with EMPTY_MACRO, so no direction gate), a GexBot
    //     snapshot lookup that threw (gex_* NULL on that fire), or a weights
    //     store that
    //     couldn't be read (the fires are scored with the seed, and their
    //     score_version says so) makes the run 'partial' when it wrote
    //     fires. With nothing written, no row was degraded and the run stays
    //     'success'; the counters and the Sentry event still show the
    //     failure.
    //
    // An empty candle answer counts: fires come from a live session's
    // trades, so UW having no 1-min bars for that ticker-day is a data gap,
    // and the row is written without range_pos. A cash-index root
    // (candleFetchSkippedIndex) doesn't count: UW won't serve its prices,
    // so its fires keep range_pos NULL by design (owner decision, D8). A
    // GexBot lookup that answered with no fresh snapshot (a miss) doesn't
    // count either: it is not a failure, and gexMisses tracks it.
    const degraded =
      takeitPrefetchError != null ||
      takeitScoreFailures > 0 ||
      flowSeriesFailures > 0 ||
      flowSeriesSkippedBreaker > 0 ||
      anchorLookupError != null ||
      candleFetchFailures > 0 ||
      candleFetchSkippedBreaker > 0 ||
      candleFetchSkippedCutoff > 0 ||
      candleFetchEmpty > 0 ||
      macroSnapshotFailures > 0 ||
      gexLookupFailures > 0 ||
      weightsFallback != null;
    const status: CronStatus =
      flowSeriesGenuineFailures > 0 || takeitPrefetchFailureKind === 'error'
        ? 'error'
        : degraded && inserted > 0
          ? 'partial'
          : 'success';
    return {
      status,
      rows: inserted,
      metadata: {
        scanned,
        chains: groups.size,
        skippedShort,
        skippedNoOi,
        totalFires,
        inserted,
        feedTier1,
        feedTier2,
        feedTier3,
        // A new key, so it lands in Axiom `meta`. null: the count query failed.
        cooldownRepeatsToday,
        priorSeeds: priorByChain.size,
        gexHits,
        gexMisses,
        gexOutOfUniverse,
        gexLookupFailures,
        macroSnapshotFailures,
        candleFetchFailures,
        candleFetchEmpty,
        candleFetchSkippedIndex,
        candleFetchSkippedBreaker,
        candleFetchSkippedCutoff,
        takeitPrefetchFailures: takeitPrefetchError == null ? 0 : 1,
        takeitPrefetchError,
        takeitPrefetchFailureKind,
        takeitScoreFailures,
        // 'transient' or 'error' when the weights store couldn't be read and
        // the run scored with the seed; null when both versions were loaded.
        weightsFallback: weightsFallback?.kind ?? null,
        flowSeriesFailures,
        flowSeriesSkippedBreaker,
        flowSeriesGenuineFailures,
        // Time spent waiting on flow series, against the 25 s phase budget.
        flowSeriesMs: Math.round(flowSeriesSpentMs),
        firstFlowSeriesError,
        firstFlowSeriesGenuineError: firstFlowSeriesGenuineErrorMeta,
        anchorsFound,
        anchorsMissing,
        anchorsNoCode,
        anchorLookupFailures: anchorLookupError == null ? 0 : 1,
        anchorLookupError,
        // An object: Axiom folds it into `meta`. total is read here, last.
        timingsMs: wholeMs({ ...stageMs, total: msSince(runStartedAt) }),
      },
    };
  },
);
