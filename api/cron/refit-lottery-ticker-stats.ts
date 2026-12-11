/**
 * GET /api/cron/refit-lottery-ticker-stats
 *
 * Daily SHADOW refit of the per-ticker inversion quality in
 * `lottery_ticker_stats` (inversion_lcb_21d/90d, blend, quintile, n_21d/90d)
 * from the live enrichment in lottery_finder_fires. It is a DB-only port of
 * `refit_ticker_inversion_stats` (scripts/enrich_lottery_outcomes.py); the
 * math lives in api/_lib/lottery-ticker-refit.ts.
 *
 * SHADOW MODE: it computes the would-be stats and records them, but it does
 * NOT write lottery_ticker_stats, which still drives Q1/Q2 suppression
 * (lottery-suppression.ts) and the inversion score bonus
 * (lottery-inversion-bonus.ts). The live table was frozen on 2026-06-17,
 * when the local nightly stopped. Why it stays a report:
 *   - The refit counts only `inversion_version` 2 values, the causal rollover
 *     exit sold at the bid (`readTickerWindowCounts` in
 *     api/_lib/lottery-ticker-refit.ts). Values of the old hindsight rule
 *     (version 1) are left out, and the nightly pass does not redo fires
 *     before 2026-12-11 (NEW_RULE_FROM in scripts/enrich_lottery_outcomes.py),
 *     so a ticker has counts only for sessions from that date on. A ticker
 *     with fewer than 10 resolved fires in a window gets no bound there, and
 *     thin inputs clear quintiles and
 *     switch suppression off for those tickers. The same happened while
 *     the inputs were empty, from late June until enrichment resumed
 *     (docs/superpowers/specs/lottery-enrichment-starvation-2026-10-02.md).
 *     writeLiveTickerStats refuses any write that would clear more live
 *     quintiles than it keeps or re-fits.
 *   - The values come only from the nightly Full Tape pass, a night after
 *     the session (see Schedule below). Each row records its source in
 *     inversion_source and its rule in inversion_version.
 *   - It stays a report until the owner decides to switch it on: Phase 3 of
 *     docs/superpowers/plans/2026-12-09-lottery-exit-fix.md, which runs only
 *     after the new rule's values are checked. The owner chose not to redo
 *     the history (Phase 2's recompute), so those values exist only from
 *     2026-12-11 on.
 *
 * Where to inspect a run: the cron metadata (Axiom `refit-lottery-ticker-
 * stats` events and the HTTP response) carries the coverage and the diff
 * against the live quintiles. The structured log line also carries every
 * ticker's would-be stats, and a Sentry breadcrumb carries the summary.
 *
 * PROMOTION: once coverage and the diff look right, set PROMOTE_TO_LIVE
 * below to `true`. That one line makes each run also UPDATE
 * lottery_ticker_stats (UPDATE-only, like the Python refit). It is a code
 * constant, not an env var: promotion is a reviewed, one-time decision.
 *
 * Schedule: `55 23 * * 1-5`, after the last enrich-lottery-outcomes slot
 * (23:40 UTC), so the day's tape outcomes are in. Its inversions are not:
 * they arrive from the nightly Full Tape pass the next morning, so the refit
 * sees them a day late.
 *
 * Environment: CRON_SECRET
 */

import { getDb } from '../_lib/db.js';
import { Sentry } from '../_lib/sentry.js';
import {
  withCronInstrumentation,
  type CronResult,
} from '../_lib/cron-instrumentation.js';
import {
  buildShadowReport,
  computeTickerInversionStats,
  readLiveTickerStats,
  readTickerWindowCounts,
  writeLiveTickerStats,
} from '../_lib/lottery-ticker-refit.js';

/**
 * PROMOTION SWITCH. `false` = shadow (compute + report only). `true` = also
 * write the refit into lottery_ticker_stats on every run.
 */
const PROMOTE_TO_LIVE: boolean = false;

export default withCronInstrumentation(
  'refit-lottery-ticker-stats',
  async (ctx): Promise<CronResult> => {
    const sql = getDb();
    const [counts, live] = await Promise.all([
      readTickerWindowCounts(sql),
      readLiveTickerStats(sql),
    ]);
    const stats = computeTickerInversionStats(counts);
    const report = buildShadowReport(stats, live);
    const mode = PROMOTE_TO_LIVE ? 'live' : 'shadow';

    const { changes, ...summary } = report;
    const headline =
      `refit-lottery-ticker-stats (${mode}): ${report.tickersWithBlend}/` +
      `${report.tickersSeen} tickers have a blend; ` +
      `${changes.length} quintile change(s) vs live`;
    ctx.logger.info({ mode, ...report, stats }, headline);
    Sentry.addBreadcrumb({
      category: 'lottery.refit',
      level: 'info',
      message: headline,
      data: summary,
    });

    const written = PROMOTE_TO_LIVE
      ? await writeLiveTickerStats(sql, stats, report)
      : 0;

    return {
      status: 'success',
      rows: written,
      message: headline,
      metadata: { mode, ...report },
    };
  },
  // Runs after the close; DB-only (no UW call).
  { marketHours: false, requireApiKey: false },
);
