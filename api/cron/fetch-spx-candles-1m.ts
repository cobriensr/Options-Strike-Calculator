/**
 * GET /api/cron/fetch-spx-candles-1m
 *
 * Stores Schwab's own 1-minute `$SPX` and `$NDX` bars in index_candles_1m
 * (symbols SPX and NDX) a few seconds after each minute closes. Spec:
 * docs/superpowers/specs/2026-12-05-index-candles-schwab-design.md, section 2.
 * It runs every minute 13-21 UTC on weekdays, and cronGuard's default gate
 * keeps it to 09:25 ET through the close + 5 min. The file name stays for the
 * schedule and the Sentry monitor slug.
 *
 * Timing. Vercel starts the job about 48 s into each minute (runtime logs,
 * 2026-12-07), while that minute's bar is still forming. After cronGuard the
 * run waits for the next minute to start, plus 2 s and a random 0-3 s
 * (`waitForMinuteBoundary`, which replaces cronJitter here), so the bar that
 * just closed is stored about 3-6 s after its close. From the end of the wait,
 * every Schwab and UW call gets a deadline from one 30 s budget, at most 10 s a
 * call; a call with no budget left is not made, and a missed deadline counts
 * as a failed call. A deadline abandons the call, it can't cancel it: the
 * call runs on to its own timeout (schwabFetch 30 s an attempt, uwFetch 15 s),
 * and an abandoned UW call keeps its UW concurrency slot meanwhile. The wait
 * (25 s at most) plus the 30 s budget fit the function's 120 s maxDuration
 * (vercel.json) with room for a normal run's DB calls. The DB calls have no
 * run budget, only withDbRetry's per call (3 attempts of 10 s plus 3 s of
 * backoff, about 33 s each, and a run makes up to 7 of them: the stored-rows
 * read and three writes a symbol). The up to two prior-session reads are held
 * to 2 attempts of 5 s plus 1 s of backoff, about 11 s each: they come at the
 * one moment the run must still write, and a timed-out attempt is abandoned,
 * not cancelled. So in a Neon outage a run can outlast the 120 s; then Vercel
 * ends it, the monitor records the timeout, and the next run redoes the day's
 * minutes (every write is idempotent). A run before 09:31 ET, when no regular
 * minute has closed yet, returns 'ok' with reason 'before_open' and calls
 * nothing.
 *
 * What is stored. Regular-session minutes only, 09:30 ET to the minute before
 * the close (13:00 ET on a half day): no pre- or post-market rows, and the
 * anchor columns stay NULL. Each run reads today's stored regular rows once,
 * then per symbol, SPX then NDX (one UW concurrency slot at a time, unless
 * an abandoned UW call still holds one):
 *   - Schwab /pricehistory answers the whole day. Only closed bars count, and
 *     its newest bar waits until a later bar proves it final
 *     (`closedSchwabBars`).
 *   - UW /stock/{SPY|QQQ}/ohlc/1m gives the closed ETF bars: each row's
 *     volume, and the fallback's bar. UW's newest bar is still forming
 *     whatever our clock says, so a bar counts only when it starts before
 *     both the run's minute and UW's newest.
 *   - `decideLiveWrites` decides every closed minute of the day: a trusted
 *     Schwab bar is written as source 'schwab'; a minute with no trusted
 *     Schwab bar gets the closed ETF bar times the fallback ratio
 *     ('etf_live'); a stored Schwab row inside a frozen flat run (the quote
 *     stopped while the ETF moved) is demoted to that bar.
 *
 * The fallback ratio is the reference: the median stored Schwab close over the
 * ETF close across the latest 30 trusted Schwab minutes, at least 5. With no
 * reference (the open), and only when a minute needs a fallback, one /quotes
 * call per run, shared by both symbols, gives the ratio if the index traded
 * within 30 s of the run. With neither (Schwab down whole at the open, as on
 * 2026-12-09), and still only when a minute needs a fallback, the third and
 * last ratio is the prior session's: the same median over the latest 30
 * stored Schwab minutes before today, from the last 14 days, joined to
 * etf_candles_1m, at least 5 (`loadPriorSessionRatio`, one read a symbol). It
 * is read only when a minute with no stored row needs a fallback: a stored
 * untrusted Schwab row alone does not call for it, and a run on this ratio
 * never demotes one (`keepUntrusted`), because yesterday's ratio is good
 * enough for a minute Schwab never delivered, not for replacing a Schwab bar
 * already held. It reads low by about one quarter's dividend yield on the
 * ETF's ex-dividend day, until Schwab or /quotes is back; the nightly settle
 * replaces those rows with Schwab's.
 *
 * Fences. Every write goes through `writeIndexRows` (index-candles-write.ts,
 * shared with the nightly settle), a `bulkUpsert` through the revision log
 * (index_candles_1m_revisions, writer 'fetch-spx-candles-1m', the name the
 * settle reads its first session by): a row is rewritten, and logged, only
 * when a value differs. Schwab rows never overwrite a NULL-source row (written
 * before migration #216, the history runbooks' to change); fallback rows only
 * overwrite 'etf_live', so a slow or overlapping run never replaces a Schwab
 * row; demotions only overwrite 'schwab'.
 *
 * Status. 'error' (500) on a Schwab login lapse, with reason
 * 'schwab_logged_out', even when fallback bars were written: the owner has
 * to log in. api/_lib/schwab.ts reports the lapse itself, once, so this cron
 * files no exception for it; its red monitor is the signal. 'error' too when
 * both symbols failed. A symbol fails when it wrote nothing while a closed
 * minute that was missing at the start of the run is still missing (not
 * counting Schwab's held-back newest bar, or a minute whose ETF bar UW is
 * still forming: no run could store those yet), when a write rejects, or
 * when it throws. UW's newest bar counts as forming only when it starts
 * within a minute of the run's minute: a staler answer excuses nothing (the
 * rule bites only when the symbol wrote nothing this run). 'partial' (200)
 * when one symbol failed, a minute stayed empty, or a Schwab or UW call
 * failed; 'ok' otherwise, including the runs after the close that find every
 * minute stored. The check-in follows the HTTP status (withCronCheckin).
 *
 * A failed Schwab call is counted, logged and reported, not sent to Sentry:
 * the job runs every minute, and the fallback-streak alert and the monitor
 * catch a persistent failure. Two kinds are also captured, each a bug on our
 * side rather than Schwab's answer: a Schwab call that throws (schwabFetch
 * answers every expected failure with ok:false), and a parse of Schwab's
 * body that throws anything but a SettleFailure (a SettleFailure is Schwab's
 * bad answer, and counts like any failed call). Each goes to Sentry, tagged
 * with the cron and the symbol, and is then handled as a failed call like the
 * rest, so the fallback still runs. A failed UW call is
 * counted and logged, and raises one Sentry warning (the Schwab bars still
 * land, with volume 0). A failed prior-session read is the same: counted,
 * logged, one Sentry warning of one fixed text, no ratio for the symbol, and
 * the Schwab bars still land. A malformed UW candle is dropped, then counted
 * and logged on every run, but raises one Sentry warning per symbol and
 * session (`alertOncePerSession`, which emails nobody for it): UW serves the
 * same bad candle all day. A rejected write or any other throw is captured
 * once per symbol, tagged with the cron and the symbol, and fails the symbol.
 * The exception is a throw from an alert or the volume check, which run after
 * the writes: it is captured with step 'monitoring' and does not fail the
 * symbol, since its rows already landed.
 *
 * Alerts reach the owner once per symbol, kind and session
 * (`alertOncePerSession`): a stored Schwab bar revised outside the 10-minute
 * rewrite window, and the last 5 stored minutes all 'etf_live' (not during a
 * lapse).
 *
 * Storage: index_candles_1m (migrations #52, #54, #112-#114, #123; `source`
 * and index_candles_1m_revisions #216), UNIQUE (symbol, date, timestamp).
 *
 * Environment: UW_API_KEY, CRON_SECRET, and the owner's Schwab login (its
 * tokens live in Redis).
 */

import { withCronCheckin } from '../_lib/cron-instrumentation.js';
import { getDb, withDbRetry } from '../_lib/db.js';
import { Sentry, metrics } from '../_lib/sentry.js';
import logger from '../_lib/logger.js';
import {
  uwFetch,
  schwabFetch,
  cronGuard,
  checkDataQuality,
  withRetry,
  type ApiResult,
} from '../_lib/api-helpers.js';
import { reportCronRun } from '../_lib/axiom.js';
import { sessionWindowIso } from '../_lib/closed-buckets.js';
import { alertOncePerSession } from '../_lib/index-candle-alerts.js';
import {
  DEMOTE_FENCE,
  FALLBACK_FENCE,
  INDEX_DB_ATTEMPT_TIMEOUT_MS,
  SCHWAB_FENCE,
  writeIndexRows,
} from '../_lib/index-candles-write.js';
import {
  INDEX_SYMBOLS,
  MINUTE_MS,
  closedSchwabBars,
  regularMinutes,
  untrustedMinutes,
  type BarSource,
  type EtfBar,
  type IndexBarRow,
  type StoredBar,
  type StoredSymbol,
} from '../_lib/index-bar-rules.js';
import {
  REWRITE_MINUTES,
  STREAK_MINUTES,
  decideLiveWrites,
  needsFallback,
  type LiveDecision,
  type LiveSymbolInput,
} from '../_lib/index-candles-live.js';
import {
  REFERENCE_MIN,
  REFERENCE_MINUTES,
  priorSessionRatio,
  quoteRatio,
  referenceRatio,
  type PriorSessionPair,
  type QuoteSnapshot,
} from '../_lib/index-fallback-ratio.js';
import {
  DeadlineError,
  waitForMinuteBoundary,
  withDeadline,
} from '../_lib/minute-boundary.js';
import {
  SettleFailure,
  fetchWindow,
  parsePriceHistory,
  pricehistoryPath,
  type SettleCandle,
} from '../_lib/schwab-minute-bars.js';

// A literal, not LIVE_WRITER: the cron-schedules test reads the job name from
// this file. Its own test checks the two are equal, since the settle finds
// its floor in the revision log by that name.
const JOB = 'fetch-spx-candles-1m';

/** Every Schwab and UW call of a run ends within this long after the wait. */
const LIVE_UPSTREAM_BUDGET_MS = 30_000;

/** The longest one upstream call may take, inside the run's budget. */
const UPSTREAM_CALL_MAX_MS = 10_000;

/** The run-level and per-symbol reason when the Schwab login lapsed. */
const LOGGED_OUT = 'schwab_logged_out';

/** The per-symbol reason for any other failed Schwab call. */
const SCHWAB_ERROR = 'schwab_error';

/** The run-level reason when no regular minute has closed yet. */
const BEFORE_OPEN = 'before_open';

type SchwabFailure = typeof LOGGED_OUT | typeof SCHWAB_ERROR;

type RunStatus = 'ok' | 'partial' | 'error';

const QUOTES_PATH = '/quotes?symbols=%24SPX%2CSPY%2C%24NDX%2CQQQ&fields=quote';

type SymbolConfig = (typeof INDEX_SYMBOLS)[number];

// ── Types ───────────────────────────────────────────────────

/** UW 1-minute candle row from /stock/<TICKER>/ohlc/1m. */
interface UWCandleRow {
  open: string;
  high: string;
  low: string;
  close: string;
  volume: number;
  total_volume: number;
  start_time: string; // ISO timestamp: "2026-04-08T23:22:00Z"
  end_time: string;
  market_time: string;
}

/** One row of the prior-session read as the driver returns it: NUMERIC as strings. */
interface PriorPairDb {
  timestamp: Date | string;
  index_close: string | number;
  etf_close: string | number;
}

/** A stored row as the driver returns it: NUMERIC and BIGINT as strings. */
interface StoredRowDb {
  symbol: StoredSymbol;
  timestamp: Date | string;
  open: string | number;
  high: string | number;
  low: string | number;
  close: string | number;
  volume: string | number;
  source: BarSource | null;
}

/** The fields of a Schwab quote this cron reads. Values are unchecked JSON. */
interface SchwabQuoteEntry {
  quote?: { lastPrice?: unknown; tradeTime?: unknown };
}

/** One /quotes answer and the instant it arrived. */
interface QuoteBook {
  data: Partial<Record<string, SchwabQuoteEntry>>;
  atMs: number;
}

type DecisionCounts = LiveDecision['counts'];

/**
 * Dropped UW candles by the field that made each unusable. A candle counts
 * once: a bad price is reported before a bad volume.
 */
interface MalformedFields {
  startTime: number;
  price: number;
  volume: number;
}

/**
 * Per-symbol result for the response body and the Axiom `meta`:
 * `decideLiveWrites`' counts plus what the run saw.
 */
interface SymbolReport extends DecisionCounts {
  symbol: StoredSymbol;
  /** True when the Schwab call failed (no answer, an error, a bad body). */
  schwabFailed: boolean;
  /** Why the Schwab call failed, when it did. */
  reason?: SchwabFailure;
  /** True when the UW call failed or answered nothing. */
  uwFailed: boolean;
  /** UW candles dropped as malformed. */
  malformed: number;
  /** `malformed`, split by the field that failed. */
  malformedFields: MalformedFields;
  /**
   * The fallback ratio the run had: the reference, a quote's, the prior
   * session's, or none.
   */
  ratio: 'reference' | 'quote' | 'prior_session' | null;
  /** Stored Schwab bars that changed outside the rewrite window. */
  revisedOutsideWindow: number;
  streakAllFallback: boolean;
  /** Rows the writes inserted or changed (from the revision log). */
  stored: number;
  /**
   * Seconds from the close of the newest Schwab bar this run stored for a
   * minute with no row before it, to its write. NULL when it stored none: a
   * rewrite of an older minute's volume or price is not a late bar.
   */
  lagS: number | null;
  failed: boolean;
  /** The rejection or throw that failed the symbol. */
  error?: string;
}

function emptyReport(symbol: StoredSymbol): SymbolReport {
  return {
    symbol,
    schwabBars: 0,
    written: 0,
    replacedFallback: 0,
    fallbackWritten: 0,
    demoted: 0,
    untrustedKept: 0,
    revised: 0,
    empty: 0,
    etfNotClosed: 0,
    schwabFailed: false,
    uwFailed: false,
    malformed: 0,
    malformedFields: { startTime: 0, price: 0, volume: 0 },
    ratio: null,
    revisedOutsideWindow: 0,
    streakAllFallback: false,
    stored: 0,
    lagS: null,
    failed: false,
  };
}

// ── The upstream budget ─────────────────────────────────────

/** One upstream call's answer, or null when it was not made or missed its deadline. */
type Upstream = <T>(
  label: string,
  start: () => Promise<T>,
) => Promise<{ value: T } | null>;

/**
 * The run's upstream budget, ending at `endMs`. Each call gets a deadline of
 * `UPSTREAM_CALL_MAX_MS` or what is left, whichever is less; with nothing left
 * the call is not made. `withDeadline` abandons a late call (it cannot cancel
 * it): schwabFetch ends on its own 30 s per-attempt timeout and uwFetch on
 * its 15 s one. A rejection other than the deadline is the caller's.
 */
function upstreamBudget(endMs: number): Upstream {
  return async (label, start) => {
    const leftMs = endMs - Date.now();
    if (leftMs <= 0) {
      logger.warn(
        { label },
        'fetch-spx-candles-1m: upstream budget spent; call not made',
      );
      return null;
    }
    try {
      const ms = Math.min(UPSTREAM_CALL_MAX_MS, leftMs);
      return { value: await withDeadline(start(), ms, label) };
    } catch (err) {
      if (!(err instanceof DeadlineError)) throw err;
      logger.warn(
        { err, label },
        'fetch-spx-candles-1m: upstream call missed its deadline',
      );
      return null;
    }
  };
}

// ── Reads ───────────────────────────────────────────────────

/**
 * Today's stored regular-session rows for both symbols, keyed by the bar's
 * start in epoch ms. `date = today` is the conflict key's own column, so the
 * decision sees exactly the rows a write would conflict with. Prices and
 * volume are read as numbers: the driver returns NUMERIC and BIGINT as
 * strings, and `decideLiveWrites` compares numbers.
 */
async function loadStoredRows(
  sql: ReturnType<typeof getDb>,
  today: string,
): Promise<Record<StoredSymbol, Map<number, StoredBar>>> {
  const rows = (await withDbRetry(
    () => sql`
      SELECT symbol, timestamp, open, high, low, close, volume, source
      FROM index_candles_1m
      WHERE symbol = ANY(${INDEX_SYMBOLS.map((s) => s.stored)}::text[])
        AND date = ${today}
        AND market_time = 'r'
    `,
    2,
    INDEX_DB_ATTEMPT_TIMEOUT_MS,
  )) as StoredRowDb[];

  const bySymbol: Record<StoredSymbol, Map<number, StoredBar>> = {
    SPX: new Map(),
    NDX: new Map(),
  };
  for (const r of rows) {
    // Neon returns TIMESTAMPTZ as a Date; new Date() accepts either form.
    const ts = new Date(r.timestamp).getTime();
    bySymbol[r.symbol].set(ts, {
      ts,
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume),
      source: r.source,
    });
  }
  return bySymbol;
}

/**
 * The prior-session ratio for one symbol (`priorSessionRatio`): the latest 30
 * stored Schwab minutes before `today` and within the last 14 days, each with
 * the ETF's close for the same bar start. NULL when fewer than 5 pairs hold
 * usable prices, or when the read fails.
 *
 * It is the fallback's last resort and runs only on that path: no reference,
 * no /quotes ratio, a minute with no stored row that needs a fallback (an
 * outage at the open). One query a symbol, each row joined to its ETF bar by
 * the unique (ticker, timestamp). `date < today` leaves today's own rows to the
 * reference; `date >= today - 14` bounds the scan and refuses a ratio more than
 * two weeks old. Production's plan (read on 2026-12-11, 2.8 ms) is a bitmap
 * scan on the unique (symbol, date, "timestamp") key that reads the symbol's
 * rows of those 14 days and sorts them: not the newest-first walk of
 * idx_index_candles_1m_symbol_ts (symbol, "timestamp" DESC) the query would
 * allow. NUMERIC arrives as a string; `Number` turns it into a price or a
 * value `priorSessionRatio` drops.
 *
 * A failed read never fails the run (the Schwab bars still land): it is
 * counted, logged and raised as one Sentry warning of one fixed text, so an
 * outage is one issue, and the symbol gets no ratio. A read that works but
 * gives under 5 usable pairs is logged, with no Sentry event.
 *
 * The read gets one retry and a 5 s attempt (about 11 s at most), not the
 * stored-rows read's 33 s: it comes at the one moment the run must still
 * write, and `withDbRetry` abandons a timed-out attempt without cancelling it.
 */
async function loadPriorSessionRatio(
  sql: ReturnType<typeof getDb>,
  cfg: SymbolConfig,
  today: string,
): Promise<number | null> {
  let rows: PriorPairDb[];
  try {
    rows = (await withDbRetry(
      () => sql`
        SELECT i.timestamp, i.close AS index_close, e.close AS etf_close
        FROM index_candles_1m i
        JOIN etf_candles_1m e
          ON e.ticker = ${cfg.etf} AND e.timestamp = i.timestamp
        WHERE i.symbol = ${cfg.stored}
          AND i.date < ${today}
          AND i.date >= ${today}::date - 14
          AND i.source = 'schwab'
          AND i.market_time = 'r'
        ORDER BY i.timestamp DESC
        LIMIT ${REFERENCE_MINUTES}
      `,
      1,
      5_000,
    )) as PriorPairDb[];
  } catch (err) {
    metrics.increment('fetch_spx_candles_1m.prior_session_read_failed');
    logger.warn(
      { err, symbol: cfg.stored },
      'fetch-spx-candles-1m: prior-session ratio read failed',
    );
    Sentry.captureMessage(
      'fetch-spx-candles-1m: prior-session ratio read failed',
      { level: 'warning', extra: { symbol: cfg.stored, detail: String(err) } },
    );
    return null;
  }
  const pairs: PriorSessionPair[] = rows.map((r) => ({
    // Neon returns TIMESTAMPTZ as a Date; new Date() accepts either form.
    ts: new Date(r.timestamp).getTime(),
    indexClose: Number(r.index_close),
    etfClose: Number(r.etf_close),
  }));
  const ratio = priorSessionRatio(pairs);
  if (ratio === null) {
    // The read worked, so this is no Sentry event, but it is not silent: it is
    // why an outage at the open still stored nothing.
    logger.warn(
      { symbol: cfg.stored, pairs: pairs.length, min: REFERENCE_MIN },
      'fetch-spx-candles-1m: too few prior-session pairs for a ratio',
    );
  }
  return ratio;
}

/**
 * One Schwab call under the run's budget: its `ApiResult`, or `failed` with a
 * detail when the call was not made, missed its deadline or threw. A throw is
 * a failed call too, since the fallback is for a failed Schwab call (spec
 * 2.4), but it is also a bug (schwabFetch answers every expected failure
 * with `ok: false`), so it is logged and captured, tagged with the cron and
 * `symbol`.
 */
async function schwabCall<T>(
  upstream: Upstream,
  label: string,
  symbol: StoredSymbol,
  start: () => Promise<ApiResult<T>>,
): Promise<{ result: ApiResult<T> } | { failed: string }> {
  try {
    const answer = await upstream(label, start);
    return answer === null
      ? { failed: 'no answer in time' }
      : { result: answer.value };
  } catch (err) {
    logger.warn(
      { err, symbol, label },
      'fetch-spx-candles-1m: Schwab call threw',
    );
    Sentry.captureException(err, { tags: { cron: JOB, symbol } });
    return { failed: String(err) };
  }
}

type SchwabBars =
  | { ok: true; candles: SettleCandle[] }
  | { ok: false; reason: SchwabFailure; detail: string };

/**
 * Schwab's 1-minute bars for the day. A failed call (`schwabCall`), an
 * `ok: false` answer, or a body `parsePriceHistory` rejects (no candles list,
 * no usable candle) gives no bars: `schwab_logged_out` for
 * SCHWAB_TOKEN_EXPIRED, else `schwab_error`.
 */
async function fetchSchwabBars(
  upstream: Upstream,
  cfg: SymbolConfig,
  today: string,
): Promise<SchwabBars> {
  const { startMs, endMs } = fetchWindow([today]);
  const call = await schwabCall(
    upstream,
    `schwab ${cfg.schwab} pricehistory`,
    cfg.stored,
    () => schwabFetch<unknown>(pricehistoryPath(cfg.schwab, startMs, endMs)),
  );
  if ('failed' in call) {
    return { ok: false, reason: SCHWAB_ERROR, detail: call.failed };
  }
  const { result } = call;
  if (!result.ok) {
    const reason =
      result.code === 'SCHWAB_TOKEN_EXPIRED' ? LOGGED_OUT : SCHWAB_ERROR;
    return { ok: false, reason, detail: result.error };
  }
  try {
    return { ok: true, candles: parsePriceHistory(result.data).candles };
  } catch (err) {
    // A SettleFailure (malformed_payload, empty_payload) is Schwab's bad
    // answer. Anything else is a bug in the parse: captured, and still a
    // failed call, so the fallback runs.
    if (!(err instanceof SettleFailure)) {
      Sentry.captureException(err, {
        tags: { cron: JOB, symbol: cfg.stored },
      });
    }
    return { ok: false, reason: SCHWAB_ERROR, detail: String(err) };
  }
}

async function fetchETFCandles1m(
  apiKey: string,
  etfTicker: SymbolConfig['etf'],
  date: string,
): Promise<UWCandleRow[]> {
  // Intraday candles come newest first, so the limit keeps the newest 500.
  const params = new URLSearchParams({ date, limit: '500' });
  return uwFetch<UWCandleRow>(apiKey, `/stock/${etfTicker}/ohlc/1m?${params}`);
}

/** A number from a JSON value that may be a number or a numeric string; NaN otherwise. */
function numeric(value: unknown): number {
  const usable =
    typeof value === 'number' ||
    (typeof value === 'string' && value.trim() !== '');
  return usable ? Number(value) : Number.NaN;
}

const isPrice = (value: number): boolean => Number.isFinite(value) && value > 0;

/** A UW candle as an ETF bar, or which of its price or volume is unusable. */
function toEtfBar(c: UWCandleRow, ts: number): EtfBar | 'price' | 'volume' {
  const open = numeric(c.open);
  const high = numeric(c.high);
  const low = numeric(c.low);
  const close = numeric(c.close);
  const volume = numeric(c.volume);
  if (![open, high, low, close].every(isPrice)) return 'price';
  if (!Number.isSafeInteger(volume) || volume < 0) return 'volume';
  return { ts, open, high, low, close, volume };
}

/** UW's closed bars, and the bound its forming bucket puts on them. */
interface ClosedEtfBars {
  bars: Map<number, EtfBar>;
  malformed: number;
  malformedFields: MalformedFields;
  /**
   * The start of the first minute whose ETF bar is not closed yet: the
   * earlier of the run's minute and UW's newest candle. NULL when there is no
   * forming bucket to wait on: no candle has a parseable start, or UW's
   * newest candle starts more than a minute before the run's minute (a stale
   * answer, not a forming bucket, so the minutes after it are not excused).
   */
  formingFromMs: number | null;
}

/**
 * UW's closed regular-session bars, keyed by start (epoch ms). Closed means
 * starting before both the run's minute and UW's newest candle, which UW
 * documents as still forming whatever our clock says. A repeated minute keeps
 * its first candle. A candle with no parseable start, or an unusable price or
 * volume, is dropped and counted.
 *
 * UW's newest candle is the forming bucket only while UW is current, that is
 * when it starts within one minute of the run's minute (the run's own minute,
 * or the one before when UW is a little behind). A newest candle further
 * back, while Schwab is down, is a stale answer: the bars after it could have
 * been stored, so `formingFromMs` is NULL and they count as missing.
 */
function closedEtfBars(
  candles: readonly UWCandleRow[],
  runMinuteMs: number,
): ClosedEtfBars {
  const parsed = candles.map((c) => ({ c, ts: Date.parse(c.start_time) }));
  const newestMs = Math.max(
    ...parsed.map(({ ts }) => ts).filter((ts) => Number.isFinite(ts)),
  );
  // -Infinity when no start parses: then nothing below is closed.
  const boundMs = Math.min(runMinuteMs, newestMs);

  const bars = new Map<number, EtfBar>();
  const malformedFields: MalformedFields = {
    startTime: 0,
    price: 0,
    volume: 0,
  };
  for (const { c, ts } of parsed) {
    if (!Number.isFinite(ts)) {
      malformedFields.startTime++;
      continue;
    }
    if (ts >= boundMs || c.market_time !== 'r' || bars.has(ts)) continue;
    const bar = toEtfBar(c, ts);
    if (typeof bar === 'string') malformedFields[bar]++;
    else bars.set(ts, bar);
  }
  // -Infinity (no parseable start) is also more than a minute behind.
  const uwIsCurrent = runMinuteMs - newestMs <= MINUTE_MS;
  const formingFromMs = uwIsCurrent ? boundMs : null;
  const { startTime, price, volume } = malformedFields;
  const malformed = startTime + price + volume;
  return { bars, malformed, malformedFields, formingFromMs };
}

type EtfBars = ({ ok: true } & ClosedEtfBars) | { ok: false; detail: string };

/**
 * The ETF's closed bars. Any failure (a UW error, no answer in time, an
 * empty payload) is a failed call: after the open UW always has the day's
 * bars, and uwFetch flags only a missing `data`, so `data: []` counts too.
 */
async function fetchEtfBars(
  upstream: Upstream,
  apiKey: string,
  etf: SymbolConfig['etf'],
  today: string,
  runMinuteMs: number,
): Promise<EtfBars> {
  let answer: { value: UWCandleRow[] } | null;
  try {
    answer = await upstream(`uw ${etf} ohlc 1m`, () =>
      withRetry(() => fetchETFCandles1m(apiKey, etf, today)),
    );
  } catch (err) {
    return { ok: false, detail: String(err) };
  }
  if (answer === null) return { ok: false, detail: 'no answer in time' };
  if (answer.value.length === 0) {
    metrics.increment('fetch_spx_candles_1m.empty_payload');
    return { ok: false, detail: `UW returned no 1m ${etf} candles` };
  }
  return { ok: true, ...closedEtfBars(answer.value, runMinuteMs) };
}

/**
 * One /quotes call for both symbols; null when the call failed (`schwabCall`,
 * which tags a throw with the cron and `symbol`, the symbol that asked first)
 * or answered `ok: false`.
 */
async function fetchQuotes(
  upstream: Upstream,
  symbol: StoredSymbol,
): Promise<QuoteBook | null> {
  const call = await schwabCall(upstream, 'schwab quotes', symbol, () =>
    schwabFetch<Record<string, SchwabQuoteEntry>>(QUOTES_PATH),
  );
  if ('failed' in call) return null;
  const { result } = call;
  if (!result.ok) {
    logger.warn(
      { status: result.status, code: result.code },
      'fetch-spx-candles-1m: Schwab quote fetch failed',
    );
    return null;
  }
  return { data: result.data, atMs: Date.now() };
}

/** A JSON number, else no value. */
const asNumber = (value: unknown): number | undefined =>
  typeof value === 'number' ? value : undefined;

/**
 * The quote fields `quoteRatio` reads for one symbol. Schwab sends `lastPrice`
 * and `tradeTime` as JSON numbers, `tradeTime` already in epoch ms (probed on
 * $SPX 2026-11-08; api/quotes.ts); any other value is no value, so a quote
 * without a usable `tradeTime` is never taken for fresh.
 */
function quoteFor(book: QuoteBook, cfg: SymbolConfig): QuoteSnapshot {
  const index = book.data[cfg.schwab]?.quote;
  return {
    indexLast: asNumber(index?.lastPrice),
    indexTradeTimeMs: asNumber(index?.tradeTime),
    etfLast: asNumber(book.data[cfg.etf]?.quote?.lastPrice),
  };
}

// ── Per-symbol pipeline ─────────────────────────────────────

interface RunContext {
  sql: ReturnType<typeof getDb>;
  apiKey: string;
  today: string;
  /** The run's clock, read once after the boundary wait. */
  nowMs: number;
  closeMs: number;
  upstream: Upstream;
  /**
   * The run's one /quotes answer, fetched on the first symbol's use and
   * shared; a failed call is shared as null, so it is made and captured once.
   */
  quotes: (symbol: StoredSymbol) => Promise<QuoteBook | null>;
}

/**
 * The fallback ratio, three in this order and no other: the reference when
 * there is one; else, only when a minute needs a fallback, the shared /quotes
 * answer's ratio; else the prior session's (an outage at the open: no stored
 * Schwab minute today, and /quotes failed or is stale). NULL when none gives
 * one. The prior-session read happens only on that last path, never on a
 * normal run, and only when a minute with no stored row still needs a
 * fallback: the prior session's ratio never demotes a stored Schwab row
 * (`keepUntrusted`), so a demotion alone is no reason to read it. The /quotes
 * ratio does demote, as it always has.
 */
async function fallbackRatio(
  ctx: RunContext,
  cfg: SymbolConfig,
  input: Omit<LiveSymbolInput, 'ratio'>,
  report: SymbolReport,
): Promise<number | null> {
  const reference = referenceRatio(input.stored, input.etf, input.untrusted);
  if (reference !== null) {
    report.ratio = 'reference';
    return reference;
  }
  if (!needsFallback(input)) return null;
  const book = await ctx.quotes(cfg.stored);
  const quote =
    book === null
      ? null
      : quoteRatio(quoteFor(book, cfg), book.atMs, ctx.closeMs);
  if (quote !== null) {
    report.ratio = 'quote';
    return quote;
  }
  if (!needsFallback({ ...input, keepUntrusted: true })) return null;
  const prior = await loadPriorSessionRatio(ctx.sql, cfg, ctx.today);
  if (prior !== null) report.ratio = 'prior_session';
  return prior;
}

/** One fenced write through the revision log; a rejection is counted and rethrown. */
function writeRows(
  sql: ReturnType<typeof getDb>,
  rows: readonly IndexBarRow[],
  fence: string,
) {
  return writeIndexRows(sql, rows, { fence, writer: JOB }).catch(
    (err: unknown) => {
      metrics.increment('fetch_spx_candles_1m.store_error');
      throw err;
    },
  );
}

/** Seconds from the newest of `rows`' bar close to `wroteAtMs`, one decimal; null for no rows. */
function lagSeconds(
  rows: readonly IndexBarRow[],
  wroteAtMs: number,
): number | null {
  if (rows.length === 0) return null;
  const newestCloseMs =
    Math.max(...rows.map((r) => Date.parse(r.timestamp))) + MINUTE_MS;
  return Math.round((wroteAtMs - newestCloseMs) / 100) / 10;
}

/**
 * Writes the decision's three row lists, in order, each under its fence.
 * Retries are idempotent: the revision log's change guard skips a row that
 * already holds the values, so a retried statement neither rewrites nor logs
 * twice. The first rejection stops the symbol's writes. Each write's rows are
 * counted as soon as it lands, and `lagS` right after the Schwab write, so a
 * later rejection leaves the report true to what was stored. `lagS` reads only
 * the Schwab rows whose minute had no stored row before this run: a rewrite of
 * a stored minute (a fresher volume, a revised price) is not a late bar.
 */
async function writeDecision(
  sql: ReturnType<typeof getDb>,
  decision: LiveDecision,
  stored: ReadonlyMap<number, StoredBar>,
  report: SymbolReport,
): Promise<void> {
  const count = (r: { inserted: number; updated: number }): void => {
    report.stored += r.inserted + r.updated;
  };
  count(await writeRows(sql, decision.schwabRows, SCHWAB_FENCE));
  const newMinutes = decision.schwabRows.filter(
    (r) => !stored.has(Date.parse(r.timestamp)),
  );
  report.lagS = lagSeconds(newMinutes, Date.now());
  count(await writeRows(sql, decision.fallbackRows, FALLBACK_FENCE));
  count(await writeRows(sql, decision.demoteRows, DEMOTE_FENCE));
}

/**
 * Whether the symbol stored nothing it could have: it wrote no row while a
 * closed minute that was missing at the start of the run is still missing.
 * Two kinds of missing minute don't count, since no run could store them yet:
 *   - the held-back minute: Schwab has its bar, and the next run stores it;
 *   - a minute at or after `etfFormingFromMs`, whose ETF bar is still UW's
 *     forming bucket, so it can get no fallback bar this run.
 * With no forming bound (the UW call failed, no UW candle had a usable start,
 * or UW's newest candle is more than a minute behind the run's minute) every
 * missing minute counts, so a total outage, or a stale UW answer while Schwab
 * is down, still fails.
 */
function storedNothing(
  input: Omit<LiveSymbolInput, 'ratio'>,
  { counts }: LiveDecision,
  etfFormingFromMs: number | null,
): boolean {
  if (counts.written + counts.fallbackWritten + counts.demoted > 0) {
    return false;
  }
  // The forming bound is never later than the run's minute.
  const runMinuteMs = Math.floor(input.nowMs / MINUTE_MS) * MINUTE_MS;
  const endMs = etfFormingFromMs ?? runMinuteMs;
  return regularMinutes(input.day).some(
    (m) => m < endMs && m !== input.heldBack && !input.stored.has(m),
  );
}

/**
 * A throw from an alert or the volume check. Monitoring only: it is reported on
 * its own and does not fail the symbol.
 */
function reportMonitoringFailure(err: unknown, symbol: StoredSymbol): void {
  logger.warn({ err, symbol }, 'fetch-spx-candles-1m: monitoring failed');
  Sentry.captureException(err, {
    tags: { cron: JOB, symbol, step: 'monitoring' },
  });
}

/** The owner alerts this run raises for one symbol (each once per session). */
async function raiseAlerts(
  today: string,
  symbol: StoredSymbol,
  decision: LiveDecision,
  report: SymbolReport,
): Promise<void> {
  if (decision.revisedOutsideWindow.length > 0) {
    await alertOncePerSession({
      cron: JOB,
      kind: 'revised_outside_window',
      symbol,
      date: today,
      message: `${JOB}: ${symbol} Schwab bars on ${today} changed after the ${REWRITE_MINUTES}-minute rewrite window`,
      extra: {
        minutes: decision.revisedOutsideWindow.map((m) =>
          new Date(m).toISOString(),
        ),
      },
    });
  }
  // Not during a lapse: schwab.ts reports it once, and every new minute is a
  // fallback bar until the owner logs in.
  if (decision.streakAllFallback && report.reason !== LOGGED_OUT) {
    await alertOncePerSession({
      cron: JOB,
      kind: 'fallback_streak',
      symbol,
      date: today,
      message: `${JOB}: the last ${STREAK_MINUTES} stored ${symbol} minutes on ${today} are ETF fallback bars, not Schwab's`,
      extra: {
        schwabFailed: report.schwabFailed,
        schwabBars: report.schwabBars,
      },
    });
  }
}

/**
 * Alert (via checkDataQuality) when the day's rows, the stored ones with this
 * run's writes over them, number more than 10 and all have zero volume. The
 * counts come from the rows the run already holds, so the check costs no
 * query.
 */
async function checkStoredQuality(
  cfg: SymbolConfig,
  today: string,
  stored: ReadonlyMap<number, StoredBar>,
  decision: LiveDecision,
): Promise<void> {
  const volumeByMinute = new Map<number, number>();
  for (const [m, bar] of stored) volumeByMinute.set(m, bar.volume);
  for (const row of [
    ...decision.schwabRows,
    ...decision.fallbackRows,
    ...decision.demoteRows,
  ]) {
    volumeByMinute.set(Date.parse(row.timestamp), row.volume);
  }
  if (volumeByMinute.size <= 10) return;
  await checkDataQuality({
    job: JOB,
    table: 'index_candles_1m',
    date: today,
    sourceFilter: `Schwab ${cfg.stored} bars, volume from ${cfg.etf}`,
    total: volumeByMinute.size,
    nonzero: [...volumeByMinute.values()].filter((v) => v > 0).length,
  });
}

/**
 * Fetch, decide and write one symbol, filling `report` as it goes so the
 * caller can still report what happened when a later step rejects. A
 * rejected write or a throw propagates: the caller fails the symbol.
 */
async function ingestSymbol(
  ctx: RunContext,
  cfg: SymbolConfig,
  stored: ReadonlyMap<number, StoredBar>,
  report: SymbolReport,
): Promise<void> {
  const { today, nowMs } = ctx;
  const symbol = cfg.stored;
  const runMinuteMs = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;

  const schwab = await fetchSchwabBars(ctx.upstream, cfg, today);
  let closed: { bars: SettleCandle[] | null; heldBack: number | null } = {
    bars: null,
    heldBack: null,
  };
  if (schwab.ok) {
    // Only the run's own day: the hold-back rule reads the whole answer.
    closed = closedSchwabBars(schwab.candles, today, nowMs);
  } else {
    report.schwabFailed = true;
    report.reason = schwab.reason;
    metrics.increment(
      `fetch_spx_candles_1m.schwab_failed_${symbol.toLowerCase()}`,
    );
    logger.warn(
      { symbol, reason: schwab.reason, detail: schwab.detail },
      'fetch-spx-candles-1m: Schwab bars unavailable',
    );
  }

  const etf = await fetchEtfBars(
    ctx.upstream,
    ctx.apiKey,
    cfg.etf,
    today,
    runMinuteMs,
  );
  let etfBars = new Map<number, EtfBar>();
  let etfFormingFromMs: number | null = null;
  if (etf.ok) {
    etfBars = etf.bars;
    etfFormingFromMs = etf.formingFromMs;
    report.malformed = etf.malformed;
    report.malformedFields = etf.malformedFields;
  } else {
    // A warning, not an exception: the Schwab bars still land (volume 0,
    // no fallback), and one message text keeps an outage to one issue.
    report.uwFailed = true;
    metrics.increment('fetch_spx_candles_1m.uw_failed');
    const extra = { symbol, etf: cfg.etf, detail: etf.detail };
    logger.warn(extra, 'fetch-spx-candles-1m: UW ETF bars unavailable');
    Sentry.captureMessage('fetch-spx-candles-1m: UW ETF bars unavailable', {
      level: 'warning',
      extra,
    });
  }

  // Trust is decided first, so the reference never rests on an untrusted minute.
  const input: Omit<LiveSymbolInput, 'ratio'> = {
    symbol,
    day: today,
    nowMs,
    schwab: closed.bars,
    heldBack: closed.heldBack,
    etf: etfBars,
    stored,
    untrusted: untrustedMinutes(closed.bars ?? [], etfBars),
  };
  const ratio = await fallbackRatio(ctx, cfg, input, report);
  // The prior session's ratio fills the minutes with no stored row; it never
  // replaces a Schwab row the run already holds.
  const decision = decideLiveWrites({
    ...input,
    ratio,
    keepUntrusted: report.ratio === 'prior_session',
  });
  Object.assign(report, decision.counts, {
    revisedOutsideWindow: decision.revisedOutsideWindow.length,
    streakAllFallback: decision.streakAllFallback,
  });

  await writeDecision(ctx.sql, decision, stored, report);
  report.failed = storedNothing(input, decision, etfFormingFromMs);

  // Monitoring only: the rows already landed, so a failure here is reported
  // on its own and does not fail the symbol.
  try {
    await raiseAlerts(today, symbol, decision, report);
    await checkStoredQuality(cfg, today, stored, decision);
  } catch (err) {
    reportMonitoringFailure(err, symbol);
  }
}

/** The run's status and reason, in the order the header gives. */
function runStatus(reports: readonly SymbolReport[]): {
  status: RunStatus;
  reason?: string;
} {
  if (reports.some((r) => r.reason === LOGGED_OUT)) {
    return { status: 'error', reason: LOGGED_OUT };
  }
  const failed = reports.filter((r) => r.failed).length;
  if (failed === reports.length) return { status: 'error' };
  const degraded = reports.some(
    (r) => r.empty > 0 || r.uwFailed || r.schwabFailed,
  );
  return { status: failed > 0 || degraded ? 'partial' : 'ok' };
}

// ── Handler ─────────────────────────────────────────────────

export default withCronCheckin(JOB, async (req, res) => {
  const guard = cronGuard(req, res);
  if (!guard) return;
  const { apiKey, today } = guard;

  // Read a few seconds after the minute closes (see the header).
  const waitMs = Math.round(await waitForMinuteBoundary());
  const startTime = Date.now();
  const upstream = upstreamBudget(startTime + LIVE_UPSTREAM_BUDGET_MS);

  try {
    const { openIso, closeIso } = sessionWindowIso(today);
    if (startTime < Date.parse(openIso) + MINUTE_MS) {
      // No regular minute has closed, and Schwab's answer is empty before
      // the open: nothing to fetch or write.
      await reportCronRun(JOB, {
        status: 'ok',
        reason: BEFORE_OPEN,
        totalStored: 0,
        waitMs,
        durationMs: Date.now() - startTime,
      });
      return res
        .status(200)
        .json({ job: JOB, status: 'ok', reason: BEFORE_OPEN, waitMs });
    }

    const sql = getDb();
    // Throws to the catch on failure: without today's rows nothing can be
    // decided, and the DB is the thing that's down.
    const stored = await loadStoredRows(sql, today);

    let quotes: Promise<QuoteBook | null> | undefined;
    const ctx: RunContext = {
      sql,
      apiKey,
      today,
      nowMs: startTime,
      closeMs: Date.parse(closeIso),
      upstream,
      quotes: (symbol) => (quotes ??= fetchQuotes(upstream, symbol)),
    };

    const reports = {} as Record<StoredSymbol, SymbolReport>;
    // Sequential (not Promise.all) so this handler normally holds one UW
    // concurrency slot at a time (Sentry issue 79: two legs in parallel put
    // it behind 15+ minute-cadence UW crons on the global cap of 3). Not
    // always: a UW call abandoned at its deadline keeps its slot, and
    // withRetry may retry it, until uwFetch's own 15 s timeout ends each
    // attempt, so NDX's call can overlap it. The per-symbol catch isolates
    // the legs: a failure on one still lets the other land.
    for (const cfg of INDEX_SYMBOLS) {
      const symbol = cfg.stored;
      const report = emptyReport(symbol);
      reports[symbol] = report;
      try {
        await ingestSymbol(ctx, cfg, stored[symbol], report);
      } catch (err) {
        report.failed = true;
        report.error = String(err);
        logger.warn({ err, symbol }, 'fetch-spx-candles-1m: symbol failed');
        Sentry.captureException(err, { tags: { cron: JOB, symbol } });
      }
      if (report.malformed > 0) {
        logger.warn(
          { symbol, malformed: report.malformed },
          'fetch-spx-candles-1m: dropped malformed candles',
        );
        metrics.increment('fetch_spx_candles_1m.malformed');
        // Outside the per-symbol try above, and the helper fails open only
        // on a Redis error: any other throw must not end the run.
        try {
          await alertOncePerSession({
            cron: JOB,
            kind: 'malformed_uw_candle',
            symbol,
            date: today,
            message: 'fetch-spx-candles-1m: malformed UW candles dropped',
            extra: {
              symbol,
              etf: cfg.etf,
              ...report.malformedFields,
              malformed: report.malformed,
            },
          });
        } catch (err) {
          reportMonitoringFailure(err, symbol);
        }
      }
    }

    const { SPX: spx, NDX: ndx } = reports;
    const { status, reason } = runStatus([spx, ndx]);
    const totalStored = spx.stored + ndx.stored;
    const failureCount = [spx, ndx].filter((r) => r.failed).length;

    logger.info(
      { spx, ndx, totalStored, status, waitMs, date: today },
      'fetch-spx-candles-1m completed',
    );

    // status, totalStored, durationMs and reason are existing Axiom columns;
    // waitMs (not one) and the spx / ndx objects land in its `meta`.
    const reasonField = reason === undefined ? {} : { reason };
    await reportCronRun(JOB, {
      status,
      spx,
      ndx,
      totalStored,
      waitMs,
      durationMs: Date.now() - startTime,
      ...reasonField,
    });

    // 'error' answers 500 so withCronCheckin sends an error check-in, which
    // is how a lapse stays visible without a Sentry exception.
    return res.status(status === 'error' ? 500 : 200).json({
      job: JOB,
      status,
      ...reasonField,
      failureCount,
      totalStored,
      waitMs,
      spx,
      ndx,
      durationMs: Date.now() - startTime,
    });
  } catch (err) {
    Sentry.setTag('cron.job', JOB);
    Sentry.captureException(err);
    logger.error({ err }, 'fetch-spx-candles-1m error');
    await reportCronRun(JOB, {
      status: 'error',
      // Not an Axiom column, so it lands in `meta`.
      error: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - startTime,
    });
    return res.status(500).json({ error: 'Internal error' });
  }
});
