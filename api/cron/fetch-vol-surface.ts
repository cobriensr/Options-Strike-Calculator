/**
 * GET /api/cron/fetch-vol-surface
 *
 * Fetches SPX volatility surface data from three Unusual Whales endpoints:
 *   1. /stock/SPX/volatility/term-structure — ATM IV curve by expiry
 *   2. /stock/SPX/volatility/realized — 30D IV vs RV comparison
 *   3. /stock/SPX/iv-rank — IV rank (1-year percentile)
 *
 * Stores in vol_term_structure and vol_realized tables.
 * Runs daily post-close before build-features.
 *
 * Total API calls per invocation: 3
 *
 * Environment: UW_API_KEY, CRON_SECRET
 */

import { getDb, withDbRetry } from '../_lib/db.js';
import { Sentry } from '../_lib/sentry.js';
import logger from '../_lib/logger.js';
import { uwFetch, cronGuard, withRetry } from '../_lib/api-helpers.js';
import { reportCronRun } from '../_lib/axiom.js';
import {
  withCronCheckin,
  deriveCronStatus,
} from '../_lib/cron-instrumentation.js';

// ── Types ───────────────────────────────────────────────────

interface TermStructureRow {
  date: string;
  dte: number | string;
  days?: number | string;
  volatility: string;
  implied_move_perc?: string;
  implied_move?: string;
}

interface RealizedVolRow {
  date: string;
  implied_volatility: string;
  realized_volatility: string;
}

interface IvRankRow {
  date: string;
  iv_rank?: string;
  iv_rank_1y?: string;
}

// ── Fetch helpers ───────────────────────────────────────────

async function fetchTermStructure(apiKey: string): Promise<TermStructureRow[]> {
  return uwFetch<TermStructureRow>(
    apiKey,
    '/stock/SPX/volatility/term-structure',
  );
}

async function fetchRealizedVol(apiKey: string): Promise<RealizedVolRow[]> {
  return uwFetch<RealizedVolRow>(apiKey, '/stock/SPX/volatility/realized');
}

async function fetchIvRank(apiKey: string): Promise<IvRankRow[]> {
  return uwFetch<IvRankRow>(apiKey, '/stock/SPX/iv-rank');
}

// ── Store helpers ───────────────────────────────────────────

async function storeTermStructure(
  rows: TermStructureRow[],
  today: string,
): Promise<{ stored: number; skipped: number; failed: boolean }> {
  if (rows.length === 0) return { stored: 0, skipped: 0, failed: false };

  const sql = getDb();

  // Parse + filter to the rows that have a valid `days` before opening the
  // transaction. Rows with a NaN dte/days are dropped entirely (they were
  // `continue`d in the prior per-row loop) and never counted as stored or
  // skipped — preserving the original counting semantics.
  const parsed = rows
    .map((row) => {
      const days = Number.parseInt(String(row.dte ?? row.days), 10);
      if (Number.isNaN(days)) return null;
      const volatility = Number.parseFloat(String(row.volatility)) || 0;
      const impliedMove =
        Number.parseFloat(
          String(row.implied_move_perc ?? row.implied_move ?? ''),
        ) || null;
      return { days, volatility, impliedMove };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);

  if (parsed.length === 0) return { stored: 0, skipped: 0, failed: false };

  try {
    // Collapse the per-row INSERT loop into a single transaction round-trip.
    // Each ON CONFLICT (date, days) DO NOTHING RETURNING id either returns the
    // new row's id (stored) or an empty array (conflict → skipped).
    const results = await sql.transaction((txn) =>
      parsed.map(
        (row) => txn`
          INSERT INTO vol_term_structure (date, days, volatility, implied_move)
          VALUES (${today}, ${row.days}, ${row.volatility}, ${row.impliedMove})
          ON CONFLICT (date, days) DO NOTHING
          RETURNING id
        `,
      ),
    );

    let stored = 0;
    for (const result of results) {
      if (result.length > 0) stored++;
    }
    return { stored, skipped: parsed.length - stored, failed: false };
  } catch (err) {
    Sentry.captureException(err);
    logger.warn({ err }, 'Batch vol_term_structure insert failed');
    // `failed` lets the handler count this leg as failed: a rejected write
    // must not leave the run reporting a clean `ok` (R4).
    return { stored: 0, skipped: parsed.length, failed: true };
  }
}

async function storeRealizedVol(
  rvRows: RealizedVolRow[],
  ivRankRows: IvRankRow[],
  today: string,
): Promise<boolean> {
  if (rvRows.length === 0) return false;

  const sql = getDb();

  // Take the latest realized vol entry
  const latestRv = rvRows.at(-1)!;
  const iv30d = Number.parseFloat(String(latestRv.implied_volatility)) || null;
  const rv30d = Number.parseFloat(String(latestRv.realized_volatility)) || null;

  // Compute derived metrics
  const ivRvSpread = iv30d !== null && rv30d !== null ? iv30d - rv30d : null;
  const ivOverpricingPct =
    iv30d !== null && rv30d !== null && rv30d !== 0
      ? ((iv30d - rv30d) / rv30d) * 100
      : null;

  // Take the latest IV rank entry
  const latestIvRank = ivRankRows.length > 0 ? ivRankRows.at(-1) : null;
  const ivRank = latestIvRank
    ? Number.parseFloat(
        String(latestIvRank.iv_rank_1y ?? latestIvRank.iv_rank ?? ''),
      ) || null
    : null;

  await withDbRetry(
    () => sql`
      INSERT INTO vol_realized (
        date, iv_30d, rv_30d, iv_rv_spread,
        iv_overpricing_pct, iv_rank
      )
      VALUES (
        ${today}, ${iv30d}, ${rv30d}, ${ivRvSpread},
        ${ivOverpricingPct}, ${ivRank}
      )
      ON CONFLICT (date) DO UPDATE SET
        iv_30d             = EXCLUDED.iv_30d,
        rv_30d             = EXCLUDED.rv_30d,
        iv_rv_spread       = EXCLUDED.iv_rv_spread,
        iv_overpricing_pct = EXCLUDED.iv_overpricing_pct,
        -- iv_rank comes from a SEPARATE leg (the iv-rank fetch) than the
        -- realized-vol leg that gates this whole upsert. On a partial run
        -- where realized-vol landed but iv-rank failed, EXCLUDED.iv_rank is
        -- NULL — and a plain assignment would clobber a previously-stored
        -- good value. COALESCE keeps the existing iv_rank when the incoming
        -- value is NULL ("no new iv-rank data this run"). The other columns
        -- are NOT coalesced: they all derive from the realized-vol leg, which
        -- is guaranteed non-empty here (storeRealizedVol returns early when
        -- rvRows is empty), so their NULLs mean "this run had no parseable
        -- value" — a meaningful current-run state, not stale-vs-fresh.
        iv_rank            = COALESCE(EXCLUDED.iv_rank, vol_realized.iv_rank)
    `,
    2,
    10_000,
  );

  return true;
}

// ── Handler ─────────────────────────────────────────────────

export default withCronCheckin('fetch-vol-surface', async (req, res) => {
  const guard = cronGuard(req, res, { marketHours: false });
  if (!guard) return;
  const { apiKey, today } = guard;

  const startTime = Date.now();

  try {
    // Skip if data already exists for today
    const sql = getDb();
    const existing = await withDbRetry(
      () => sql`
        SELECT COUNT(*)::int AS cnt
        FROM vol_term_structure
        WHERE date = ${today}
      `,
      2,
      10_000,
    );
    const existingCount = (existing[0]?.cnt as number) ?? 0;
    if (existingCount > 0) {
      return res.status(200).json({
        skipped: true,
        reason: `Data already exists for ${today} (${existingCount} rows)`,
      });
    }

    // Fetch all three endpoints independently. Previously a single
    // Promise.all rejection discarded ALL three legs (e.g. an iv-rank 429
    // dropped a healthy term-structure + realized-vol fetch) and the whole
    // run 500'd. allSettled isolates each leg; the rejected ones are
    // captured to Sentry and the successful ones still store (BE-CRON-H4).
    const [tsSettled, rvSettled, ivRankSettled] = await Promise.allSettled([
      withRetry(() => fetchTermStructure(apiKey)),
      withRetry(() => fetchRealizedVol(apiKey)),
      withRetry(() => fetchIvRank(apiKey)),
    ]);

    let failureCount = 0;
    if (tsSettled.status === 'rejected') {
      failureCount += 1;
      logger.warn(
        { err: tsSettled.reason },
        'fetch-vol-surface: term-structure fetch failed',
      );
      Sentry.captureException(tsSettled.reason);
    }
    if (rvSettled.status === 'rejected') {
      failureCount += 1;
      logger.warn(
        { err: rvSettled.reason },
        'fetch-vol-surface: realized-vol fetch failed',
      );
      Sentry.captureException(rvSettled.reason);
    }
    if (ivRankSettled.status === 'rejected') {
      failureCount += 1;
      logger.warn(
        { err: ivRankSettled.reason },
        'fetch-vol-surface: iv-rank fetch failed',
      );
      Sentry.captureException(ivRankSettled.reason);
    }

    const tsRows = tsSettled.status === 'fulfilled' ? tsSettled.value : [];
    const rvRows = rvSettled.status === 'fulfilled' ? rvSettled.value : [];
    const ivRankRows =
      ivRankSettled.status === 'fulfilled' ? ivRankSettled.value : [];

    // Store whichever legs succeeded. realized-vol and iv-rank both feed
    // storeRealizedVol; if iv-rank failed but realized-vol succeeded we
    // still write the realized-vol row (iv_rank column lands null).
    const tsResult = await storeTermStructure(tsRows, today);
    const rvStored = await storeRealizedVol(rvRows, ivRankRows, today);

    // Status demotion via the shared helper. The leg count is derived from
    // the fetch list (term-structure, realized-vol, iv-rank), not a literal,
    // so 'error' tracks the number of legs. This cron's legacy success token
    // is 'ok' (its Axiom/response contract pins it), so we translate the
    // helper's 'success' → 'ok'; 'partial' and 'error' pass through unchanged.
    //
    // A term-structure INSERT that rejected is a failed leg too (R4). The
    // fetch and the write are the same leg, and a rejected fetch leaves no
    // rows to write, so one leg is never counted twice.
    //
    // Only two legs write a row: term-structure (vol_term_structure) and
    // realized-vol (vol_realized). iv-rank writes none of its own, it only
    // fills the iv_rank column of the realized-vol row, so an iv-rank answer
    // does not make a run that stored nothing a partial one. When a leg
    // failed (a fetch that rejected or the INSERT that rejected) and neither
    // row landed, nothing was stored: that is an error even if fewer than all
    // three legs failed. A run with no failure that stored nothing (a fetch
    // that came back empty) stays ok. A failed term-structure INSERT reports
    // `skipped: parsed.length`, so `failed` rules out reading that as rows
    // that were already there.
    if (tsResult.failed) failureCount += 1;
    const VOL_SURFACE_LEGS = 3;
    const tsHasRows =
      !tsResult.failed && tsResult.stored + tsResult.skipped > 0;
    const nothingLanded = failureCount > 0 && !tsHasRows && !rvStored;
    const derived = nothingLanded
      ? 'error'
      : deriveCronStatus(failureCount, VOL_SURFACE_LEGS);
    const status = derived === 'success' ? 'ok' : derived;
    const allFailed = derived === 'error';

    logger.info(
      {
        date: today,
        termStructure: tsResult,
        realizedVol: rvStored,
        failureCount,
        status,
        rawCounts: {
          tsRows: tsRows.length,
          rvRows: rvRows.length,
          ivRankRows: ivRankRows.length,
        },
      },
      'fetch-vol-surface completed',
    );

    const durationMs = Date.now() - startTime;

    await reportCronRun('fetch-vol-surface', {
      status,
      date: today,
      failureCount,
      termStructureStored: tsResult.stored,
      termStructureSkipped: tsResult.skipped,
      termStructureFailed: tsResult.failed,
      realizedVol: rvStored,
      rawCounts: {
        tsRows: tsRows.length,
        rvRows: rvRows.length,
        ivRankRows: ivRankRows.length,
      },
      durationMs,
    });

    // Return 500 when a leg failed and nothing was stored (`nothingLanded`:
    // every fetch failed, or a fetch or the term-structure write failed and
    // no row landed in either table) so withCronCheckin (which keys the
    // Sentry check-in off res.statusCode >= 400) fires an `error` check-in
    // instead of a green `ok`. A run with no failure stays 200 even when it
    // stored nothing, and so do partial failures: at least one leg's data
    // landed, and the `status: 'partial'` field + Axiom event carry the
    // degradation signal.
    return res.status(allFailed ? 500 : 200).json({
      job: 'fetch-vol-surface',
      status,
      date: today,
      failureCount,
      termStructure: tsResult,
      realizedVol: rvStored,
      rawCounts: {
        tsRows: tsRows.length,
        rvRows: rvRows.length,
        ivRankRows: ivRankRows.length,
      },
      durationMs,
    });
  } catch (err) {
    Sentry.setTag('cron.job', 'fetch-vol-surface');
    Sentry.captureException(err);
    logger.error({ err }, 'fetch-vol-surface error');
    // Same shape withCronInstrumentation sends for a throw: `message` is a
    // top-level Axiom column, `error` lands in `meta`.
    const message = err instanceof Error ? err.message : String(err);
    await reportCronRun('fetch-vol-surface', {
      status: 'error',
      message,
      error: message,
      durationMs: Date.now() - startTime,
    });
    return res.status(500).json({ error: 'Internal error' });
  }
});
