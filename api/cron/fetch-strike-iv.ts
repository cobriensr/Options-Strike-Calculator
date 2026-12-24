/**
 * GET /api/cron/fetch-strike-iv
 *
 * 1-minute cron that snapshots per-strike implied volatility for the
 * tickers in STRIKE_IV_TICKERS (SPY, SPXW, NDXP, RUTW, QQQ, IWM, SMH,
 * NVDA, TSLA, META, MSFT, GOOGL, NFLX, TSM, SNDK, MSTR, MU — 17 tickers)
 * into the `strike_iv_snapshots` table.
 * Foundation for the Strike IV Anomaly Detector (Phase 2 layers
 * detection + context capture on top).
 *
 * Per ticker, per run:
 *   1. Fetch the Schwab option chain for the expiries we keep: today plus
 *      the next 3 Fridays (a Friday "today" counts as the first of them, so
 *      a Friday keeps 3 expiries and any other weekday 4). A Friday that is a
 *      NYSE holiday has no weekly: it expires the trading day before, so that
 *      day is kept in the Friday's place (`buildExpirySet`). On the Thursday
 *      before a holiday Friday that day is today, so it keeps 3, not 4.
 *      SPXW/NDXP/RUTW are not separately queryable; the cron queries `$SPX`,
 *      `$NDX` and `$RUT` respectively and filters contract symbols to the
 *      desired weekly root after the fetch. Those three are asked for one
 *      expiry at a time, one request after another: the cash indices list an
 *      expiry every trading day, so one window over all the kept expiries came
 *      back as every daily in it, and Schwab's gateway answers 502 "Body
 *      buffer overflow" when the response is too big. The limit is in bytes,
 *      not in trading days. Measured on 2026-12-14 over the 12-15 to 01-01
 *      window (12 trading days): $SPX 9.6 MB, $NDX 8.7 MB, $RUT 5.3 MB. The
 *      502s came on windows of 13 to 15 trading days, so the limit is an
 *      estimate, roughly 10 to 12 MB, not a measured figure. Every other
 *      ticker takes one window, today to the last kept expiry, because an ETF
 *      stays far under that: the same night, over a 17-trading-day window,
 *      QQQ came to 5.4 MB, SPY 5.0 MB and IWM 2.6 MB. A single-day request
 *      for a date with no listed expiry (12-25) answers HTTP 200 with no
 *      contracts, about 850 bytes.
 *   2. Filter to the ticker's OTM band around spot (`otmRangePctFor`).
 *   3. Filter to per-ticker min OI (see minOiFor).
 *   4. Recompute IV from bid/ask/mid price via Black-Scholes — Schwab's
 *      quoted IV may use a different forward/model, and recomputing keeps
 *      the cross-ticker time series consistent.
 *   5. Batch-insert one row per strike × expiry × side into
 *      strike_iv_snapshots.
 *
 * Fault tolerance: a Schwab auth or fetch failure for one ticker must NOT
 * block the others. Each ticker runs independently and its errors are
 * captured to Sentry but not rethrown to the handler. An index expiry that
 * answers with no contracts is an empty leg, never a failure of the run: a
 * Friday the holiday calendar does not cover (a year `MARKET_CLOSED_DATES` has
 * not been entered for) can legitimately have none. Today's expiry is
 * different.
 * SPX, NDX and RUT each list one every trading day (checked against
 * `strike_iv_snapshots` on 2026-12-15, for 11-10 to 12-15), so no contracts
 * for today during regular hours means the data did not come back. If every
 * expiry of an index comes back that way, the result is still
 * `empty_chain`, but logged at warn, since an index lists an expiry every
 * trading day and so Schwab sent nothing during market hours.
 * An index expiry that fails does not stop the others: the rows the other
 * expiries produced are still written, and the ticker counts as failed.
 * Two things do stop a ticker's later expiries. A logged-out answer, since
 * every later request would fail the same way. And the time budget: once more
 * than LEG_TIME_BUDGET_MS have passed since the ticker's first request began,
 * it starts no more. That bounds one ticker (to about 153 s), not the run: a
 * full Schwab hang still takes the run about 279 s, as it did before the
 * per-expiry fetch (17 tickers over 8 slots, 3 rounds of one ~93 s hung
 * request), under the 295 s deadline alarm. The expiries it did not ask for
 * are listed as failed, and the ticker is `leg_time_budget` unless a leg
 * failed first (that leg's reason wins).
 * One thing fails the whole ticker instead: a thrown error on any expiry
 * (`exception`, no rows written for it, even from expiries that answered).
 *
 * Run status: `deriveCronStatus` over the tickers that had work (empty
 * chains excluded) — every one failing is `error` (red check-in), some
 * failing is `partial`. When Schwab is logged out (SCHWAB_TOKEN_EXPIRED,
 * expected until a manual re-auth) on every ticker the run is `skipped`.
 * An `error` run with Schwab-failed tickers sends one fingerprinted Sentry
 * warning listing them (those legs only log; `exception` legs capture).
 *
 * Index-ticker alert: a run with 2 of 17 tickers failing is `partial`, and the
 * wrapper files nothing for `partial`, so SPXW or NDXP lost its strike IV for
 * weeks unseen (11-10 to 12-08, Schwab's 502 "Body buffer overflow"). So during
 * regular hours (`isPastCashOpen`: 09:30 ET to the close) each of SPXW, NDXP
 * and RUTW reports its run to `endCronPart` (cron-state.ts), a failed-runs-in-
 * a-row count per ticker and trading day, and a failed run whose count reaches
 * the job's incident threshold (`cronAlertThreshold`, 3) files one error-level
 * Sentry event. The date is in the fingerprint, so a ticker's first incident
 * each bad day opens a new issue and sends one email. A run is failed when the
 * ticker failed on any expiry, stored nothing, or stored rows while today's
 * expiry answered with no contracts; it is good when it stored rows, failed on
 * no expiry and today's expiry is there. A logged-out ticker, and any run
 * outside regular hours, report nothing. Spec:
 * docs/superpowers/specs/2026-12-15-strike-iv-index-ticker-alert.md.
 *
 * Cron cadence: `* 13-21 * * 1-5` — every minute during market hours.
 * Volume budget: the 14 single-window tickers make 1 request/min each and the
 * 3 index tickers one per kept expiry, so 23 requests/min on a Friday (3
 * each) and at most 26 on Mon–Thu (4 each, 12 instead of 3; 23 on the
 * Thursday before a holiday Friday, which keeps 3), 1,380 to 1,560 an
 * hour before retries, still well under the per-app rate limit. A chain
 * fetch that answers 429 is retried once after a 1–2 s jittered wait
 * (`fetchChain`), so a bad minute adds at most one extra request per fetch.
 *
 * Environment: CRON_SECRET (no UW API key — pure Schwab + Neon).
 */

import { getDb } from '../_lib/db.js';
import logger from '../_lib/logger.js';
import {
  mapWithConcurrency,
  schwabFetch,
  type ApiResult,
  type SchwabErrorCode,
} from '../_lib/api-helpers.js';
import {
  STRIKE_IV_TICKER_CONCURRENCY,
  STRIKE_IV_OTM_RANGE_PCT_CASH_INDEX,
  STRIKE_IV_OTM_RANGE_PCT_BROAD_ETF,
  STRIKE_IV_OTM_RANGE_PCT_SINGLE_NAME,
  STRIKE_IV_OTM_RANGE_PCT_HIGH_LIQ_NAME,
  STRIKE_IV_MIN_OI_CASH_INDEX,
  STRIKE_IV_MIN_OI_SPY_QQQ,
  STRIKE_IV_MIN_OI_IWM,
  STRIKE_IV_MIN_OI_SECTOR_ETF,
  STRIKE_IV_MIN_OI_HIGH_LIQ,
  STRIKE_IV_MIN_OI_SINGLE_NAME,
  STRIKE_IV_TICKERS,
  type StrikeIVTicker,
} from '../_lib/constants.js';
import { impliedVolatility } from '../../src/utils/black-scholes.js';
import { strikeIvTimeToExpiryYears } from '../_lib/strike-iv-time.js';
import { isHoliday, priorTradingDay } from '../../src/data/marketHours.js';
import { Sentry } from '../_lib/sentry.js';
import { isPastCashOpen } from '../_lib/cron-helpers.js';
import {
  deriveCronStatus,
  withCronInstrumentation,
  type CronResult,
} from '../_lib/cron-instrumentation.js';
import { cronAlertThreshold } from '../_lib/cron-jobs.js';
import { endCronPart } from '../_lib/cron-state.js';

// ── Inline helpers (formerly in api/_lib/strike-iv-detection.ts) ─────
//
// strike-iv-detection.ts existed solely to host the gamma-squeeze
// detection pipeline that wrote to `gamma_squeeze_events`. The IV
// anomaly detector was retired with the Whale Anomalies migration
// (docs/superpowers/specs/whale-anomalies-2026-04-29.md). The squeeze
// detector + table are dropped in the Lottery Finder replacement
// (docs/superpowers/specs/lottery-finder-2026-05-02.md). Only this
// Sentry helper + the SnapshotRow shape used internally by the cron
// outlived the squeeze code, so they're inlined here.

type SqlClient = ReturnType<typeof getDb>;

interface SnapshotRow {
  ticker: StrikeIVTicker;
  strike: number;
  side: 'call' | 'put';
  expiry: string; // YYYY-MM-DD
  spot: number;
  ivMid: number | null;
  ivBid: number | null;
  ivAsk: number | null;
  midPrice: number;
  oi: number;
  volume: number;
}

// ── Schwab types (duplicated locally — api/chain.ts is an endpoint, not a
//    reusable module, and extracting a shared helper is out of scope for
//    Phase 1). Only include the fields we actually read.
// ────────────────────────────────────────────────────────────

interface SchwabOptionContract {
  putCall: 'PUT' | 'CALL';
  /**
   * OSI-format symbol, e.g. "SPXW  260424P07030000". Used to filter
   * SPXW vs SPX, NDXP vs NDX and RUTW vs RUT contracts from the shared
   * `$SPX` / `$NDX` / `$RUT` chain responses.
   */
  symbol: string;
  bid: number;
  ask: number;
  mark: number;
  totalVolume: number;
  openInterest: number;
  strikePrice: number;
  daysToExpiration: number;
  expirationDate: string; // ISO "YYYY-MM-DDTHH:mm:ss..."
}

interface SchwabChainResponse {
  symbol: string;
  status: string;
  underlying: {
    symbol: string;
    last: number;
    close: number;
  };
  putExpDateMap: Record<string, Record<string, SchwabOptionContract[]>>;
  callExpDateMap: Record<string, Record<string, SchwabOptionContract[]>>;
}

// ── Date / expiry helpers ────────────────────────────────────

/**
 * Given an ISO date string (YYYY-MM-DD), return the next N calendar Fridays
 * (including today if today IS a Friday), holidays included. `buildExpirySet`
 * asks for 3 of them, which bounds the expiries we keep, and moves a holiday
 * one to the trading day before it.
 */
function nextFridays(fromDate: string, count: number): string[] {
  const [y, m, d] = fromDate.split('-').map(Number);
  if (y == null || m == null || d == null) return [];
  const out: string[] = [];
  const cursor = new Date(Date.UTC(y, m - 1, d));
  // Walk forward until we've collected `count` Fridays.
  for (let i = 0; i < 30 && out.length < count; i += 1) {
    if (cursor.getUTCDay() === 5) {
      out.push(cursor.toISOString().slice(0, 10));
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

/**
 * Build the sorted, deduped list of expiries we snapshot for: today (0DTE)
 * plus the weeklies of the next 3 Fridays. If today IS a Friday, today
 * doubles as the first of those Fridays, so a Friday gives exactly [today,
 * next Friday, Friday-after-that] and any other weekday gives 4 dates.
 *
 * When a Friday is a NYSE full holiday (Good Friday, or Christmas and New
 * Year's Day when they fall on one), the weekly expires the trading day
 * before it, so that day stands in for the Friday. On that Thursday itself
 * the stand-in is today, which the Set dedupes, leaving 3 dates. Half days
 * are trading days and are left alone.
 *
 * The holidays come from `MARKET_CLOSED_DATES`, which lists only the years
 * entered so far. Past them a holiday reads as a trading day and the Friday
 * is asked for as is: an index leg for it answers with no contracts, an empty
 * leg, never a failure.
 */
function buildExpirySet(today: string): string[] {
  const fridays = nextFridays(today, 3).map((friday) =>
    isHoliday(friday) ? priorTradingDay(friday) : friday,
  );
  const set = new Set<string>([today, ...fridays]);
  return [...set].sort();
}

/**
 * Parse "YYYY-MM-DD:DTE" key from Schwab's {put,call}ExpDateMap into just
 * the date portion. Schwab sometimes returns the raw date with no DTE
 * suffix on ITM-exercised maps — handle both shapes defensively.
 */
function parseExpKey(key: string): string {
  const colon = key.indexOf(':');
  return colon === -1 ? key : key.slice(0, colon);
}

// ── Schwab chain fetch ───────────────────────────────────────

/**
 * Schwab chain-endpoint symbol for each ticker.
 *
 *   - SPXW (weekly SPX) → `$SPX`: Schwab returns BOTH SPX monthlies and
 *     SPXW weeklies in the same chain, so we filter by OSI root downstream.
 *   - NDXP (weekly NDX) → `$NDX`: same pattern — NDX monthlies + NDXP
 *     weeklies come back together, filtered by root after fetch.
 *   - RUTW (weekly RUT) → `$RUT`: same pattern — RUT monthlies + RUTW
 *     weeklies come back together, filtered by root after fetch.
 *   - All other tickers (SPY/QQQ/IWM/SMH/NVDA/TSLA/META/MSFT/GOOGL/NFLX/
 *     TSM/SNDK/MSTR/MU) → bare symbol (ETF + equity option roots are
 *     root-unique).
 *
 * The `$`-prefix convention matches api/chain.ts; cash indices take it,
 * ETFs and single-name equities don't.
 */
function schwabSymbol(ticker: StrikeIVTicker): string {
  switch (ticker) {
    case 'SPXW':
      return '$SPX';
    case 'NDXP':
      return '$NDX';
    case 'RUTW':
      return '$RUT';
    case 'SPY':
    case 'QQQ':
    case 'IWM':
    case 'SMH':
    case 'NVDA':
    case 'TSLA':
    case 'META':
    case 'MSFT':
    case 'GOOGL':
    case 'NFLX':
    case 'TSM':
    case 'SNDK':
    case 'MSTR':
    case 'MU':
      return ticker;
  }
}

/**
 * Per-ticker minimum open interest. Six tiers reflect chain-wide strike
 * density and liquidity depth; see constants for rationale.
 *
 * No `default`: the declared `number` return type makes tsc reject a switch
 * that misses a ticker (TS2366, function lacks ending return statement), so
 * adding a ticker to STRIKE_IV_TICKERS without a case here is a compile
 * error — not a silent fallback. Same for `schwabSymbol` and
 * `otmRangePctFor` below.
 */
function minOiFor(ticker: StrikeIVTicker): number {
  switch (ticker) {
    case 'SPXW':
    case 'NDXP':
    case 'RUTW':
      return STRIKE_IV_MIN_OI_CASH_INDEX;
    case 'SPY':
    case 'QQQ':
      return STRIKE_IV_MIN_OI_SPY_QQQ;
    case 'IWM':
      return STRIKE_IV_MIN_OI_IWM;
    case 'SMH':
      return STRIKE_IV_MIN_OI_SECTOR_ETF;
    case 'NVDA':
    case 'TSLA':
    case 'META':
    case 'MSFT':
    case 'GOOGL':
    case 'NFLX':
    case 'TSM':
      return STRIKE_IV_MIN_OI_HIGH_LIQ;
    case 'SNDK':
    case 'MSTR':
    case 'MU':
      return STRIKE_IV_MIN_OI_SINGLE_NAME;
  }
}

/**
 * OTM range as a fraction of spot. Four-tier 2026-04-28:
 *   - Cash-index weeklies (SPXW/NDXP/RUTW; RUTW joined on 2026-04-29): ±12%
 *     — captures lottery-ticket whale prints at 8-12% OTM (e.g. NDXP
 *     27300C +2,155% on 2026-04-24 was 11.4% OTM, invisible to a ±3%
 *     gate).
 *   - Broad ETFs (SPY/QQQ/IWM): ±3% — reaction surface, flow
 *     concentrates near ATM.
 *   - High-liq single names (NVDA/TSLA/META/MSFT/GOOGL/NFLX/TSM): ±12% —
 *     NVDA/TSLA/META/MSFT were widened from ±5% on 2026-04-28 to catch
 *     deep-OTM whales (TSLA 400C @ 11.4% OTM was profitable on 2026-04-27
 *     but invisible to the prior ±5% gate); GOOGL joined that day at ±12%,
 *     NFLX and TSM on 2026-04-29. Liquidity supports it: $1-spaced strikes
 *     through ~15% OTM with tradeable OI on these names.
 *   - Sector ETF + mid-liq single names (SMH/SNDK/MSTR/MU): ±5% —
 *     thinner ladders, informed flow concentrates 4-5% OTM.
 */
function otmRangePctFor(ticker: StrikeIVTicker): number {
  switch (ticker) {
    case 'SPXW':
    case 'NDXP':
    case 'RUTW':
      return STRIKE_IV_OTM_RANGE_PCT_CASH_INDEX;
    case 'SPY':
    case 'QQQ':
    case 'IWM':
      return STRIKE_IV_OTM_RANGE_PCT_BROAD_ETF;
    case 'NVDA':
    case 'TSLA':
    case 'META':
    case 'MSFT':
    case 'GOOGL':
    case 'NFLX':
    case 'TSM':
      return STRIKE_IV_OTM_RANGE_PCT_HIGH_LIQ_NAME;
    case 'SMH':
    case 'SNDK':
    case 'MSTR':
    case 'MU':
      return STRIKE_IV_OTM_RANGE_PCT_SINGLE_NAME;
  }
}

/**
 * The cash-index weeklies, which share their parent's `$SPX` / `$NDX` /
 * `$RUT` chain. That chain lists an expiry every trading day, so these three
 * are fetched one expiry at a time (see `runTicker`).
 */
function isCashIndexWeekly(ticker: StrikeIVTicker): boolean {
  return ticker === 'SPXW' || ticker === 'NDXP' || ticker === 'RUTW';
}

/**
 * OSI-root filter. SPXW/NDXP/RUTW chains come back under the parent `$SPX` /
 * `$NDX` / `$RUT` fetch mixed with the monthly (SPX / NDX / RUT) contracts;
 * we only want the weekly root. A Schwab OSI symbol is
 * `<ROOT-padded-to-6><YYMMDD><C|P><strike-pad>`, so the first token
 * (whitespace-separated) is the root.
 *
 * For everything else the fetch is already root-unique — returns `true`.
 * ETF and single-name equity roots don't have parallel weekly-vs-monthly
 * namespaces like SPX/SPXW, NDX/NDXP and RUT/RUTW do.
 */
function matchesRoot(
  ticker: StrikeIVTicker,
  contractSymbol: string | undefined,
): boolean {
  // SPXW/NDXP/RUTW share their parent symbol's chain ($SPX/$NDX/$RUT) and
  // need OSI-root filtering to drop monthlies (which would conflict with
  // weeklies on third-Friday expiries via the unique key).
  if (!isCashIndexWeekly(ticker)) return true;
  if (!contractSymbol) return false;
  // OSI root lives before the first whitespace block; fall back to the
  // first non-digit/non-space run for exotic formatting.
  const root = contractSymbol.split(/\s+/)[0] ?? '';
  return root === ticker;
}

/** The wait before the one 429 retry is uniform over 1000-2000 ms. */
const RETRY_429_MIN_MS = 1000;
const RETRY_429_SPREAD_MS = 1000;

async function fetchChain(
  ticker: StrikeIVTicker,
  fromDate: string,
  toDate: string,
): Promise<ApiResult<SchwabChainResponse>> {
  const symbol = encodeURIComponent(schwabSymbol(ticker));
  // `strategy=SINGLE&range=ALL&strikeCount=500` pulls the full strike ladder
  // across the date window — we filter to the ticker's OTM band
  // (`otmRangePctFor`) downstream.
  const path =
    `/chains?symbol=${symbol}&contractType=ALL&includeUnderlyingQuote=true` +
    `&strategy=SINGLE&range=ALL` +
    `&fromDate=${fromDate}&toDate=${toDate}&strikeCount=500`;
  let result = await schwabFetch<SchwabChainResponse>(path);
  // The first wave of chain calls bursts early in the minute and draws Schwab
  // 429s. schwabFetch returns a 429 at once (it retries only 5xx and network
  // errors), so ask once more after a short jittered wait. One retry, 429
  // only. The wait holds this ticker's mapWithConcurrency slot, so the other
  // slots keep going, and the jitter staggers the retries instead of
  // sending them back as one burst. The retry's result, whatever it is,
  // replaces the first.
  if (!result.ok && result.status === 429) {
    const delayMs = RETRY_429_MIN_MS + Math.random() * RETRY_429_SPREAD_MS;
    logger.warn(
      { ticker, fromDate, toDate, error: result.error, delayMs },
      'fetch-strike-iv: Schwab 429 on chain fetch, retrying once',
    );
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    result = await schwabFetch<SchwabChainResponse>(path);
  }
  if (!result.ok && result.code !== 'SCHWAB_TOKEN_EXPIRED') {
    // result.error embeds the Schwab body, which schwabFetch already masked
    // and capped; pino has no redact config, so that is what keeps a token
    // out of this line. Don't redact it again (a second pass would report
    // the capped length).
    logger.warn(
      {
        ticker,
        fromDate,
        toDate,
        status: result.status,
        error: result.error,
      },
      'fetch-strike-iv: Schwab chain fetch failed',
    );
  }
  return result;
}

// ── Row extraction (per ticker) ──────────────────────────────

/**
 * Convert the nested {put,call}ExpDateMap → flat array of per-strike rows
 * filtered to the allowed expiries, the ticker's OTM band
 * (`otmRangePctFor`), and min OI for the ticker. IV is recomputed from
 * bid/ask/mid prices via Black-Scholes and may be null when the solver can't
 * invert a stale quote.
 */
function extractRows(
  chain: SchwabChainResponse,
  spot: number,
  ticker: StrikeIVTicker,
  allowedExpiries: Set<string>,
  nowMs: number,
): SnapshotRow[] {
  const otmRangePct = otmRangePctFor(ticker);
  const lowerBound = spot * (1 - otmRangePct);
  const upperBound = spot * (1 + otmRangePct);
  const minOi = minOiFor(ticker);
  const rows: SnapshotRow[] = [];

  for (const [side, map] of [
    ['call', chain.callExpDateMap ?? {}] as const,
    ['put', chain.putExpDateMap ?? {}] as const,
  ]) {
    for (const expKey of Object.keys(map)) {
      const expiry = parseExpKey(expKey);
      if (!allowedExpiries.has(expiry)) continue;

      const strikesMap = map[expKey]!;
      for (const rawStrikeKey of Object.keys(strikesMap)) {
        const contracts = strikesMap[rawStrikeKey]!;
        // OSI root filter — discards SPX monthlies returned alongside
        // SPXW weeklies (same for NDX / NDXP and RUT / RUTW). No-op for
        // every other ticker.
        const c = contracts.find((cx) => matchesRoot(ticker, cx.symbol));
        if (!c) continue;

        const strike = c.strikePrice;
        if (!Number.isFinite(strike)) continue;

        // OTM gate: strict sense of "out of the money" for the given side.
        //   calls: strike > spot
        //   puts:  strike < spot
        // Plus the ticker's band (`otmRangePctFor`).
        if (side === 'call' && strike <= spot) continue;
        if (side === 'put' && strike >= spot) continue;
        if (strike < lowerBound || strike > upperBound) continue;

        // Min OI gate. Treat NaN as 0 (illiquid).
        const oi = Number.isFinite(c.openInterest) ? c.openInterest : 0;
        if (oi < minOi) continue;

        // Prices must form a valid bid ≤ mid ≤ ask with a positive mid.
        //
        // We prefer Schwab's `mark` field when it's a valid in-window
        // value because it represents the broker's market mark — which
        // can deviate from (bid+ask)/2 when MMs lean the displayed mid
        // toward bid or ask in response to flow pressure. The
        // side-skew gate (`detectAnomalies`) reads that asymmetry as a
        // proxy for tape-side dominance: when mark sits closer to the
        // bid, ask_skew rises; closer to ask, bid_skew rises. Falling
        // back to (bid+ask)/2 keeps the cron working when mark is
        // missing or out-of-band (NaN, ≤0, outside the bid/ask cone).
        const bid = Number.isFinite(c.bid) ? c.bid : 0;
        const ask = Number.isFinite(c.ask) ? c.ask : 0;
        if (bid <= 0 || ask <= 0 || ask < bid) continue;
        const midpoint = (bid + ask) / 2;
        const mark = Number.isFinite(c.mark) ? c.mark : 0;
        const mid = mark > 0 && mark >= bid && mark <= ask ? mark : midpoint;
        if (mid <= 0) continue;

        // Time-to-expiry in YEARS, to the expiry's REAL cash close: 16:00 ET
        // on a normal day (20:00 UTC in EDT, 21:00 UTC in EST), 13:00 ET on a
        // half day. With r = 0 a price depends on sigma only through
        // sigma * sqrt(T), so counting a half day to 16:00 ET stored an IV
        // that was too low by sqrt(T_true / T_used): 0.74x at 09:25 ET on the
        // day itself and 0.07x at 12:59 ET. Null once the close has been
        // reached: the contract has expired, its price is a settlement, not a
        // market, and the cron runs until 5 minutes after the close. That skip
        // is silent on purpose: it would otherwise log one inversion warn per
        // strike on every run after a close. (For a 0DTE snapshot at 10:00 ET
        // this gives T ≈ 6h/8760h ≈ 0.00068 — the solver handles this regime
        // cleanly down to its tail guards.)
        const T = strikeIvTimeToExpiryYears(expiry, nowMs);
        if (T == null) continue;

        const ivMid = impliedVolatility(mid, spot, strike, T, side);
        const ivBid = impliedVolatility(bid, spot, strike, T, side);
        const ivAsk = impliedVolatility(ask, spot, strike, T, side);

        // Drop the row entirely if the mid-IV doesn't invert — the anomaly
        // detector keys off iv_mid, so a row without it is noise. bid/ask
        // legs can still be null (wider tolerance) and we let the schema
        // nullability handle that.
        if (ivMid == null || !Number.isFinite(ivMid) || ivMid <= 0) {
          logger.warn(
            { ticker, strike, side, expiry, bid, ask, mid, spot, T },
            'fetch-strike-iv: mid IV inversion failed — skipping strike',
          );
          continue;
        }

        rows.push({
          ticker,
          strike,
          side,
          expiry,
          spot,
          ivMid,
          ivBid: ivBid != null && Number.isFinite(ivBid) ? ivBid : null,
          ivAsk: ivAsk != null && Number.isFinite(ivAsk) ? ivAsk : null,
          midPrice: mid,
          oi,
          volume: Number.isFinite(c.totalVolume) ? c.totalVolume : 0,
        });
      }
    }
  }

  return rows;
}

// ── DB insert ────────────────────────────────────────────────

async function insertRows(
  sql: SqlClient,
  rows: SnapshotRow[],
): Promise<number> {
  if (rows.length === 0) return 0;

  // One transaction per ticker; each row inserted via a tagged template
  // call inside the transaction so Neon builds the parameterized query
  // correctly. Follows the same shape as fetch-strike-exposure.
  const results = await sql.transaction((txn) =>
    rows.map(
      (row) => txn`
        INSERT INTO strike_iv_snapshots (
          ticker, strike, side, expiry, spot,
          iv_mid, iv_bid, iv_ask,
          mid_price, oi, volume
        )
        VALUES (
          ${row.ticker}, ${row.strike}, ${row.side}, ${row.expiry}, ${row.spot},
          ${row.ivMid}, ${row.ivBid}, ${row.ivAsk},
          ${row.midPrice}, ${row.oi}, ${row.volume}
        )
        ON CONFLICT (ticker, strike, side, expiry, ts) DO NOTHING
        RETURNING id
      `,
    ),
  );

  let inserted = 0;
  for (const r of results) {
    if (r.length > 0) inserted += 1;
  }
  return inserted;
}

// ── Per-ticker runner ────────────────────────────────────────

interface TickerResult {
  ticker: StrikeIVTicker;
  /** Rows the INSERT stored for this ticker. */
  rowsInserted: number;
  /** True when the ticker stored nothing: it had no rows to insert. */
  skipped: boolean;
  /**
   * Why the ticker is not clean: `empty_chain` (no strike passed the
   * filters), `schwab_logged_out`, `schwab_error`, `bad_spot` (a chain with
   * contracts carried no usable spot), `leg_time_budget` (an index ticker
   * stopped asking for expiries because its time budget ran out, and no leg
   * had failed) or `exception`. All but the first two count as failed for the
   * run's status.
   *
   * A cash-index ticker is fetched one expiry at a time, so it can fail on
   * some expiries and still store the rest: then `reason` is the first failed
   * expiry's (a logged-out answer wins over any failure; a failed expiry wins
   * over `leg_time_budget`), `rowsInserted` counts what the other expiries
   * stored and `skipped` is false. `exception` is the one reason that
   * stores nothing for such a ticker: a throw on any expiry drops the rest.
   */
  reason?: string;
  /** schwabFetch's failure code, on `schwab_error` tickers only. */
  code?: SchwabErrorCode;
  /**
   * Cash-index tickers only: the expiries that did not produce a chain, in
   * order. A request that failed, plus every expiry not asked for once the
   * time budget ran out.
   */
  failedExpiries?: string[];
  /**
   * Cash-index tickers only, and only when there are any: the expiries whose
   * request answered with a chain that lists no contract, in order. Not failed
   * legs (they are not in `failedExpiries`); today being one fails the index
   * streak (`indexOutcome`).
   */
  noContractExpiries?: string[];
}

/** One chain request: an expiry for a cash-index ticker, else the whole window. */
interface Leg {
  fromDate: string;
  toDate: string;
  /** The expiries a row from this leg's chain may carry. */
  allowed: Set<string>;
}

type LegFailure =
  | { kind: 'failed'; reason: 'schwab_error'; code: SchwabErrorCode }
  | { kind: 'failed'; reason: 'bad_spot' };

type LegOutcome =
  | { kind: 'rows'; rows: SnapshotRow[]; spot: number }
  /** A chain with contracts whose strikes all fell to the filters. */
  | { kind: 'empty'; spot?: number }
  /** A cash-index expiry whose chain listed no contract at all. */
  | { kind: 'no_contracts' }
  | { kind: 'logged_out' }
  | LegFailure;

/**
 * How long a cash-index ticker may go on starting requests, counted from the
 * start of its first one. Checked before each request after the first, with
 * "more than" this many ms: a ticker's legs run one after another, and a
 * request that hangs costs about 93 s (schwabFetch makes 3 attempts of 30 s,
 * TIMEOUTS.SCHWAB_API, plus back-off), so 4 of them could outlast the 300 s
 * function and the 295 s deadline alarm and lose the rows of every index
 * ticker whose early legs had answered. A normal request takes 0.3-2.5 s, so
 * a leg that timed out always trips this budget, and so does a slow 5xx; a
 * timeout or reset (`SCHWAB_API_NETWORK`) needs no case of its own.
 *
 * It bounds one ticker, not the run. The last request starts at most this
 * late and may itself hang, so a ticker spends at most about 60 s + 93 s =
 * 153 s. The run is bounded by the slots: tickers share
 * STRIKE_IV_TICKER_CONCURRENCY (8), so if every request hangs, each of the 17
 * tickers spends one ~93 s request and skips the rest, which is 3 rounds, about
 * 279 s, as before the per-expiry fetch, under the 295 s alarm.
 */
const LEG_TIME_BUDGET_MS = 60_000;

/** True when either side of the chain lists at least one contract. */
function hasContracts(chain: SchwabChainResponse): boolean {
  return [chain.callExpDateMap, chain.putExpDateMap].some((map) =>
    Object.values(map ?? {}).some((strikes) =>
      Object.values(strikes).some((contracts) => contracts.length > 0),
    ),
  );
}

/** Fetch one leg's chain and turn it into rows, or say why it gave none. */
async function fetchLeg(
  ticker: StrikeIVTicker,
  leg: Leg,
  nowMs: number,
): Promise<LegOutcome> {
  const result = await fetchChain(ticker, leg.fromDate, leg.toDate);
  if (!result.ok) {
    if (result.code === 'SCHWAB_TOKEN_EXPIRED') return { kind: 'logged_out' };
    return { kind: 'failed', reason: 'schwab_error', code: result.code };
  }
  const chain = result.data;
  const perExpiry = isCashIndexWeekly(ticker);

  // A cash-index request names one expiry. Schwab answers a date with no
  // expiry with a chain that holds no contracts, whatever its `underlying`
  // block says: an empty leg, never a bad spot. `buildExpirySet` keeps a
  // holiday Friday out of the request, so this is a Friday the holiday
  // calendar does not cover. Every other ticker keeps the check below on any
  // chain.
  if (perExpiry && !hasContracts(chain)) return { kind: 'no_contracts' };

  // Every IV and OTM bound below is a function of the spot. A chain
  // without one (no `underlying` block, a zero or non-finite last) is a
  // failed leg, not an empty one: counting it as `empty_chain` would
  // report a clean run for a ticker we never snapshotted.
  const spot = chain.underlying?.last;
  if (!Number.isFinite(spot) || spot <= 0) {
    if (perExpiry) {
      logger.warn(
        { ticker, expiry: leg.fromDate, spot: spot ?? null },
        'fetch-strike-iv: chain has no usable spot — skipping expiry',
      );
    } else {
      logger.warn(
        { ticker, spot: spot ?? null },
        'fetch-strike-iv: chain has no usable spot — skipping ticker',
      );
    }
    return { kind: 'failed', reason: 'bad_spot' };
  }

  const rows = extractRows(chain, spot, ticker, leg.allowed, nowMs);
  return rows.length === 0
    ? { kind: 'empty', spot }
    : { kind: 'rows', rows, spot };
}

async function runTicker(
  ticker: StrikeIVTicker,
  sql: SqlClient,
  today: string,
  nowMs: number,
): Promise<TickerResult> {
  try {
    const expiries = buildExpirySet(today);
    const perExpiry = isCashIndexWeekly(ticker);
    // A cash-index ticker asks for each kept expiry on its own. Every other
    // ticker takes one window with inclusive bounds, today to the last kept
    // expiry (a Friday, or the Thursday standing in for a holiday Friday).
    const legs: Leg[] = perExpiry
      ? expiries.map((expiry) => ({
          fromDate: expiry,
          toDate: expiry,
          allowed: new Set([expiry]),
        }))
      : [
          {
            fromDate: expiries[0]!,
            toDate: expiries.at(-1)!,
            allowed: new Set(expiries),
          },
        ];

    // One request after another within the ticker, never in parallel: a
    // ticker holds one mapWithConcurrency slot and one Schwab request at a
    // time. A failed leg does not stop the rest, so the rows the others
    // produce are still written. Two things stop the rest: a logged-out
    // answer, since every later leg would fail the same way, and the time
    // budget (LEG_TIME_BUDGET_MS, from the start of the first leg), whose
    // unasked expiries are listed as failed. A thrown error is neither: it
    // leaves this loop for the catch below, which fails the whole ticker with
    // no rows written, whatever the earlier legs returned.
    const legRows: SnapshotRow[][] = [];
    const failedExpiries: string[] = [];
    let firstFailure: LegFailure | undefined;
    let loggedOut = false;
    let budgetSpent = false;
    const noContractExpiries: string[] = [];
    let spot: number | undefined;
    const startedAtMs = Date.now();
    for (const [index, leg] of legs.entries()) {
      const elapsedMs = Date.now() - startedAtMs;
      if (index > 0 && elapsedMs > LEG_TIME_BUDGET_MS) {
        const skippedExpiries = legs.slice(index).map((l) => l.fromDate);
        failedExpiries.push(...skippedExpiries);
        budgetSpent = true;
        logger.warn(
          { ticker, elapsedMs, skippedExpiries },
          'fetch-strike-iv: leg time budget spent — skipping the remaining expiries',
        );
        break;
      }
      const outcome = await fetchLeg(ticker, leg, nowMs);
      if (outcome.kind === 'logged_out') {
        loggedOut = true;
        break;
      }
      if (outcome.kind === 'failed') {
        firstFailure ??= outcome;
        failedExpiries.push(leg.fromDate);
        continue;
      }
      if (outcome.kind === 'no_contracts') {
        noContractExpiries.push(leg.fromDate);
        continue;
      }
      spot ??= outcome.spot;
      if (outcome.kind === 'rows') legRows.push(outcome.rows);
    }

    const rows = legRows.flat();
    const rowsInserted = await insertRows(sql, rows);

    // ── Detection retired ─────────────────────────────────────
    //
    // Earlier the cron drove gamma-squeeze detection here against
    // the just-inserted rows. The squeeze table + detector were
    // dropped with the Lottery Finder migration. Detection now
    // lives in api/cron/detect-lottery-fires.ts running against
    // a richer, event-based trigger universe — see
    // docs/superpowers/specs/lottery-finder-2026-05-02.md.
    // Detection (gamma-squeeze + IV anomaly) was retired with the
    // Lottery Finder migration — see Lottery Finder spec
    // (docs/superpowers/specs/lottery-finder-2026-05-02.md). This cron
    // is now ingestion-only; downstream signal detection happens in
    // the lottery-finder cron against the lottery_finder_fires table.
    const written = rows.length > 0;
    if (written) {
      logger.info(
        {
          ticker,
          spot,
          expiries,
          rowsInserted,
          candidateRows: rows.length,
        },
        'strike_iv_snapshots written',
      );
    }

    // What the ticker stored, whatever else it reports: a failed or logged-out
    // expiry must not hide the rows the other expiries wrote, and must not
    // let the ticker count as clean.
    const stored = {
      ticker,
      rowsInserted,
      skipped: !written,
      ...(noContractExpiries.length > 0 ? { noContractExpiries } : {}),
    };
    if (loggedOut) return { ...stored, reason: 'schwab_logged_out' };
    if (firstFailure) {
      return {
        ...stored,
        reason: firstFailure.reason,
        ...(firstFailure.reason === 'schwab_error'
          ? { code: firstFailure.code }
          : {}),
        ...(perExpiry ? { failedExpiries } : {}),
      };
    }
    // Only an index ticker has more than one leg, so this is the budget of
    // an index ticker none of whose requests failed.
    if (budgetSpent) {
      return { ...stored, reason: 'leg_time_budget', failedExpiries };
    }
    if (!written) {
      if (noContractExpiries.length === legs.length) {
        // An index lists an expiry every trading day, so no contract on any
        // of them during market hours means Schwab sent nothing. The result
        // stays `empty_chain` (nothing was stored and no request failed),
        // but it is not routine, so it is a warn.
        logger.warn(
          { ticker, expiries },
          'fetch-strike-iv: cash-index chain had no contracts on any kept expiry',
        );
      } else {
        logger.info(
          { ticker, expiries, spot },
          'fetch-strike-iv: no rows after filter',
        );
      }
      return { ...stored, reason: 'empty_chain' };
    }
    return stored;
  } catch (err) {
    // Tag the event, not the scope: tickers run in parallel, so a scope tag
    // set here would leak onto another leg's event or the run-level message.
    Sentry.captureException(err, { tags: { 'strike_iv.ticker': ticker } });
    logger.error({ err, ticker }, 'fetch-strike-iv: ticker failed');
    return {
      ticker,
      rowsInserted: 0,
      skipped: true,
      reason: 'exception',
    };
  }
}

// ── Index-ticker failure streak and alert ───────────────────

const JOB = 'fetch-strike-iv';

/**
 * How an index ticker's run goes into its streak: `'ok'`, `'failed'`, or
 * `null` for a logged-out ticker, which says nothing about the data.
 *
 * It is good only if it stored rows, no expiry failed (the `reason` is unset,
 * and `failedExpiries` is empty or absent) and today's expiry is not one that
 * answered with no contracts. Today is always among the kept expiries, so
 * "today's expiry is there" is exactly "not in `noContractExpiries` and not in
 * `failedExpiries`". A today leg whose contracts all fall to the filters is
 * in neither list (it is an empty leg, not a failed one or one with no
 * contracts), so it counts as present: near the close far strikes can lose
 * their bids. In the close minute (`nowMs >= close`) the expiring contract's
 * rows are skipped by design, so its leg is empty and counts as present: the
 * alert's correctness depends on that. Every other result is failed: any
 * failure reason, `empty_chain` of either kind (no contracts at all, or
 * contracts the filters dropped on every expiry: during regular hours no IV
 * landed in both cases), or rows stored while today's expiry answered with no
 * contracts.
 *
 * The `reason` and `failedExpiries` tests overlap today, because a failure on
 * any expiry sets both. Each stays, so a result that carries one without the
 * other can't pass as good.
 */
function indexOutcome(r: TickerResult, today: string): 'ok' | 'failed' | null {
  if (r.reason === 'schwab_logged_out') return null;
  const clean =
    r.rowsInserted > 0 &&
    r.reason == null &&
    (r.failedExpiries?.length ?? 0) === 0 &&
    r.noContractExpiries?.includes(today) !== true;
  return clean ? 'ok' : 'failed';
}

/** True when today's expiry came back with no contracts or failed to load. */
function todayMissing(r: TickerResult, today: string): boolean {
  return (
    r.noContractExpiries?.includes(today) === true ||
    r.failedExpiries?.includes(today) === true
  );
}

function indexAlertTitle(
  r: TickerResult,
  streak: number | null,
  today: string,
): string {
  if (streak == null) {
    return `${JOB}: ${r.ticker} failing (failure count unavailable)`;
  }
  if (r.rowsInserted === 0) {
    return `${JOB}: ${r.ticker} failed ${streak} runs in a row`;
  }
  const suffix = todayMissing(r, today) ? ", today's expiry missing" : '';
  return `${JOB}: ${r.ticker} partly failed ${streak} runs in a row (some expiries stored)${suffix}`;
}

/**
 * File the event for an index ticker whose failed runs in a row reached the
 * job's threshold, or whose count is unknown (`streak` null, the loud side).
 * No `component` tag: the owner's high-priority issue rule skips events
 * tagged `component: cron_health`, and this one is meant to pass it. The day
 * is in the fingerprint, so each bad day is its own issue and sends one email
 * per ticker; later incidents that day add events to it without one.
 */
function fileIndexTickerAlert(
  r: TickerResult,
  streak: number | null,
  today: string,
): void {
  // A failed run with no reason is one that stored rows while today's expiry
  // answered with no contracts, or one whose INSERT stored nothing.
  const reason =
    r.reason ??
    (r.rowsInserted > 0 ? 'today_expiry_missing' : 'no_rows_stored');
  Sentry.captureMessage(indexAlertTitle(r, streak, today), {
    level: 'error',
    fingerprint: [JOB, 'index-ticker-failed', r.ticker, today],
    tags: {
      'cron.anomaly': 'index-ticker-failed',
      'strike_iv.ticker': r.ticker,
      'strike_iv.reason': reason,
    },
    extra: {
      streak,
      code: r.code,
      failedExpiries: r.failedExpiries,
      rowsInserted: r.rowsInserted,
    },
  });
}

/**
 * During regular hours, report each cash-index ticker's run to its streak for
 * `today` and file an event for each failed run that reaches the threshold.
 *
 * The calls go out together and are awaited before this returns. Each has its
 * own catch, so one rejected call can't lose the others' answers; a rejected
 * `'failed'` call is an unknown streak and alerts. (`endCronPart` itself never
 * rejects.) An `'ok'` call also resolves `null`, which is not a streak, so
 * only a failed run may alert on it.
 */
async function trackIndexTickers(
  results: TickerResult[],
  today: string,
): Promise<void> {
  // Before the open the quotes can be zero and a spot missing, and after the
  // close today's expiry has expired: neither says anything about the data.
  if (!isPastCashOpen()) return;

  const reports = results.flatMap((r) => {
    const outcome = isCashIndexWeekly(r.ticker) ? indexOutcome(r, today) : null;
    return outcome == null ? [] : [{ r, outcome }];
  });
  const streaks = await Promise.all(
    reports.map(({ r, outcome }) =>
      endCronPart(JOB, r.ticker, today, outcome).catch((err: unknown) => {
        logger.warn(
          { err, ticker: r.ticker },
          'fetch-strike-iv: index-ticker streak write rejected',
        );
        return null;
      }),
    ),
  );

  const threshold = cronAlertThreshold(JOB);
  for (const [i, { r, outcome }] of reports.entries()) {
    if (outcome !== 'failed') continue;
    const streak = streaks[i] ?? null;
    if (streak == null || streak === threshold) {
      fileIndexTickerAlert(r, streak, today);
    }
  }
}

// ── Handler ─────────────────────────────────────────────────

export default withCronInstrumentation(
  'fetch-strike-iv',
  async (ctx): Promise<CronResult> => {
    const { today, startTimeMs } = ctx;
    const sql = getDb();

    // Run tickers in parallel — they're independent and fault-isolated.
    // Cap in-flight requests via mapWithConcurrency so the 17-ticker fan-out
    // never overruns Schwab's per-app concurrency budget.
    const results = await mapWithConcurrency(
      STRIKE_IV_TICKERS,
      STRIKE_IV_TICKER_CONCURRENCY,
      (t) => runTicker(t, sql, today, startTimeMs),
    );

    const totalInserted = results.reduce((sum, r) => sum + r.rowsInserted, 0);

    if (
      results.length > 0 &&
      results.every((r) => r.reason === 'schwab_logged_out')
    ) {
      ctx.logger.warn(
        'fetch-strike-iv: Schwab logged out — skipping until re-auth',
      );
      return {
        status: 'skipped',
        message: 'Schwab logged out — re-auth at /api/auth/init',
        // An index ticker can store rows from its early legs before a later
        // leg answers logged out, so the total is not always 0.
        metadata: { reason: 'schwab_logged_out', totalInserted },
      };
    }

    // Tickers with work: drop no-work legs (empty chain) and logged-out
    // legs (a mid-run logout; the next run skips outright).
    const attempted = results.filter(
      (r) => r.reason !== 'empty_chain' && r.reason !== 'schwab_logged_out',
    );
    const failed = attempted.filter(
      (r) =>
        r.reason === 'schwab_error' ||
        r.reason === 'exception' ||
        r.reason === 'bad_spot' ||
        r.reason === 'leg_time_budget',
    ).length;
    const status = deriveCronStatus(failed, attempted.length);

    // An `exception` leg is captured in runTicker; a `schwab_error`,
    // `bad_spot` or `leg_time_budget` leg only logs (schwabFetch captures no
    // non-2xx or network failure). What the run files depends on its status.
    // withCronInstrumentation records `cron-status-error` and files one
    // `cron_health` event for a run that returns `status: 'error'`, and files
    // nothing for `partial`. So a lone `schwab_error`, `bad_spot` or
    // `leg_time_budget` ticker among healthy ones (status `partial`) leaves
    // only its warn in the logs, except SPXW, NDXP and RUTW, whose failed
    // runs in a row are counted and alerted on below (`trackIndexTickers`). A
    // run that failed outright also gets one Sentry message per cause below
    // naming those tickers, not one per ticker per minute. A mixed run sends
    // both. A `leg_time_budget` ticker (legs that answered, only slowly) has
    // no message of its own, even in a run that failed outright.
    const schwabErrors = attempted.filter((r) => r.reason === 'schwab_error');
    if (status === 'error' && schwabErrors.length > 0) {
      const codes = [...new Set(schwabErrors.map((r) => r.code))];
      Sentry.captureMessage('fetch-strike-iv: Schwab chain fetch failed', {
        level: 'warning',
        fingerprint: ['fetch-strike-iv', 'schwab-fetch-failed'],
        tags: {
          'cron.anomaly': 'schwab-fetch-failed',
          'schwab.code': codes.length === 1 ? codes[0] : 'mixed',
        },
        extra: {
          tickers: schwabErrors.map((r) => r.ticker),
          codes,
          attempted: attempted.length,
        },
      });
    }

    // A chain whose `underlying` block is gone or carries no usable last is
    // Schwab changing the payload, the case a run-level event exists for.
    const badSpots = attempted.filter((r) => r.reason === 'bad_spot');
    if (status === 'error' && badSpots.length > 0) {
      Sentry.captureMessage('fetch-strike-iv: chain has no usable spot', {
        level: 'warning',
        fingerprint: ['fetch-strike-iv', 'bad-spot'],
        tags: { 'cron.anomaly': 'bad-spot' },
        extra: {
          tickers: badSpots.map((r) => r.ticker),
          attempted: attempted.length,
        },
      });
    }

    // After the all-logged-out return above, where every result is
    // `schwab_logged_out` and there is nothing to count.
    await trackIndexTickers(results, today);

    return {
      status,
      metadata: {
        totalInserted,
        failed,
        results,
      },
    };
  },
  { requireApiKey: false },
);
