/**
 * GET /api/cron/fetch-outcomes
 *
 * End-of-day cron that populates the outcomes table with public market data:
 *   - SPX settlement (close), day OHLC, range
 *   - VIX close, VIX1D close, VIX3M close
 *
 * Runs after market close (~4:20-4:30 PM ET). Only executes between
 * 4:15 PM and 5:30 PM ET to avoid stale or unavailable data.
 *
 * Uses the Schwab pricehistory endpoint for SPX OHLC (5-min candles)
 * and the quotes endpoint for VIX/VIX1D close. `$VIX3M` is a quote call of
 * its own, run beside the VIX/VIX1D one (spec:
 * docs/superpowers/specs/2026-11-28-vix3m-close-design.md): how Schwab answers
 * a symbol it does not serve is unverified, and sharing the call could null
 * every VIX and VIX1D close. A missing `$VIX3M` close never loses the row: it
 * is saved without it, and when the saved row holds none the run warns once
 * and reports `partial` (an ok check-in: the NULL in the table is the signal).
 * The same goes for the day's analysis re-embed: a failed SELECT, UPDATE or
 * embedding is counted and reported as `partial`, with the counts and the
 * cause in the message.
 *
 * Idempotent: ON CONFLICT (date) DO UPDATE — safe to run multiple times.
 * `vix3m_close` is the one column a re-save without a value keeps.
 *
 * `?backfill=true` is the other mode (see handleBackfill below). It FILLS
 * history and never rewrites it: it inserts only the days that have no
 * outcomes row (ON CONFLICT DO NOTHING) and leaves every stored row as it
 * is. A day takes its OHLC and settlement (the daily bar's close) from the
 * Schwab daily SPX bars, its VIX close from the daily VIX bars, and its
 * VIX1D close from the CBOE map in Redis that refresh-vix1d keeps.
 *
 * Environment: SCHWAB_CLIENT_ID, SCHWAB_CLIENT_SECRET, CRON_SECRET
 */

import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  schwabFetch,
  withRetry,
  cronGuard,
  checkDataQuality,
  type ApiResult,
} from '../_lib/api-helpers.js';
import { Sentry, metrics } from '../_lib/sentry.js';
import { saveOutcome, insertOutcomeIfMissing, getDb } from '../_lib/db.js';
import { redis } from '../_lib/redis.js';
import logger from '../_lib/logger.js';
import type { Vix1dDailyMap } from './refresh-vix1d.js';
import {
  deriveCronStatus,
  withCronInstrumentation,
  type CronResult,
} from '../_lib/cron-instrumentation.js';
import {
  getETTime,
  getETDayOfWeek,
  getETDateStr,
} from '../../src/utils/timezone.js';
import { isTradingDay } from '../../src/data/marketHours.js';
import { buildAnalysisSummary, generateEmbedding } from '../_lib/embeddings.js';

// ── Time window check ──────────────────────────────────────

function isAfterClose(): boolean {
  const now = new Date();
  const day = getETDayOfWeek(now);
  if (day === 0 || day === 6) return false;

  const { hour, minute } = getETTime(now);
  const totalMin = hour * 60 + minute;
  // 4:15 PM = 975 min, 5:30 PM = 1050 min
  return totalMin >= 975 && totalMin <= 1050;
}

// ── Schwab response types ──────────────────────────────────

interface PriceCandle {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  datetime: number; // Unix ms
}

interface PriceHistoryResponse {
  candles: PriceCandle[];
  symbol: string;
  empty: boolean;
}

interface QuoteData {
  quote: {
    lastPrice: number;
    openPrice: number;
    highPrice: number;
    lowPrice: number;
    closePrice: number;
  };
}

interface QuotesResponse {
  [symbol: string]: QuoteData;
}

/**
 * Schwab's answer for `$VIX3M` alone. A symbol it does not serve is named under
 * `errors` (in a 200) or fails the call, and which one is unverified, so every
 * field is read as unknown.
 */
interface Vix3mQuotesResponse {
  $VIX3M?: { quote?: { lastPrice?: unknown; tradeTime?: unknown } };
  errors?: unknown;
}

// ── $VIX3M close ───────────────────────────────────────────

/** outcomes.vix3m_close is DECIMAL(6,2): a value at 10^4 or more fails the save. */
const VIX3M_COLUMN_LIMIT = 10_000;

interface Vix3mRead {
  /** The close to store, or null when there is no usable one. */
  close: number | null;
  /** What the warning carries when there is none; null when there is a close. */
  miss: Record<string, unknown> | null;
}

const noVix3m = (miss: Record<string, unknown>): Vix3mRead => ({
  close: null,
  miss,
});

/** Whether `tradeTime` (Schwab's epoch ms) falls on `dateStr`, an ET date. */
function isOnEtDate(tradeTime: unknown, dateStr: string): boolean {
  if (typeof tradeTime !== 'number' || !Number.isFinite(tradeTime)) {
    return false;
  }
  const at = new Date(tradeTime);
  return (
    tradeTime > 0 && !Number.isNaN(at.getTime()) && getETDateStr(at) === dateStr
  );
}

/**
 * The close in Schwab's `$VIX3M` answer, or why there is none. It must be a
 * finite price above zero that the column can hold, from a quote whose trade
 * time is on today's ET date: a price from an earlier session is no close for
 * today. `keys` and `errors` are what a moved key or a rejected symbol shows.
 */
function interpretVix3m(
  result: ApiResult<Vix3mQuotesResponse | null>,
  dateStr: string,
): Vix3mRead {
  if (!result.ok) {
    return noVix3m({
      why: 'call_failed',
      status: result.status,
      code: result.code,
      error: result.error,
    });
  }
  const { data } = result;
  // A 200 whose body is JSON null is a missing quote, not a thrown TypeError.
  if (data === null) return noVix3m({ why: 'no_quote', body: 'null' });
  const seen = { keys: Object.keys(data), errors: data.errors };
  const quote = data.$VIX3M?.quote;
  if (quote == null) return noVix3m({ why: 'no_quote', ...seen });
  const { lastPrice, tradeTime } = quote;
  if (
    typeof lastPrice !== 'number' ||
    !Number.isFinite(lastPrice) ||
    lastPrice <= 0 ||
    lastPrice >= VIX3M_COLUMN_LIMIT
  ) {
    return noVix3m({ why: 'unusable_price', lastPrice, tradeTime, ...seen });
  }
  if (!isOnEtDate(tradeTime, dateStr)) {
    return noVix3m({ why: 'stale_quote', lastPrice, tradeTime, ...seen });
  }
  return { close: lastPrice, miss: null };
}

/**
 * The `$VIX3M` quote call, best-effort: it never rejects, because a failure
 * here must not lose the SPX, VIX and VIX1D values of the row.
 */
async function readVix3mClose(dateStr: string): Promise<Vix3mRead> {
  try {
    const result = await withRetry(() =>
      schwabFetch<Vix3mQuotesResponse | null>(
        '/quotes?symbols=$VIX3M&fields=quote',
      ),
    );
    return interpretVix3m(result, dateStr);
  } catch (err) {
    return noVix3m({
      why: 'call_threw',
      thrown: err instanceof Error ? err.message : String(err),
    });
  }
}

// ── Upstream-failure sentinel ──────────────────────────────
//
// Distinct error class so the wrapper's errorStatus/errorPayload
// callbacks can route Schwab API failures to a 502 with the original
// error message preserved, instead of the default 500.

class UpstreamFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpstreamFetchError';
  }
}

// ── Main handler (force + post-close + holiday gates) ──────

const mainCron = withCronInstrumentation(
  'fetch-outcomes',
  async (ctx): Promise<CronResult> => {
    const { today: dateStr, logger: log } = ctx;

    const now = new Date();
    const start = now.getTime() - 24 * 60 * 60 * 1000;
    const end = now.getTime();

    const intradayResult = await withRetry(() =>
      schwabFetch<PriceHistoryResponse>(
        `/pricehistory?symbol=$SPX&periodType=day&frequencyType=minute&frequency=5` +
          `&startDate=${start}&endDate=${end}&needExtendedHoursData=false`,
      ),
    );

    if (!intradayResult.ok) {
      // Logged out is expected until a manual re-auth — skip without a
      // capture. Every other failure (token store down, data-API 401,
      // 5xx, network) stays a captured 502 below.
      if (intradayResult.code === 'SCHWAB_TOKEN_EXPIRED') {
        log.warn('fetch-outcomes: Schwab logged out — skipping until re-auth');
        return {
          status: 'skipped',
          message: 'Schwab logged out — re-auth at /api/auth/init',
          metadata: { skipped: true, reason: 'schwab_logged_out' },
        };
      }
      log.error(
        { error: intradayResult.error },
        'fetch-outcomes: Schwab intraday fetch failed',
      );
      throw new UpstreamFetchError(intradayResult.error);
    }

    // Filter to today's candles only (9:30 AM ET = 570 min)
    const candles = intradayResult.data.candles.filter((c) => {
      const cDate = new Date(c.datetime);
      const cDateStr = getETDateStr(cDate);
      if (cDateStr !== dateStr) return false;
      const { hour, minute } = getETTime(cDate);
      return hour * 60 + minute >= 570;
    });

    if (candles.length === 0) {
      log.warn('fetch-outcomes: No intraday candles found for today');
      return {
        status: 'skipped',
        message: 'No candles',
        metadata: { skipped: true, reason: 'No candles' },
      };
    }

    const dayOpen = candles[0]!.open;
    const dayHigh = Math.max(...candles.map((c) => c.high));
    const dayLow = Math.min(...candles.map((c) => c.low));
    const settlement = candles.at(-1)!.close;

    // Fetch VIX and VIX1D quotes (best-effort; VIX failure is non-fatal) and,
    // beside them, the $VIX3M quote in a call of its own. Together, not one
    // after the other: schwabFetch can take about 94 s a call in the worst
    // case, and a hung $VIX3M call must not hold the row past the function
    // limit, which would lose the SPX, VIX and VIX1D values too.
    const [quotesResult, vix3m] = await Promise.all([
      withRetry(() =>
        schwabFetch<QuotesResponse>('/quotes?symbols=$VIX,$VIX1D&fields=quote'),
      ),
      readVix3mClose(dateStr),
    ]);

    let vixClose: number | undefined;
    let vix1dClose: number | undefined;

    if (!quotesResult.ok) {
      log.warn(
        { error: quotesResult.error },
        'fetch-outcomes: VIX quotes failed, saving SPX data only',
      );
    } else {
      vixClose = quotesResult.data['$VIX']?.quote?.lastPrice;
      vix1dClose = quotesResult.data['$VIX1D']?.quote?.lastPrice;
    }

    // Save to outcomes table (upserts on date). A run with no $VIX3M close
    // keeps the one an earlier run stored (COALESCE), so what counts as
    // missing is what the saved row holds, not what this run read.
    const saved = await saveOutcome({
      date: dateStr,
      settlement,
      dayOpen,
      dayHigh,
      dayLow,
      vixClose,
      vix1dClose,
      vix3mClose: vix3m.close ?? undefined,
    });
    const vix3mMissing = saved.vix3mClose === null;
    if (vix3mMissing) {
      // One grouped warning, a record to search: it does not page (a partial
      // run is an ok check-in), and the NULL in the table is the signal.
      const details = {
        date: dateStr,
        ...(vix3m.miss ?? { why: 'not_stored' }),
      };
      log.warn(details, 'fetch-outcomes: no $VIX3M close saved');
      Sentry.captureMessage('fetch-outcomes: no $VIX3M close', {
        level: 'warning',
        fingerprint: ['fetch-outcomes-vix3m-missing'],
        extra: details,
      });
    }

    // Re-embed analyses from today with outcome data. This upgrades the
    // pre-trade embedding to include settlement + correctness, making future
    // retrieval richer when this day appears as a historical analog. Awaited:
    // an instance can be frozen once the response is sent, which would skip
    // the day's last analyses without a trace. A failure inside it (the
    // SELECT, a row's UPDATE, or an embedding that comes back null) is
    // counted, sent to Sentry and reported below as partial. The outcome row
    // is already saved, so the run does not fail.
    const embed = await enrichAnalysisEmbeddings(dateStr, settlement);

    // Data quality check: alert if settlement is null
    const qcRows = await getDb()`
      SELECT settlement FROM outcomes WHERE date = ${dateStr}
    `;
    const hasSettlement = qcRows.length > 0 && qcRows[0]!.settlement != null;
    await checkDataQuality({
      job: 'fetch-outcomes',
      table: 'outcomes',
      date: dateStr,
      total: qcRows.length,
      nonzero: hasSettlement ? 1 : 0,
      minRows: 0,
    });

    const rangePts = Math.round(dayHigh - dayLow);
    log.info(
      {
        date: dateStr,
        settlement,
        range: rangePts,
        vixClose,
        vix1dClose,
        vix3mClose: saved.vix3mClose,
        candles: candles.length,
      },
      'fetch-outcomes: saved',
    );

    // Each cause that is present goes into the message, so a run with two
    // problems names both. Partial is still a 200 with an ok check-in.
    const causes: string[] = [];
    if (vix3mMissing) causes.push('No $VIX3M close saved');
    if (embed.selectFailed) {
      causes.push('analysis embeddings SELECT failed');
    } else if (embed.failed > 0) {
      causes.push(
        `${embed.failed} of ${embed.rows} analysis embeddings failed`,
      );
    }

    return {
      status: causes.length > 0 ? 'partial' : 'success',
      ...(causes.length > 0 && { message: causes.join('; ') }),
      metadata: {
        date: dateStr,
        settlement,
        dayOpen,
        dayHigh,
        dayLow,
        rangePts,
        vixClose: vixClose ?? null,
        vix1dClose: vix1dClose ?? null,
        vix3mClose: saved.vix3mClose,
        embeddingRows: embed.rows,
        embeddingUpdated: embed.updated,
        embeddingFailed: embed.failed,
        embeddingSelectFailed: embed.selectFailed,
        ...(vix3mMissing && { reason: 'vix3m_missing' }),
      },
    };
  },
  {
    requireApiKey: false,
    // Disable the default isMarketHours() gate; the dynamic predicate
    // below owns the time window (4:15-5:30 PM ET, plus ?force=true,
    // plus the holiday filter that ?force=true also bypasses).
    marketHours: false,
    dynamicTimeCheck: (req) => {
      const force = req.query?.force === 'true';
      if (force) return { run: true, reason: 'force=true' };
      if (!isAfterClose()) {
        return { run: false, reason: 'Outside time window' };
      }
      // Holiday gate: skip NYSE-closed days so we don't silently report
      // success after calling Schwab on Thanksgiving/Christmas/etc.
      // ?force=true above bypasses this so a trader can manually re-run
      // on any calendar day.
      const todayStr = getETDateStr(new Date());
      if (!isTradingDay(todayStr)) {
        return { run: false, reason: 'not_trading_day' };
      }
      return { run: true, reason: 'in window' };
    },
    // Schwab API failure → 502 with the original message; everything
    // else (DB errors, etc.) keeps the default 500 + 'Internal error'.
    errorStatus: (err) => (err instanceof UpstreamFetchError ? 502 : 500),
    errorPayload: (err) =>
      err instanceof UpstreamFetchError ? { error: err.message } : {},
  },
);

// ── Top-level dispatch (backfill vs main) ──────────────────

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.query.backfill === 'true') {
    // Backfill bypasses time check but still needs auth — check method +
    // secret only. Bespoke response shape (`{backfill, status, saved,
    // present, skipped}`) keeps it out of the standard wrapper. It is
    // triggered by hand, not scheduled: no cron monitor or Axiom event
    // covers it, so the HTTP status (500 when every day failed) and the
    // Sentry event are its failure signals.
    const guard = cronGuard(req, res, {
      marketHours: false,
      requireApiKey: false,
    });
    if (!guard) return;
    return handleBackfill(res);
  }
  return mainCron(req, res);
}

// ── Outcome enrichment ─────────────────────────────────────

/** What one re-embed pass did, so the handler can report it honestly. */
interface EmbeddingEnrichment {
  /** Analyses rows read for the day (0 when the SELECT failed). */
  rows: number;
  /** Rows whose new embedding was written. */
  updated: number;
  /**
   * Rows left with their old embedding: the summary or the UPDATE threw, or
   * OpenAI gave no vector (generateEmbedding returns null, it never throws).
   */
  failed: number;
  /** The analyses SELECT failed: no row was tried, and how many there were is unknown. */
  selectFailed: boolean;
}

/**
 * Re-embed analyses from a given date to include settlement + correctness.
 * Fetches the analysis rows with snapshot context, rebuilds the summary
 * with outcome data, generates a new embedding, and overwrites the old one.
 * A failure never throws out of it: it is counted in the result.
 */
async function enrichAnalysisEmbeddings(
  dateStr: string,
  settlement: number,
): Promise<EmbeddingEnrichment> {
  const sql = getDb();

  let rows: Record<string, unknown>[];
  try {
    rows = await withRetry(
      () => sql`
        SELECT a.id, a.mode, a.entry_time, a.structure, a.confidence,
               a.suggested_delta, a.spx, a.vix, a.vix1d, a.hedge,
               (a.full_response->'review'->>'wasCorrect')::boolean AS was_correct,
               ms.vix_term_signal, ms.regime_zone, ms.dow_label
        FROM analyses a
        LEFT JOIN market_snapshots ms ON ms.id = a.snapshot_id
        WHERE a.date = ${dateStr}
      `,
    );
  } catch (error_) {
    logger.error(
      { err: error_, date: dateStr },
      'fetch-outcomes: analysis embedding SELECT failed',
    );
    metrics.increment('fetch_outcomes.embedding_enrich_error');
    Sentry.captureException(error_);
    return { rows: 0, updated: 0, failed: 0, selectFailed: true };
  }

  let updated = 0;
  let rowErrors = 0;
  let noEmbedding = 0;
  for (const row of rows) {
    try {
      const summary = buildAnalysisSummary({
        date: dateStr,
        mode: row.mode as string,
        vix: row.vix == null ? null : Number(row.vix),
        vix1d: row.vix1d == null ? null : Number(row.vix1d),
        spx: row.spx == null ? null : Number(row.spx),
        structure: row.structure as string,
        confidence: row.confidence as string,
        suggestedDelta:
          row.suggested_delta == null ? null : Number(row.suggested_delta),
        hedge: (row.hedge as string) ?? null,
        vixTermShape: (row.vix_term_signal as string) ?? null,
        gexRegime: (row.regime_zone as string) ?? null,
        dayOfWeek: (row.dow_label as string) ?? null,
        settlement,
        wasCorrect: row.was_correct == null ? null : Boolean(row.was_correct),
      });

      // generateEmbedding catches every error and returns null, so a retry
      // around it would never run: the null is the failure, and it is
      // counted. It reports a thrown error itself, but an empty `data`
      // answer from OpenAI comes back as null with nothing reported; the
      // partial status and the failed count cover both.
      const embedding = await generateEmbedding(summary);
      if (!embedding) {
        noEmbedding++;
        continue;
      }

      const vectorLiteral = `[${embedding.join(',')}]`;
      await withRetry(
        () => sql`
          UPDATE analyses
          SET analysis_embedding = ${vectorLiteral}::vector
          WHERE id = ${row.id as number}
        `,
      );
      updated++;
    } catch (error_) {
      rowErrors++;
      logger.error(
        { err: error_, date: dateStr, analysisId: row.id },
        'fetch-outcomes: analysis embedding row failed',
      );
      metrics.increment('fetch_outcomes.embedding_enrich_error');
      Sentry.captureException(error_);
    }
  }

  if (rows.length > 0) {
    logger.info(
      { date: dateStr, count: rows.length, updated, rowErrors, noEmbedding },
      'fetch-outcomes: enriched analysis embeddings with settlement',
    );
  }

  return {
    rows: rows.length,
    updated,
    failed: rowErrors + noEmbedding,
    selectFailed: false,
  };
}

// ── Backfill handler ────────────────────────────────────────

interface DailyCandle {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  // Unix ms. Schwab stamps a daily bar at a midnight in CT/ET (04:00-06:00Z),
  // not at midnight UTC, so getETDateStr of the stamp names the trading day.
  datetime: number;
}

interface DailyHistoryResponse {
  candles: DailyCandle[];
  symbol: string;
  empty: boolean;
}

/**
 * The CBOE VIX1D daily map, written to this Redis key by
 * api/cron/refresh-vix1d.ts and read by api/vix1d-daily.ts.
 */
const VIX1D_MAP_KEY = 'vix1d:daily-map';

/**
 * The VIX1D daily map, or null when it can't be had. Schwab's daily history
 * has no VIX1D, so the CBOE map is the backfill's only source for it, but it
 * is optional: a missing or empty map and a failed Redis read each warn with
 * their cause and return null, and the days are saved with a NULL
 * vix1d_close instead of the run failing.
 */
async function readVix1dMap(): Promise<Vix1dDailyMap | null> {
  let map: Vix1dDailyMap | null;
  try {
    map = await redis.get<Vix1dDailyMap>(VIX1D_MAP_KEY);
  } catch (err) {
    logger.warn(
      { err, key: VIX1D_MAP_KEY },
      'fetch-outcomes: backfill VIX1D map read failed, saving NULL vix1d_close',
    );
    return null;
  }
  if (!map || Object.keys(map).length === 0) {
    logger.warn(
      { key: VIX1D_MAP_KEY },
      'fetch-outcomes: backfill VIX1D map missing or empty in Redis (refresh-vix1d has not run, or the key expired), saving NULL vix1d_close',
    );
    return null;
  }
  return map;
}

/**
 * Fill the outcomes of the last ~62 days that have no row. Existing rows are
 * never touched (insertOutcomeIfMissing is ON CONFLICT DO NOTHING), so a
 * re-run is harmless and a stored vix1d_close survives. Each missing day
 * takes its settlement (the daily bar's close) and OHLC from the Schwab
 * daily SPX bars, its VIX close from the daily VIX bars and its VIX1D close
 * from the CBOE map. A failed SPX or VIX history call answers 502 before any
 * insert (a day saved without its VIX close can't be filled by a re-run); the
 * CBOE map is optional.
 */
async function handleBackfill(res: VercelResponse) {
  try {
    // Fetch ~2 months of daily SPX candles
    const now = Date.now();
    const twoMonthsAgo = now - 62 * 24 * 60 * 60 * 1000;

    const spxResult = await schwabFetch<DailyHistoryResponse>(
      `/pricehistory?symbol=$SPX&periodType=month&period=2&frequencyType=daily&frequency=1`,
    );

    if (!spxResult.ok) {
      return res.status(502).json({ error: spxResult.error });
    }

    // Also fetch VIX daily candles for the same period
    const vixResult = await schwabFetch<DailyHistoryResponse>(
      `/pricehistory?symbol=$VIX&periodType=month&period=2&frequencyType=daily&frequency=1`,
    );

    // A failed VIX history call stops the run, as a failed SPX one does. The
    // insert is DO NOTHING, so a day saved without its VIX close would keep a
    // NULL vix_close that a re-run cannot fill.
    if (!vixResult.ok) {
      return res.status(502).json({ error: vixResult.error });
    }

    const vixByDate = new Map<string, DailyCandle>();
    for (const c of vixResult.data.candles) {
      const d = getETDateStr(new Date(c.datetime));
      vixByDate.set(d, c);
    }

    // saved: inserted now. present: the date already had a row, left as is.
    // skipped: the insert failed.
    let saved = 0;
    let present = 0;
    let skipped = 0;
    const insertedDates: string[] = [];
    // The inserted days stored with a NULL vix1d_close: the map had no close
    // for them (or no map at all). A re-run cannot fill them (the day now has
    // a row, and the insert is DO NOTHING), so the run names them.
    const vix1dMissingDates: string[] = [];
    const failedDates: string[] = [];
    let firstError: unknown;

    // Filter to only completed days (exclude today if market still open)
    const todayStr = getETDateStr(new Date());
    const candles = spxResult.data.candles.filter((c) => {
      const d = getETDateStr(new Date(c.datetime));
      return d !== todayStr && c.datetime >= twoMonthsAgo;
    });

    // Two months of daily history always holds completed sessions, so an
    // empty set means Schwab sent nothing usable. Throw to the catch below
    // (500 + Sentry) rather than reporting a quiet success.
    if (candles.length === 0) {
      throw new Error(
        'fetch-outcomes backfill: Schwab returned no completed daily SPX candles',
      );
    }

    const vix1dMap = await readVix1dMap();

    for (const candle of candles) {
      const dateStr = getETDateStr(new Date(candle.datetime));

      try {
        const vixCandle = vixByDate.get(dateStr);
        const vix1dClose = vix1dMap?.[dateStr]?.c;

        const inserted = await insertOutcomeIfMissing({
          date: dateStr,
          settlement: candle.close,
          dayOpen: candle.open,
          dayHigh: candle.high,
          dayLow: candle.low,
          vixClose: vixCandle?.close,
          vix1dClose,
        });
        if (inserted) {
          saved++;
          insertedDates.push(dateStr);
          if (vix1dClose == null) vix1dMissingDates.push(dateStr);
        } else {
          present++;
        }
      } catch (err) {
        logger.warn({ err, date: dateStr }, 'Backfill: skipped candle');
        skipped++;
        failedDates.push(dateStr);
        firstError ??= err;
      }
    }

    if (vix1dMissingDates.length > 0) {
      logger.warn(
        { dates: vix1dMissingDates },
        'fetch-outcomes: backfill stored days with no VIX1D close (NULL vix1d_close; a re-run will not fill them)',
      );
    }

    // Derived from failures only: days that were already stored are not
    // failures, so an all-present run is a success. Some days failing →
    // 'partial'; every day failing → 'error' (500).
    const status = deriveCronStatus(skipped, candles.length);

    if (skipped > 0) {
      // One event per run, not per day, carrying the first error.
      Sentry.captureException(firstError, {
        tags: { 'cron.job': 'fetch-outcomes', mode: 'backfill' },
        extra: { saved, skipped, total: candles.length, failedDates },
      });
    }

    logger.info(
      {
        status,
        saved,
        present,
        skipped,
        total: candles.length,
        insertedDates,
      },
      'fetch-outcomes: backfill complete',
    );

    // The run is triggered by hand, so the response is what the operator
    // reads: the counts, the days inserted and the ones left without VIX1D.
    return res.status(status === 'error' ? 500 : 200).json({
      backfill: true,
      status,
      saved,
      present,
      skipped,
      insertedDates,
      vix1dMissingDates,
    });
  } catch (err) {
    Sentry.setTag('cron.job', 'fetch-outcomes');
    Sentry.captureException(err);
    logger.error({ err }, 'fetch-outcomes: backfill error');
    return res.status(500).json({ error: 'Internal error' });
  }
}
