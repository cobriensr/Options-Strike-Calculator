/**
 * GET /api/cron/monitor-vega-spike
 *
 * Alerts on a minute of SPY or QQQ directional vega flow far larger than
 * anything earlier that day. A "spike" is defined by four concurrent gates
 * (detectSpike, api/_lib/vega-spike.ts):
 *
 *   1. Floor gate  — |dir_vega_flow| >= VEGA_SPIKE_FLOORS[ticker]
 *   2. Ratio gate  — |dir_vega_flow| >= VEGA_SPIKE_VS_PRIOR_MAX_RATIO × prior max
 *   3. Z-score gate — robust MAD-based score >= VEGA_SPIKE_Z_SCORE_THRESHOLD
 *   4. Elapsed gate — at least VEGA_SPIKE_MIN_BARS_ELAPSED baseline bars exist
 *
 * Uses median + MAD (not mean/std-dev) for the z-score; std-dev is
 * contaminated by the very spike we are detecting.
 *
 * It judges finished regular-session minutes, the judged one and the baseline
 * alike. The newest stored bar is left out: fetch-greek-flow-etf stores the
 * minute still running, and only a later bar shows that the one before it was
 * rewritten after it ended. Each run judges the last VEGA_SPIKE_LOOKBACK_BARS
 * finished minutes, because two bars can arrive at once and a run can fail.
 * A stored alert keeps its first figures (ON CONFLICT (ticker, timestamp) DO
 * NOTHING). A minute that did not fire is judged again while it is among those
 * last ones, so a revision in that time can still raise it.
 *
 * Judges the all-expiries series only (`expiry IS NULL`). vega_flow_etf also
 * holds a 0DTE series (`expiry = date`, migration #129) on a ticker's expiry
 * days. VEGA_SPIKE_FLOORS was sized on the all-expiries series, and the
 * candidate, the baseline statistics and the elapsed gate each need one row
 * per minute.
 *
 * A SPY and a QQQ spike within VEGA_SPIKE_CONFLUENCE_WINDOW_SEC seconds get
 * confluence = true. That is decided from the stored rows in every run that
 * evaluated a ticker, so it also holds when different runs stored the two.
 *
 * Stored in vega_spike_events table (migration #93).
 *
 * Schedule: vercel.json registers `* 13-21 * * 1-5` (every minute, market hours).
 *
 * Environment: CRON_SECRET
 */

import {
  deriveCronStatus,
  withCronCheckin,
} from '../_lib/cron-instrumentation.js';
import { getDb } from '../_lib/db.js';
import { Sentry } from '../_lib/sentry.js';
import logger from '../_lib/logger.js';
import { cronGuard, withRetry } from '../_lib/api-helpers.js';
import { reportCronRun } from '../_lib/axiom.js';
import { getMarketCloseHourET } from '../../src/data/marketHours.js';
import {
  etWallClockToUtcIso,
  getETMarketOpenUtcIso,
} from '../../src/utils/timezone.js';
import {
  VEGA_SPIKE_CONFLUENCE_WINDOW_SEC,
  VEGA_SPIKE_LOOKBACK_BARS,
} from '../_lib/constants.js';
import {
  findSpikes,
  type SpikeResult,
  type VegaFlowBar,
} from '../_lib/vega-spike.js';

// ── Types ───────────────────────────────────────────────────

interface TickerOutcome {
  fired: boolean;
  score: number | null;
  ratio: number | null;
  newRowId?: number;
  timestamp?: string | Date;
  error?: string;
}

// ── Per-ticker evaluation ───────────────────────────────────

/** The hits among the latest finished regular-session minutes, oldest first. */
async function findTodaysSpikes(
  ticker: string,
  today: string,
): Promise<SpikeResult[]> {
  const open = getETMarketOpenUtcIso(today);
  const closeHour = getMarketCloseHourET(today);
  const close =
    closeHour == null ? null : etWallClockToUtcIso(today, closeHour * 60);
  // A market holiday (reached with ?force=1) has no session to judge.
  if (open == null || close == null) return [];

  const sql = getDb();
  const rows = await withRetry(
    () =>
      sql`
      SELECT timestamp, dir_vega_flow
      FROM vega_flow_etf
      WHERE ticker = ${ticker}
        AND date = ${today}
        AND expiry IS NULL
        AND timestamp >= ${open}
      ORDER BY timestamp ASC
    `,
  );

  // Drop the newest bar first, then everything from the close on: the close's
  // own minute is what shows that the last session minute is finished.
  const closeMs = Date.parse(close);
  const finished = (rows as VegaFlowBar[])
    .slice(0, -1)
    .filter((bar) => new Date(bar.timestamp).getTime() < closeMs);

  return findSpikes(ticker, finished, VEGA_SPIKE_LOOKBACK_BARS);
}

async function evaluateTicker(
  ticker: string,
  today: string,
): Promise<TickerOutcome> {
  const spikes = await findTodaysSpikes(ticker, today);
  const sql = getDb();
  let stored: TickerOutcome | null = null;

  // Oldest first, so the newest row this run adds is the one reported.
  for (const spike of spikes) {
    const result = await withRetry(
      () => sql`
      INSERT INTO vega_spike_events (
        ticker, date, timestamp, dir_vega_flow, z_score, vs_prior_max,
        prior_max, baseline_mad, bars_elapsed, confluence
      ) VALUES (
        ${ticker}, ${today}, ${spike.timestamp}, ${spike.dirVegaFlow},
        ${spike.score}, ${spike.vsPriorMax}, ${spike.priorMax},
        ${spike.baselineMad}, ${spike.barsElapsed}, false
      )
      ON CONFLICT (ticker, timestamp) DO NOTHING
      RETURNING id
    `,
    );

    // Duplicate — already in DB from a prior run
    if (result.length === 0) continue;

    stored = {
      fired: true,
      score: spike.score,
      ratio: spike.vsPriorMax,
      newRowId: Number((result[0] as { id: number }).id),
      timestamp: spike.timestamp,
    };
    logger.info(
      {
        ticker,
        timestamp: spike.timestamp,
        score: spike.score,
        vsPriorMax: spike.vsPriorMax,
        dirVegaFlow: spike.dirVegaFlow,
      },
      'vega spike fired',
    );
    Sentry.metrics.count('vega_spike.fired', 1, {
      attributes: { ticker, confluence: 'false' },
    });
  }

  if (stored) return stored;
  const newest = spikes.at(-1);
  return {
    fired: false,
    score: newest?.score ?? null,
    ratio: newest?.vsPriorMax ?? null,
  };
}

// ── Handler ─────────────────────────────────────────────────

const EVALUATED_TICKERS = ['SPY', 'QQQ'] as const;

export default withCronCheckin('monitor-vega-spike', async (req, res) => {
  const guard = cronGuard(req, res, { requireApiKey: false });
  if (!guard) return;
  const { today } = guard;

  const startTime = Date.now();

  try {
    // Every slot is overwritten by the loop below (in its try or its catch),
    // so the type has no null slot to guard against when the run is reported.
    const tickers: Record<(typeof EVALUATED_TICKERS)[number], TickerOutcome> = {
      SPY: { fired: false, score: null, ratio: null },
      QQQ: { fired: false, score: null, ratio: null },
    };

    for (const ticker of EVALUATED_TICKERS) {
      try {
        tickers[ticker] = await evaluateTicker(ticker, today);
      } catch (err) {
        // A partial run is an ok check-in, so the capture is what puts the
        // failing ticker's error in Sentry (the log line alone is not).
        Sentry.captureException(err, { tags: { ticker } });
        logger.error({ err, ticker }, 'monitor-vega-spike per-ticker error');
        tickers[ticker] = {
          fired: false,
          score: null,
          ratio: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // A ticker whose evaluation threw is a failed leg (R4): some failing is
    // partial, every ticker failing is error. The success token here is the
    // cron's legacy 'ok'.
    const failedTickers = EVALUATED_TICKERS.filter(
      (t) => tickers[t].error !== undefined,
    ).length;

    // ── Confluence check ──────────────────────────────────
    // Decided from the stored rows, not from what this run inserted: two runs
    // may store the two tickers, and a run that failed between its INSERT and
    // this UPDATE is made good by the next. Skipped when no ticker was
    // evaluated.
    let confluence = false;
    if (failedTickers < EVALUATED_TICKERS.length) {
      const sql = getDb();
      const marked = await withRetry(
        () => sql`
        UPDATE vega_spike_events AS e
        SET confluence = true
        WHERE e.date = ${today}
          AND NOT e.confluence
          AND EXISTS (
            SELECT 1 FROM vega_spike_events AS peer
            WHERE peer.date = e.date
              AND peer.ticker <> e.ticker
              AND abs(extract(epoch FROM peer.timestamp - e.timestamp))
                <= ${VEGA_SPIKE_CONFLUENCE_WINDOW_SEC}
          )
        RETURNING e.ticker, e.timestamp
      `,
      );

      if (marked.length > 0) {
        confluence = true;
        // Intentional: this is a SECOND emit on top of the per-ticker emits in
        // evaluateTicker, so a confluent pair shows 3 vega_spike.fired counts.
        // It counts once for a run that marked rows, not once per row: normally
        // one count per pair. Sum by `confluence:true` to get confluent-event
        // count; sum by ticker to get raw event count. Do NOT collapse — Sentry
        // tag-based filtering depends on the per-ticker rows being present.
        Sentry.metrics.count('vega_spike.fired', 1, {
          attributes: { ticker: 'BOTH', confluence: 'true' },
        });
        logger.info({ marked }, 'vega spike confluence detected');
      }
    }

    const derived = deriveCronStatus(failedTickers, EVALUATED_TICKERS.length);
    const status = derived === 'success' ? 'ok' : derived;

    // The per-ticker catch captures each error on its own. An error run (every
    // ticker failed) also raises this run-level event, one fixed fingerprint
    // that groups every such run into one issue.
    if (derived === 'error') {
      Sentry.captureMessage('monitor-vega-spike: every ticker failed', {
        level: 'error',
        fingerprint: ['monitor-vega-spike', 'all-tickers-failed'],
        extra: {
          errors: { SPY: tickers.SPY.error, QQQ: tickers.QQQ.error },
        },
      });
    }

    const durationMs = Date.now() - startTime;
    await reportCronRun('monitor-vega-spike', {
      status,
      failedTickers,
      spy_fired: tickers.SPY.fired,
      qqq_fired: tickers.QQQ.fired,
      confluence,
      durationMs,
    });

    // 500 on a total failure so withCronCheckin (which keys the Sentry
    // check-in off res.statusCode >= 400) sends an error check-in instead of
    // a green ok. A partial run stays 200: one ticker was still evaluated.
    return res.status(derived === 'error' ? 500 : 200).json({
      job: 'monitor-vega-spike',
      status,
      tickers,
      confluence,
      durationMs,
    });
  } catch (err) {
    Sentry.setTag('cron.job', 'monitor-vega-spike');
    Sentry.captureException(err);
    logger.error({ err }, 'monitor-vega-spike error');
    return res.status(500).json({ error: 'Internal error' });
  }
});
