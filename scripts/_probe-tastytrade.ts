/**
 * One-off, read-only probe of tastytrade's market data: can it supply what the
 * backend now reads from Schwab (option chain with Greeks, index and internals
 * quotes, candle history)? Spec:
 * docs/superpowers/specs/2026-12-23-tastytrade-probe-design.md.
 *
 * Read only. It refreshes an OAuth access token with the `read` scope, makes
 * GET calls, and opens one DXLink websocket. No order, account or write
 * endpoint is called, and nothing touches a database, Redis or Schwab.
 *
 * Nothing it receives leaves this machine. Under docs/tmp/ (gitignored) it
 * writes a run folder with run.log and report.json, which hold aggregates only
 * (shares, counts, dates, field names, value stats and verdicts), and raw/,
 * which holds the responses and feed samples (prices, IVs, bars). Owner
 * decision 3: the aggregates may be read by Claude, raw/ never. Every printed
 * line and every saved file passes through redactSecrets; no token or user id
 * is printed.
 *
 * Needs TASTYTRADE_CLIENT_SECRET and TASTYTRADE_REFRESH_TOKEN in .env.local,
 * and optionally TASTYTRADE_CLIENT_ID. Run from the repo root, during regular
 * trading hours for the chain numbers to mean anything:
 *   npx tsx scripts/_probe-tastytrade.ts [--seconds 120] [--candle-seconds 300]
 */
import { config } from 'dotenv';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getMarketCloseHourET, isTradingDay } from '../src/data/marketHours.js';
import {
  atRequestedStart,
  BarTimeBudget,
  buildCandleRequests,
  CANDIDATE_INDEX_SYMBOLS,
  CANDLE_FLAG,
  CandleAccumulator,
  candidateForms,
  changeBudgetWaitMs,
  COVERAGE_METRICS,
  coverageAt,
  etDateTime,
  fieldListDifferences,
  filledFieldNames,
  FirstEventTracker,
  FirstQualifying,
  fromTimeVerdict,
  INTERNALS_SYMBOLS,
  lagStats,
  maskOptionSymbols,
  medianUpdatesPerMinute,
  mergeFeedConfig,
  nameIndexFlags,
  normalizeCandleSymbol,
  parseCompactFeedData,
  parseDecimal,
  pickExpiration,
  pickSpot,
  redactSecrets,
  RestStopRules,
  startGapDays,
  subscriptionFrames,
  summarizeDiscovery,
  valueStats,
  type CandleDepth,
  type CandleRequest,
  type CoverageMetric,
  type FeedAnomaly,
  type FeedEvent,
  type FieldListDifference,
  type FieldsByType,
  type IndexKind,
  type PickedExpiration,
  type SubscriptionEntry,
  type SubscriptionFrame,
  type ValueStats,
} from './_lib/tastytrade-probe.js';

config({ path: '.env.local', quiet: true });
config({ path: '.env', quiet: true });

// ── Constants ─────────────────────────────────────────────────────────────────

const API_BASE = 'https://api.tastyworks.com';
// The docs require a User-Agent in product/version form.
const USER_AGENT = 'strike-calculator-probe/1.0';
const REST_SPACING_MS = 250;
const REST_TIMEOUT_MS = 15_000;
// The spec budgets about 150 calls; this is the hard stop if a bug loops.
const MAX_REST_CALLS = 200;
const MAX_SINGLE_RETRIES = 40;
const BY_TYPE_BATCH = 10;

const MAX_FRAME_BYTES = 8192;
const CHANGE_LIMIT = 9000;
const KEEPALIVE_MS = 30_000;
const SOCKET_OPEN_TIMEOUT_MS = 15_000;
const HANDSHAKE_TIMEOUT_MS = 20_000;
const FEED_CONFIG_TIMEOUT_MS = 10_000;
// The process deadline is both windows plus this, started just before Pass A.
// It has to hold the worst case of setting up both passes: per pass, a socket
// that opens in 15 s and answers SETUP and AUTH in 20 s each (55 s), a channel
// that takes 20 s to open and 10 s to configure (30 s), then the same again
// when the retry reopens the socket (85 s): 170 s a pass, 340 s for two. On top
// of that, two full 60 s waits for the change budget (Pass A's clear frame
// after a short window, and a large chain's subscription): 460 s, rounded up.
const DEADLINE_SLACK_S = 480;

// Channel numbers are any non-zero number; each retry gets a channel of its own.
const PASS_A_CHANNELS = { first: 3, retry: 7 };
const PASS_B_CHANNELS = { first: 5, retry: 9 };

const CHECKPOINTS_S = [5, 10, 30, 60, 120];
const DISTANCES = [null, 100, 50] as const;

// Bounds, so a busy feed cannot grow memory without limit.
const MAX_LAG_SAMPLES = 200_000;
const MAX_VALUE_SAMPLES = 100_000;
const MAX_RAW_FRAMES = 200;
const MAX_RAW_UNEXPECTED = 50;
const MAX_BARS_PER_SUBSCRIPTION = 1_000_000;
// All Candle subscriptions together: a server that dumps all its history for
// 100 of them must not exhaust the heap before a report is written.
const MAX_STORED_BAR_TIMES = 5_000_000;
const MAX_ANOMALY_EXAMPLES = 5;

// The field lists the docs show (docs), and the same with the time fields added
// by dxFeed convention (Quote bidTime/askTime, Trade and Greeks time).
const DOC_FIELDS: FieldsByType = {
  Quote: [
    'eventType',
    'eventSymbol',
    'bidPrice',
    'askPrice',
    'bidSize',
    'askSize',
  ],
  Trade: ['eventType', 'eventSymbol', 'price', 'dayVolume', 'size'],
  Greeks: [
    'eventType',
    'eventSymbol',
    'volatility',
    'delta',
    'gamma',
    'theta',
    'rho',
    'vega',
  ],
  Summary: [
    'eventType',
    'eventSymbol',
    'openInterest',
    'dayOpenPrice',
    'dayHighPrice',
    'dayLowPrice',
    'prevDayClosePrice',
  ],
};
const CHAIN_FIELDS: FieldsByType = {
  Quote: [...(DOC_FIELDS.Quote ?? []), 'bidTime', 'askTime'],
  Trade: [...(DOC_FIELDS.Trade ?? []), 'time'],
  Greeks: [...(DOC_FIELDS.Greeks ?? []), 'time'],
  Summary: DOC_FIELDS.Summary ?? [],
};
// Entirely dxFeed convention: the docs list no Candle fields.
const CANDLE_FIELDS: FieldsByType = {
  Candle: [
    'eventType',
    'eventSymbol',
    'eventFlags',
    'time',
    'open',
    'high',
    'low',
    'close',
    'volume',
  ],
};

const KNOWN_FRAME_TYPES = new Set([
  'SETUP',
  'AUTH_STATE',
  'CHANNEL_OPENED',
  'FEED_CONFIG',
  'FEED_DATA',
  'KEEPALIVE',
  'ERROR',
]);

// ── Arguments and environment ─────────────────────────────────────────────────

interface Args {
  seconds: number;
  candleSeconds: number;
}

function parseArgs(argv: readonly string[]): Args {
  const parsed: Args = { seconds: 120, candleSeconds: 300 };
  let at = 0;
  while (at < argv.length) {
    const [flag = '', inline] = (argv[at] ?? '').split('=', 2);
    at += 1;
    const key =
      flag === '--seconds'
        ? 'seconds'
        : flag === '--candle-seconds'
          ? 'candleSeconds'
          : null;
    if (key === null) {
      throw new Error(
        `unknown argument "${flag}". Usage: --seconds N --candle-seconds N`,
      );
    }
    const text = inline ?? argv[at++] ?? '';
    const value = Number.parseInt(text, 10);
    if (!Number.isInteger(value) || value < 1 || value > 3600) {
      throw new Error(`${flag} needs a whole number from 1 to 3600`);
    }
    parsed[key] = value;
  }
  return parsed;
}

const ENV_NAMES = [
  'TASTYTRADE_CLIENT_SECRET',
  'TASTYTRADE_REFRESH_TOKEN',
  'TASTYTRADE_CLIENT_ID',
] as const;

const secrets = new Set<string>();
function addSecret(value: unknown): void {
  if (typeof value === 'string' && value.length >= 8) secrets.add(value);
}
for (const name of ENV_NAMES) addSecret(process.env[name]);

const redact = (text: string): string => redactSecrets(text, [...secrets]);

/**
 * For everything Claude may read (printed lines, run.log, report.json): the
 * secrets are masked, and so is any option contract name, which owner decision
 * 3 keeps out of these. raw/ uses `redact` alone and keeps the names.
 */
const redactAggregate = (text: string): string =>
  maskOptionSymbols(redact(text));

// ── Output: every line is redacted, echoed and kept for run.log ───────────────

const RUN_STAMP = new Date().toISOString().replace(/[:.]/g, '-');
const OUT_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'docs',
  'tmp',
  'tastytrade-probe',
  RUN_STAMP,
);
const RAW_DIR = join(OUT_DIR, 'raw');

const printed: string[] = [];
function log(line = ''): void {
  const safe = redactAggregate(line);
  printed.push(safe);
  console.log(safe);
}

// For the few lines that cannot go through log(): no run folder yet, or it is
// already written. Still redacted, like every other printed line.
const printOut = (line: string): void => console.log(redactAggregate(line));
const printErr = (line: string): void => console.error(redactAggregate(line));

function slug(text: string): string {
  return text
    .replace(/[^\w-]+/g, '_')
    .replace(/^_|_$/g, '')
    .toLowerCase();
}

/** Saves a value under raw/, redacted. Anything with a price goes only here. */
function saveRaw(name: string, value: unknown): void {
  writeFileSync(
    join(RAW_DIR, `${slug(name)}.json`),
    redact(JSON.stringify(value, null, 2) ?? 'null'),
  );
}

function errorText(err: unknown): string {
  const text =
    err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return text.length > 300 ? `${text.slice(0, 300)}...` : text;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const asRecord = (value: unknown): Record<string, unknown> =>
  isRecord(value) ? value : {};

const iso = (ms: number | null): string | null =>
  ms === null ? null : new Date(ms).toISOString();

// ── The report: aggregates only ───────────────────────────────────────────────

interface RestSummary {
  label: string;
  status: number | null;
  ms: number;
  errorCode: string | null;
  note: string | null;
}

interface DiscoverySummary {
  name: string;
  form: string;
  /** Per endpoint: the HTTP status and how many objects named this symbol. */
  search: { status: number | null; matched: number };
  symbolSearch: { status: number | null; matched: number };
  equity: { status: number | null; matched: number };
  streamerSymbols: string[];
  /** What each streamer symbol is, by the item that listed it. */
  streamerKinds: Record<string, IndexKind | null>;
  /** The form's own exact matches; a `conflict` is two sources disagreeing. */
  indexKind: IndexKind | null;
}

interface CoverageRow {
  metric: CoverageMetric;
  distance: string;
  contracts: number | null;
  notSubscribed: number | null;
  shares: Array<{ checkpointS: number; covered: number; share: number | null }>;
  note: string | null;
}

interface IndexDelivery {
  logical: string;
  names: Array<{
    name: string;
    /**
     * What discovery says this name is. `not-index` means a discovery match
     * says it is not an index (the equities endpoint returns TRIN, a Nasdaq
     * stock), so its prices are a stock's; `conflict` means two readings
     * disagree.
     */
    indexKind: IndexKind | null;
    delivered: boolean;
    eventCounts: Record<string, number>;
    liveTradeStats: ValueStats | null;
    liveQuoteMidStats: ValueStats | null;
  }>;
}

interface AnomalySummary {
  counts: Record<string, number>;
  examples: Array<{ kind: string; eventType: string; detail: string }>;
  unknownTypes: Record<string, number>;
  eventsWithoutSymbol: number;
}

interface PassAReport {
  skipped: string | null;
  /** True when the results were taken from a window cut short. */
  partial: boolean;
  setupAttempts: SetupAttempt[];
  timeFieldsAvailable: boolean;
  feedConfigsReceived: number;
  fieldDifferences: FieldListDifference[];
  contractsTotal: number;
  contractsSubscribed: number;
  indexNamesSubscribed: number;
  entriesSent: number;
  framesSent: number;
  oversizedEntries: number;
  budgetWaitMs: number;
  windowSeconds: number;
  spot: { available: boolean; source: string | null; name: string | null };
  coverage: CoverageRow[];
  /** Counts every Greeks event but each contract's first (its snapshot). */
  greeksUpdatesPerMinuteNearMoney: number | null;
  /**
   * Receipt minus event time per type, over every event but each symbol's
   * first; `snapshot*` is over those first events alone (their age).
   */
  lags: Record<
    string,
    {
      samples: number;
      medianMs: number | null;
      snapshotSamples: number;
      snapshotMedianMs: number | null;
    }
  >;
  indexDelivery: IndexDelivery[];
  anomalies: AnomalySummary;
}

interface CandleResult {
  symbol: string;
  logical: string;
  /** What discovery says the name form is; `not-index` means a stock's bars. */
  indexKind: IndexKind | null;
  period: string;
  row: number;
  /** Approximate once `capped`: an upper bound. */
  bars: number;
  earliest: string | null;
  latest: string | null;
  complete: boolean;
  snapshotEnd: boolean;
  snapshotSnip: boolean;
  capped: boolean;
  atRequestedStart: boolean;
  requestedBackDays: number;
  /**
   * Days from the requested start to the first bar, one decimal, positive when
   * the first bar is later: a weekend gap is a day or two, a server cap is not.
   */
  startGapDays: number | null;
  /** Whole days between the first and last bar, when the depth is a floor. */
  atLeastDays: number | null;
  control: boolean;
  valueStats: ValueStats | null;
  /**
   * For a series with no bars: another request whose symbol normalizes to the
   * same one and which has bars. The server may echo one form for both.
   */
  sameSymbolAs: string | null;
}

interface PassBReport {
  skipped: string | null;
  /** True when the results were taken from a window cut short. */
  partial: boolean;
  setupAttempts: SetupAttempt[];
  feedConfigsReceived: number;
  fieldDifferences: FieldListDifference[];
  subscriptions: number;
  droppedForCap: number;
  allDone: boolean;
  windowSeconds: number;
  fromTimeVerdict: string;
  results: CandleResult[];
  unmatchedEventSymbols: string[];
  anomalies: AnomalySummary;
}

interface SetupAttempt {
  channel: number;
  fields: 'requested' | 'docs-only' | 'server-default';
  outcome: 'ok' | 'rejected';
  reason: string | null;
}

interface ByTypeCall {
  label: string;
  status: number | null;
  symbolsRequested: number;
  symbolsReturned: number;
}

interface Report {
  tool: string;
  runStamp: string;
  startedAt: string;
  finishedAt: string | null;
  partial: boolean;
  partialReason: string | null;
  flags: Args;
  etDate: string;
  includeToday: boolean;
  oauth: {
    status: number | null;
    accessTokenReceived: boolean;
    responseFields: string[];
  } | null;
  quoteToken: {
    status: number | null;
    received: boolean;
    level: string | null;
    expiresAt: string | null;
    urlEndsInDelayed: boolean | null;
    fields: string[];
  } | null;
  accountNotes: string[];
  restCalls: RestSummary[];
  chain: {
    attempts: Array<{
      request: string;
      status: number | null;
      items: number;
      usable: boolean;
    }>;
    requestUsed: string | null;
    expiration: {
      date: string;
      root: string;
      expirationType: string | null;
      settlementType: string | null;
      daysToExpiration: number | null;
      contracts: number;
      skippedStrikes: number;
      malformedContracts: number;
    } | null;
  } | null;
  discovery: DiscoverySummary[];
  byType: {
    calls: ByTypeCall[];
    singleRetries: number;
    indexNamesReturned: string[];
    indexNamesNotReturned: string[];
    equitiesReturned: string[];
    indexFilledFields: string[];
    optionRequested: 'near-the-money' | 'median-strike' | 'none';
    optionReturned: boolean;
    optionFilledFields: string[];
    optionEmptyFields: string[];
    optionGreekLikeFields: string[];
    restSpotAvailable: boolean;
  } | null;
  marketMetrics: Array<{
    symbol: string;
    filledFields: string[];
    emptyFields: string[];
  }> | null;
  dxlink: {
    frameCounts: Record<string, number>;
    errorFrames: Array<{ error: string; message: string }>;
    unexpectedFrameTypes: Record<string, string[]>;
    unparseableFrames: number;
  };
  passA: PassAReport | null;
  passB: PassBReport | null;
}

const args = (() => {
  try {
    return parseArgs(process.argv.slice(2));
  } catch (err) {
    printErr(errorText(err));
    process.exit(2);
  }
})();

const nowAtStart = Date.now();
const etNow = etDateTime(nowAtStart);
const closeHour = getMarketCloseHourET(etNow.date);
const includeToday =
  isTradingDay(etNow.date) &&
  closeHour !== null &&
  etNow.hour + etNow.minute / 60 < closeHour;

const report: Report = {
  tool: 'tastytrade-probe',
  runStamp: RUN_STAMP,
  startedAt: new Date(nowAtStart).toISOString(),
  finishedAt: null,
  partial: false,
  partialReason: null,
  flags: args,
  etDate: etNow.date,
  includeToday,
  oauth: null,
  quoteToken: null,
  accountNotes: [],
  restCalls: [],
  chain: null,
  discovery: [],
  byType: null,
  marketMetrics: null,
  dxlink: {
    frameCounts: {},
    errorFrames: [],
    unexpectedFrameTypes: {},
    unparseableFrames: 0,
  },
  passA: null,
  passB: null,
};

/** Raw material for raw/, written at the end or on a partial exit. */
const rawFeedSamples: Record<string, unknown[]> = { passA: [], passB: [] };
const rawUnexpectedFrames: unknown[] = [];

// ── Finishing: the one place that writes the report and exits ─────────────────

let finishing = false;
let deadlineTimer: NodeJS.Timeout | null = null;

/**
 * A pass that is streaming registers how to turn what it has collected so far
 * into its report results, and removes itself once it has done that on its
 * own. A run cut short (a socket close, the deadline, Ctrl-C) then still
 * reports the coverage, lags and candle depths of the data already in memory.
 */
const pendingResults = new Map<string, () => void>();

function finish(exitCode: number, partialReason: string | null): never {
  if (!finishing) {
    finishing = true;
    if (deadlineTimer) clearTimeout(deadlineTimer);
    report.finishedAt = new Date().toISOString();
    if (partialReason !== null) {
      report.partial = true;
      report.partialReason = partialReason;
      log(`\nPARTIAL RUN: ${partialReason}`);
    }
    for (const [name, takeResults] of pendingResults) {
      try {
        takeResults();
        log(`${name}: results taken from the data received so far (partial)`);
      } catch (err) {
        log(`${name}: could not take partial results: ${errorText(err)}`);
      }
    }
    report.dxlink.frameCounts = Object.fromEntries(frameCounts);
    try {
      printReport();
    } catch (err) {
      log(`could not print the whole report: ${errorText(err)}`);
    }
    try {
      mkdirSync(RAW_DIR, { recursive: true });
      for (const [name, frames] of Object.entries(rawFeedSamples)) {
        if (frames.length > 0) saveRaw(`feed-samples-${name}`, frames);
      }
      if (rawUnexpectedFrames.length > 0) {
        saveRaw('unexpected-frames', rawUnexpectedFrames);
      }
      writeFileSync(
        join(OUT_DIR, 'report.json'),
        redactAggregate(JSON.stringify(report, null, 2)),
      );
      writeFileSync(
        join(OUT_DIR, 'run.log'),
        redactAggregate(`${printed.join('\n')}\n`),
      );
      printOut(`\nrun folder: ${OUT_DIR}`);
    } catch (err) {
      printErr(`could not write the report: ${errorText(err)}`);
    }
  }
  process.exit(exitCode);
}

process.on('uncaughtException', (err) =>
  finish(1, `uncaught error: ${errorText(err)}`),
);
process.on('unhandledRejection', (err) =>
  finish(1, `unhandled rejection: ${errorText(err)}`),
);
process.on('SIGINT', () => finish(1, 'interrupted'));

// ── REST ──────────────────────────────────────────────────────────────────────

interface RestResult {
  ok: boolean;
  status: number | null;
  body: unknown;
  errorCode: string | null;
  errorMessage: string | null;
  note: string | null;
  /** True when no request was made: a stop rule or the call budget said no. */
  skipped: boolean;
}

let accessToken = '';
let restCallCount = 0;
let lastRestAt = 0;
const restRules = new RestStopRules();
let restStopAnnounced = false;

const SECRET_KEYS = new Set([
  'access_token',
  'refresh_token',
  'id_token',
  'token',
  'session-token',
  'remember-token',
]);

/** Registers any token a response carries, before it can be printed or saved. */
function harvestSecrets(node: unknown, depth = 0): void {
  if (!isRecord(node) || depth > 3) return;
  for (const [key, value] of Object.entries(node)) {
    if (SECRET_KEYS.has(key)) addSecret(value);
    else harvestSecrets(value, depth + 1);
  }
}

const isTimeout = (err: unknown): boolean =>
  err instanceof Error && err.name === 'TimeoutError';

function describeFetchError(err: unknown): string {
  if (isTimeout(err)) return `timed out after ${REST_TIMEOUT_MS / 1000} s`;
  return `network error (${errorText(err)})`;
}

/** An error code a server sent, if it looks like a code: short, no spaces. */
function codeText(value: unknown): string | null {
  return typeof value === 'string' && /^[\w.:-]{1,80}$/.test(value)
    ? value
    : null;
}

async function rest(
  label: string,
  method: 'GET' | 'POST',
  path: string,
  options: { body?: string; auth: boolean },
): Promise<RestResult> {
  const stop =
    restCallCount >= MAX_REST_CALLS
      ? 'REST call budget used up'
      : restRules.skipReason(options.auth);
  if (stop !== null) {
    report.restCalls.push({
      label,
      status: null,
      ms: 0,
      errorCode: null,
      note: stop,
    });
    if (!restStopAnnounced) {
      restStopAnnounced = true;
      log(
        `   REST: ${stop}; each later call is skipped and noted in report.json`,
      );
    }
    return {
      ok: false,
      status: null,
      body: null,
      errorCode: null,
      errorMessage: null,
      note: stop,
      skipped: true,
    };
  }
  restCallCount += 1;
  const seq = restCallCount;
  const wait = lastRestAt + REST_SPACING_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastRestAt = Date.now();

  const started = Date.now();
  let result: RestResult;
  let rawText: string | null = null;
  let timedOut = false;
  try {
    const headers: Record<string, string> = {
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
    };
    if (options.body !== undefined)
      headers['Content-Type'] = 'application/json';
    if (options.auth) headers.Authorization = `Bearer ${accessToken}`;
    const response = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: options.body,
      signal: AbortSignal.timeout(REST_TIMEOUT_MS),
    });
    const text = await response.text();
    let body: unknown = null;
    let note: string | null = null;
    if (text !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        note = 'body is not JSON';
        rawText = text;
      }
    }
    harvestSecrets(body);
    // tastytrade's errors are {error: {code, message}}; the OAuth endpoint's
    // are RFC 6749's {error: "invalid_grant", error_description}.
    const errorField = asRecord(body).error;
    const error = asRecord(errorField);
    result = {
      ok: response.ok && note === null,
      status: response.status,
      body,
      errorCode: codeText(
        typeof errorField === 'string' ? errorField : error.code,
      ),
      errorMessage:
        typeof error.message === 'string' ? error.message.slice(0, 200) : null,
      note,
      skipped: false,
    };
  } catch (err) {
    timedOut = isTimeout(err);
    result = {
      ok: false,
      status: null,
      body: null,
      errorCode: null,
      errorMessage: null,
      note: describeFetchError(err),
      skipped: false,
    };
  }
  restRules.record({ auth: options.auth, status: result.status, timedOut });

  report.restCalls.push({
    label,
    status: result.status,
    ms: Date.now() - started,
    errorCode: result.errorCode,
    note: result.note,
  });
  saveRaw(`rest-${String(seq).padStart(3, '0')}-${label}`, {
    label,
    method,
    path,
    status: result.status,
    note: result.note,
    body: result.body,
    text: rawText,
  });
  return result;
}

const ACCOUNT_CODES =
  /customer_not_found|not_permitted|forbidden|not_funded|unfunded/i;

/** Names an account cause next to a result that may come from the account. */
function noteAccountCause(label: string, result: RestResult): void {
  if (result.ok) return;
  if (result.status === 403 || ACCOUNT_CODES.test(result.errorCode ?? '')) {
    const code = result.errorCode ? `, ${result.errorCode}` : '';
    const note = `${label}: HTTP ${String(result.status)}${code}. This may be the account (not funded, or not fully onboarded) rather than the API.`;
    if (!report.accountNotes.includes(note)) {
      report.accountNotes.push(note);
      log(`   NOTE ${note}`);
    }
  }
}

function restLine(label: string, result: RestResult): void {
  if (result.skipped) return;
  const status =
    result.status === null ? 'no HTTP status' : `HTTP ${result.status}`;
  const detail = [result.errorCode, result.note].filter(Boolean).join(', ');
  const suffix = detail ? ` (${detail})` : '';
  log(`   ${label}: ${status}${suffix}`);
}

function itemsOf(body: unknown): Record<string, unknown>[] {
  const items = asRecord(asRecord(body).data).items;
  return Array.isArray(items) ? items.filter(isRecord) : [];
}

const enc = encodeURIComponent;

// ── DXLink ────────────────────────────────────────────────────────────────────

type Frame = Record<string, unknown>;

interface Waiter {
  test: (frame: Frame) => boolean;
  resolve: (frame: Frame) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const frameCounts = new Map<string, number>();
let onFeedData: ((frame: Frame, receivedMs: number) => void) | null = null;
const channelFields = new Map<
  number,
  { requested: FieldsByType; configured: FieldsByType; configs: number }
>();

function fieldsFor(channel: number): FieldsByType {
  const state = channelFields.get(channel);
  return state ? { ...state.requested, ...state.configured } : {};
}

function recordFrame(frame: Frame, receivedMs: number): void {
  const type = typeof frame.type === 'string' ? frame.type : '(no type)';
  frameCounts.set(type, (frameCounts.get(type) ?? 0) + 1);
  harvestSecrets(frame);
  addSecret(frame.userId);

  if (type === 'FEED_CONFIG') {
    const channel = typeof frame.channel === 'number' ? frame.channel : 0;
    const state = channelFields.get(channel);
    if (state) {
      state.configured = mergeFeedConfig(state.configured, frame);
      state.configs += 1;
    }
  } else if (type === 'FEED_DATA') {
    onFeedData?.(frame, receivedMs);
  } else if (type === 'ERROR') {
    if (report.dxlink.errorFrames.length < 20) {
      report.dxlink.errorFrames.push({
        error: String(frame.error ?? '').slice(0, 120),
        message: String(frame.message ?? '').slice(0, 200),
      });
    }
  } else if (!KNOWN_FRAME_TYPES.has(type)) {
    // Not a type the docs define: keep the shape, and the whole frame in raw/.
    report.dxlink.unexpectedFrameTypes[type] = Object.keys(frame);
    if (rawUnexpectedFrames.length < MAX_RAW_UNEXPECTED) {
      rawUnexpectedFrames.push(frame);
    }
  }
}

class DxSession {
  private readonly waiters = new Set<Waiter>();
  private keepalive: NodeJS.Timeout | null = null;
  /** True while a channel is streaming: a close then ends the run. */
  streaming = false;
  closed = false;
  closeReason: string | null = null;
  /**
   * The last AUTH_STATE the server sent, kept so a state that arrives before
   * anyone is waiting for it is not lost.
   */
  authState: string | null = null;
  private expectedClose = false;

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (event) => this.handleMessage(event.data));
    ws.addEventListener('close', (event) =>
      this.handleClose(`code ${event.code}`),
    );
    // An error event is always followed by a close event.
    ws.addEventListener('error', () => undefined);
    this.keepalive = setInterval(() => {
      if (!this.closed) this.send({ type: 'KEEPALIVE', channel: 0 });
    }, KEEPALIVE_MS);
  }

  static open(url: string): Promise<DxSession> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        ws.close();
        reject(new Error('the socket did not open in time'));
      }, SOCKET_OPEN_TIMEOUT_MS);
      ws.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          // Opened after all, past the timeout: nobody is waiting for it, so
          // it must not start a keepalive that nothing would stop.
          if (timedOut) ws.close();
          else resolve(new DxSession(ws));
        },
        { once: true },
      );
      ws.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          reject(new Error('the socket failed to open'));
        },
        { once: true },
      );
    });
  }

  send(frame: Frame | SubscriptionFrame): void {
    this.ws.send(JSON.stringify(frame));
  }

  /**
   * Sends a frame and resolves with the first reply the test accepts. The wait
   * is registered before the frame goes out, so no reply can arrive unseen.
   */
  request(
    frame: Frame,
    test: (frame: Frame) => boolean,
    timeoutMs: number,
    what: string,
  ): Promise<Frame> {
    const reply = this.waitFor(test, timeoutMs, what);
    // If send() throws, nobody awaits `reply`: keep its later timeout or close
    // rejection from becoming an unhandled rejection that ends the run.
    reply.catch(() => undefined);
    this.send(frame);
    return reply;
  }

  /** Resolves with the first frame the test accepts; rejects on timeout or close. */
  waitFor(
    test: (frame: Frame) => boolean,
    timeoutMs: number,
    what: string,
  ): Promise<Frame> {
    if (this.closed) {
      return Promise.reject(new Error(`socket closed (${this.closeReason})`));
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        test,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          reject(new Error(`timed out waiting for ${what}`));
        }, timeoutMs),
      };
      this.waiters.add(waiter);
    });
  }

  close(): void {
    this.expectedClose = true;
    if (this.keepalive) clearInterval(this.keepalive);
    if (!this.closed) this.ws.close(1000);
  }

  private handleMessage(data: unknown): void {
    const receivedMs = Date.now();
    let frame: Frame;
    try {
      const parsed: unknown = JSON.parse(String(data));
      if (!isRecord(parsed)) throw new Error('not an object');
      frame = parsed;
    } catch {
      report.dxlink.unparseableFrames += 1;
      return;
    }
    recordFrame(frame, receivedMs);
    if (frame.type === 'AUTH_STATE' && typeof frame.state === 'string') {
      this.authState = frame.state;
    }
    for (const waiter of [...this.waiters]) {
      if (waiter.test(frame)) {
        clearTimeout(waiter.timer);
        this.waiters.delete(waiter);
        waiter.resolve(frame);
      }
    }
  }

  private handleClose(reason: string): void {
    this.closed = true;
    this.closeReason = reason;
    if (this.keepalive) clearInterval(this.keepalive);
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`socket closed (${reason})`));
    }
    this.waiters.clear();
    if (this.streaming && !this.expectedClose) {
      finish(1, `the socket closed unexpectedly (${reason})`);
    }
  }
}

let session: DxSession | null = null;
let changeLog: Array<{ atMs: number; count: number }> = [];
let budgetWaitMs = 0;

/** Opens a socket and runs SETUP and AUTH. The quote token is never printed. */
async function openSession(
  url: string,
  quoteToken: string,
): Promise<DxSession> {
  const next = await DxSession.open(url);
  try {
    const setup: Frame = {
      type: 'SETUP',
      channel: 0,
      version: '0.1-DXF-JS/0.3.0',
      keepaliveTimeout: 60,
      acceptKeepaliveTimeout: 60,
    };
    if (next.authState === 'UNAUTHORIZED') {
      // UNAUTHORIZED already arrived, before any wait could be registered for
      // it: there is nothing left to wait for, so send SETUP and go on to AUTH.
      next.send(setup);
    } else {
      await next.request(
        setup,
        (f) => f.type === 'AUTH_STATE' && f.state === 'UNAUTHORIZED',
        HANDSHAKE_TIMEOUT_MS,
        'AUTH_STATE UNAUTHORIZED',
      );
    }
    await next.request(
      { type: 'AUTH', channel: 0, token: quoteToken },
      (f) => f.type === 'AUTH_STATE' && f.state === 'AUTHORIZED',
      HANDSHAKE_TIMEOUT_MS,
      'AUTH_STATE AUTHORIZED',
    );
  } catch (err) {
    // A socket that never finished its handshake is not used again: close it,
    // or it stays open with its keepalive running.
    next.close();
    throw err;
  }
  changeLog = [];
  return next;
}

type SetupOutcome =
  { ok: true } | { ok: false; reason: string; socketClosed: boolean };

/** CHANNEL_REQUEST, FEED_SETUP and the wait for FEED_CONFIG (or a rejection). */
async function setupChannel(
  live: DxSession,
  channel: number,
  requested: FieldsByType | null,
): Promise<SetupOutcome> {
  live.streaming = false;
  channelFields.set(channel, {
    requested: requested ?? {},
    configured: {},
    configs: 0,
  });
  try {
    await live.request(
      {
        type: 'CHANNEL_REQUEST',
        channel,
        service: 'FEED',
        parameters: { contract: 'AUTO' },
      },
      (f) => f.type === 'CHANNEL_OPENED' && f.channel === channel,
      HANDSHAKE_TIMEOUT_MS,
      'CHANNEL_OPENED',
    );
    // An ERROR for another channel (or one the socket raised earlier) is not
    // this channel's rejection; one with no channel number could be anyone's.
    const reply = await live.request(
      {
        type: 'FEED_SETUP',
        channel,
        acceptAggregationPeriod: 0.1,
        acceptDataFormat: 'COMPACT',
        ...(requested ? { acceptEventFields: requested } : {}),
      },
      (f) =>
        (f.type === 'FEED_CONFIG' && f.channel === channel) ||
        (f.type === 'ERROR' &&
          (f.channel === channel || typeof f.channel !== 'number')),
      FEED_CONFIG_TIMEOUT_MS,
      'FEED_CONFIG',
    );
    if (reply.type === 'ERROR') {
      return {
        ok: false,
        reason:
          `ERROR frame: ${String(reply.error ?? '')} ${String(reply.message ?? '')}`.trim(),
        socketClosed: false,
      };
    }
    live.streaming = true;
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: errorText(err),
      socketClosed: live.closed,
    };
  }
}

interface FeedHandle {
  live: DxSession;
  channel: number;
  /** False when only the docs' lists were accepted, so no event time exists. */
  timeFieldsAvailable: boolean;
}

/**
 * Sets up a feed channel. A rejection (an ERROR frame, a socket close, or no
 * FEED_CONFIG in 10 s) is retried once, on a new channel, with `fallback`: the
 * docs' lists for Pass A, no field list at all (the server's default) for the
 * candles. If the socket closed, the retry opens a new socket and repeats the
 * handshake. Null when both attempts fail. Every attempt, including one that
 * could not even open a socket, is recorded in `attempts` under its own
 * channel; this never throws for a failed attempt.
 */
async function establishFeed(
  urlAndToken: { url: string; token: string },
  channels: { first: number; retry: number },
  requested: FieldsByType,
  fallback: FieldsByType | null,
  attempts: SetupAttempt[],
): Promise<FeedHandle | null> {
  const retryFields = fallback ? 'docs-only' : 'server-default';
  let live: DxSession;
  try {
    live =
      session && !session.closed
        ? session
        : await openSession(urlAndToken.url, urlAndToken.token);
  } catch (err) {
    attempts.push({
      channel: channels.first,
      fields: 'requested',
      outcome: 'rejected',
      reason: `could not open a socket: ${errorText(err)}`,
    });
    return null;
  }
  session = live;

  const first = await setupChannel(live, channels.first, requested);
  attempts.push({
    channel: channels.first,
    fields: 'requested',
    outcome: first.ok ? 'ok' : 'rejected',
    reason: first.ok ? null : first.reason,
  });
  if (first.ok)
    return { live, channel: channels.first, timeFieldsAvailable: true };

  log(
    `   feed setup rejected (${first.reason}); retrying once on a new channel`,
  );
  if (first.socketClosed) {
    try {
      live = await openSession(urlAndToken.url, urlAndToken.token);
    } catch (err) {
      attempts.push({
        channel: channels.retry,
        fields: retryFields,
        outcome: 'rejected',
        reason: `could not reopen the socket: ${errorText(err)}`,
      });
      return null;
    }
    session = live;
  }
  const second = await setupChannel(live, channels.retry, fallback);
  attempts.push({
    channel: channels.retry,
    fields: retryFields,
    outcome: second.ok ? 'ok' : 'rejected',
    reason: second.ok ? null : second.reason,
  });
  return second.ok
    ? { live, channel: channels.retry, timeFieldsAvailable: false }
    : null;
}

/** Sends frames, waiting before each as long as the change budget says. */
async function sendFrames(
  live: DxSession,
  frames: readonly SubscriptionFrame[],
  changeCount: (frame: SubscriptionFrame) => number,
  afterSend?: (frame: SubscriptionFrame, atMs: number) => void,
): Promise<number> {
  let lastSentAt = Date.now();
  for (const frame of frames) {
    const count = changeCount(frame);
    const wait = changeBudgetWaitMs(changeLog, Date.now(), count, CHANGE_LIMIT);
    if (wait > 0) {
      budgetWaitMs += wait;
      await sleep(wait);
    }
    lastSentAt = Date.now();
    live.send(frame);
    changeLog.push({ atMs: lastSentAt, count });
    changeLog = changeLog.filter((e) => lastSentAt - e.atMs < 60_000);
    afterSend?.(frame, lastSentAt);
  }
  return lastSentAt;
}

/**
 * A pass that has taken its results ends its channel. The session stops being
 * "streaming" first, so a close during the clear frame (which can wait up to a
 * minute for the change budget) or between the passes no longer ends the run
 * as partial: the next pass finds the closed session and reopens it. A closed
 * socket gets no clear frame, and a failed one is logged, not thrown, because
 * the pass is already done.
 */
async function endChannel(
  live: DxSession,
  channel: number,
  entryCount: number,
): Promise<void> {
  live.streaming = false;
  if (live.closed) return;
  const clear = subscriptionFrames(channel, [], MAX_FRAME_BYTES, true);
  try {
    await sendFrames(live, clear.frames, () => entryCount);
  } catch (err) {
    log(`   could not clear the channel: ${errorText(err)}`);
  }
}

function newAnomalyTracker(): {
  summary: AnomalySummary;
  add: (anomalies: readonly FeedAnomaly[]) => void;
} {
  const summary: AnomalySummary = {
    counts: {},
    examples: [],
    unknownTypes: {},
    eventsWithoutSymbol: 0,
  };
  return {
    summary,
    add(anomalies) {
      for (const a of anomalies) {
        summary.counts[a.kind] = (summary.counts[a.kind] ?? 0) + 1;
        if (
          summary.examples.filter((e) => e.kind === a.kind).length <
          MAX_ANOMALY_EXAMPLES
        ) {
          summary.examples.push({
            kind: a.kind,
            eventType: a.eventType,
            detail: a.detail,
          });
        }
      }
    },
  };
}

// ── The run ───────────────────────────────────────────────────────────────────

interface Plan {
  quoteToken: { url: string; token: string } | null;
  expiration: PickedExpiration | null;
  /** Names tried per logical index symbol: bare, `$`, and discovered streamers. */
  namesTried: Record<string, string[]>;
  restSpot: { last: number | null; mark: number | null } | null;
}

async function main(): Promise<void> {
  const missing = ENV_NAMES.slice(0, 2).filter((name) => !process.env[name]);
  if (missing.length > 0) {
    printErr(`missing in .env.local: ${missing.join(', ')}`);
    process.exit(1);
  }
  mkdirSync(RAW_DIR, { recursive: true });

  log(`tastytrade probe, ${report.startedAt}`);
  log(`run folder: ${OUT_DIR}`);
  log(
    `ET date ${report.etDate}, includeToday=${includeToday}, chain window ${args.seconds} s, candle window ${args.candleSeconds} s`,
  );
  if (!includeToday) {
    log(
      '   the market is closed (or has closed): the chain pass will stream the next expiration, and the rates and lags are not representative',
    );
  }

  const plan: Plan = {
    quoteToken: null,
    expiration: null,
    namesTried: {},
    restSpot: null,
  };

  if (!(await refreshAccessToken()))
    return finish(1, 'the OAuth refresh failed');
  await fetchQuoteToken(plan);
  await lookUpChain(plan);
  await discoverSymbols(plan);
  await readByType(plan);
  await readMarketMetrics();

  log(`\nREST calls made: ${restCallCount}`);

  if (plan.quoteToken === null) {
    log('\nno quote token: Pass A and Pass B are skipped');
    return finish(0, null);
  }

  // The deadline starts just before Pass A opens its socket (the REST calls
  // before it are not counted): both windows plus DEADLINE_SLACK_S, which holds
  // the worst case of both passes' setup and the change budget's waits.
  deadlineTimer = setTimeout(
    () => finish(1, 'the process deadline passed'),
    (args.seconds + args.candleSeconds + DEADLINE_SLACK_S) * 1000,
  );

  const delivered = await runPassA(plan);
  await runPassB(plan, delivered);

  session?.close();
  return finish(0, null);
}

// ── Step 2: OAuth ─────────────────────────────────────────────────────────────

async function refreshAccessToken(): Promise<boolean> {
  log('\n=== OAuth refresh (scope: read) ===');
  const body: Record<string, string> = {
    grant_type: 'refresh_token',
    refresh_token: process.env.TASTYTRADE_REFRESH_TOKEN ?? '',
    client_secret: process.env.TASTYTRADE_CLIENT_SECRET ?? '',
    scope: 'read',
  };
  if (process.env.TASTYTRADE_CLIENT_ID) {
    body.client_id = process.env.TASTYTRADE_CLIENT_ID;
  }
  // A failed refresh is never retried: repeated failures block the IP.
  const result = await rest('oauth-refresh', 'POST', '/oauth/token', {
    body: JSON.stringify(body),
    auth: false,
  });
  const token = asRecord(result.body).access_token;
  report.oauth = {
    status: result.status,
    accessTokenReceived: result.ok && typeof token === 'string',
    responseFields: Object.keys(asRecord(result.body)).sort(),
  };
  restLine('refresh', result);
  if (!report.oauth.accessTokenReceived || typeof token !== 'string') {
    log('   no access token: stopping (a 401 is never retried)');
    noteAccountCause('oauth refresh', result);
    return false;
  }
  accessToken = token;
  addSecret(token);
  log(
    `   access token received; response fields: ${report.oauth.responseFields.join(', ')}`,
  );
  return true;
}

// ── Step 3: REST ──────────────────────────────────────────────────────────────

async function fetchQuoteToken(plan: Plan): Promise<void> {
  log('\n=== Quote token ===');
  const result = await rest('api-quote-tokens', 'GET', '/api-quote-tokens', {
    auth: true,
  });
  restLine('api-quote-tokens', result);
  const data = asRecord(asRecord(result.body).data);
  const token = data.token;
  const url = data['dxlink-url'];
  const level = typeof data.level === 'string' ? data.level : null;
  const delayed =
    typeof url === 'string'
      ? (url.split(/[?#]/)[0] ?? '').endsWith('/delayed')
      : null;
  report.quoteToken = {
    status: result.status,
    received: typeof token === 'string' && typeof url === 'string',
    level,
    expiresAt:
      typeof data['expires-at'] === 'string' ? data['expires-at'] : null,
    urlEndsInDelayed: delayed,
    fields: Object.keys(data).sort(),
  };
  addSecret(token);
  noteAccountCause('api-quote-tokens', result);
  if (typeof token === 'string' && typeof url === 'string') {
    const protocol = URL.canParse(url) ? new URL(url).protocol : '';
    if (protocol === 'wss:' || protocol === 'ws:') {
      plan.quoteToken = { url, token };
    }
  }
  log(
    `   level: ${level ?? 'absent'}, expires-at: ${report.quoteToken.expiresAt ?? 'absent'}, dxlink-url ends in /delayed: ${delayed === null ? 'unknown' : delayed ? 'yes' : 'no'}`,
  );
  log(`   response fields: ${report.quoteToken.fields.join(', ')}`);
  if (level === 'demo' || delayed === true) {
    const note = `quote token level is "${level ?? 'absent'}" and delayed=${String(delayed)}: this may be the account (not funded), not the API.`;
    report.accountNotes.push(note);
    log(`   NOTE ${note}`);
  }
  if (plan.quoteToken === null) log('   no usable quote token or dxlink-url');
}

async function lookUpChain(plan: Plan): Promise<void> {
  log('\n=== Option chain lookup ===');
  report.chain = { attempts: [], requestUsed: null, expiration: null };
  for (const root of ['SPX', 'SPXW']) {
    const result = await rest(
      `chain-${root}`,
      'GET',
      `/option-chains/${root}/nested`,
      {
        auth: true,
      },
    );
    const items = asRecord(asRecord(result.body).data).items;
    const picked = result.ok
      ? pickExpiration(items, report.etDate, includeToday)
      : null;
    report.chain.attempts.push({
      request: `/option-chains/${root}/nested`,
      status: result.status,
      items: Array.isArray(items) ? items.length : 0,
      usable: picked !== null,
    });
    restLine(`/option-chains/${root}/nested`, result);
    noteAccountCause(`chain ${root}`, result);
    if (picked !== null) {
      plan.expiration = picked;
      report.chain.requestUsed = `/option-chains/${root}/nested`;
      report.chain.expiration = {
        date: picked.expirationDate,
        root: picked.root,
        expirationType: picked.expirationType,
        settlementType: picked.settlementType,
        daysToExpiration: picked.daysToExpiration,
        contracts: picked.contracts.length,
        skippedStrikes: picked.skippedStrikes,
        malformedContracts: picked.malformedContracts,
      };
      log(
        `   usable expiration ${picked.expirationDate}, root ${picked.root}, ${picked.contracts.length} contracts, ${picked.skippedStrikes} strike rows skipped, ${picked.malformedContracts} malformed contracts`,
      );
      return;
    }
    log(`   no usable SPXW or SPX expiration in the ${root} chain`);
  }
  log('   no usable expiration: Pass A will stream the indexes only');
}

async function discoverSymbols(plan: Plan): Promise<void> {
  log('\n=== Symbol discovery (REST) ===');
  for (const logical of CANDIDATE_INDEX_SYMBOLS) {
    const streamers: string[] = [];
    for (const form of candidateForms(logical)) {
      const query = await rest(
        `discover-search-${form}`,
        'GET',
        `/instruments/search?instrument-sub-type=Index&query=${enc(form)}&limit=25`,
        { auth: true },
      );
      const symbols = await rest(
        `discover-symbols-${form}`,
        'GET',
        `/symbols/search/${enc(form)}`,
        { auth: true },
      );
      const equity = await rest(
        `discover-equity-${form}`,
        'GET',
        `/instruments/equities/${enc(form)}`,
        { auth: true },
      );
      const found = summarizeDiscovery(form, [
        query.body,
        symbols.body,
        equity.body,
      ]);
      const summary: DiscoverySummary = {
        name: logical,
        form,
        search: { status: query.status, matched: found.matched[0] ?? 0 },
        symbolSearch: {
          status: symbols.status,
          matched: found.matched[1] ?? 0,
        },
        equity: { status: equity.status, matched: found.matched[2] ?? 0 },
        streamerSymbols: found.streamerSymbols,
        streamerKinds: found.streamerKinds,
        indexKind: found.indexKind,
      };
      report.discovery.push(summary);
      streamers.push(...summary.streamerSymbols);
      noteAccountCause('symbol discovery', query);
    }
    plan.namesTried[logical] = [
      ...new Set([...candidateForms(logical), ...streamers]),
    ];
  }
  const answered = report.discovery.filter(
    (d) => d.search.matched + d.symbolSearch.matched + d.equity.matched > 0,
  );
  log(
    `   ${report.discovery.length} name forms tried on 3 endpoints; ${answered.length} found by at least one`,
  );
  for (const d of report.discovery) {
    log(
      `   ${d.form}: search ${d.search.status ?? '-'}/${d.search.matched}, symbols ${d.symbolSearch.status ?? '-'}/${d.symbolSearch.matched}, equities ${d.equity.status ?? '-'}/${d.equity.matched}, is-index ${d.indexKind ?? 'unknown'}, streamer symbols: ${d.streamerSymbols.join(', ') || 'none'}`,
    );
  }
}

type ByTypeGroup = 'index' | 'equity' | 'equity-option';

function byTypePath(groups: Partial<Record<ByTypeGroup, string[]>>): string {
  const parts = Object.entries(groups).flatMap(([group, symbols]) =>
    symbols && symbols.length > 0
      ? [`${group}=${symbols.map(enc).join(',')}`]
      : [],
  );
  return `/market-data/by-type?${parts.join('&')}`;
}

async function readByType(plan: Plan): Promise<void> {
  log('\n=== REST quotes: /market-data/by-type ===');
  const summary: NonNullable<Report['byType']> = {
    calls: [],
    singleRetries: 0,
    indexNamesReturned: [],
    indexNamesNotReturned: [],
    equitiesReturned: [],
    indexFilledFields: [],
    optionRequested: 'none',
    optionReturned: false,
    optionFilledFields: [],
    optionEmptyFields: [],
    optionGreekLikeFields: [],
    restSpotAvailable: false,
  };
  report.byType = summary;

  const returnedIndexSymbols = new Set<string>();
  const indexFilled = new Set<string>();

  /**
   * One call; on failure its symbols are retried one at a time, capped. The
   * labels are fixed text and an index: they go into report.json, and a symbol
   * in one would be a picked contract's name in an aggregate file.
   */
  async function call(
    label: string,
    groups: Partial<Record<ByTypeGroup, string[]>>,
  ): Promise<Record<string, unknown>[]> {
    const singles = (
      Object.entries(groups) as Array<[ByTypeGroup, string[]]>
    ).flatMap(([group, symbols]) =>
      symbols.map((symbol) => ({ group, symbol })),
    );
    const requested = singles.length;
    const result = await rest(label, 'GET', byTypePath(groups), { auth: true });
    noteAccountCause(label, result);
    let items = result.ok ? itemsOf(result.body) : [];
    // A 401 or 403 is about the caller, not a symbol, and a call for one symbol
    // has nothing to split: a retry would repeat the request.
    const worthSplitting =
      !result.ok &&
      !result.skipped &&
      result.status !== 401 &&
      result.status !== 403 &&
      requested > 1;
    if (worthSplitting) {
      for (const [at, { group, symbol }] of singles.entries()) {
        if (summary.singleRetries >= MAX_SINGLE_RETRIES) break;
        summary.singleRetries += 1;
        const single = await rest(
          `${label}-single-${at + 1}`,
          'GET',
          byTypePath({ [group]: [symbol] }),
          { auth: true },
        );
        if (single.skipped) break;
        if (single.ok) items = [...items, ...itemsOf(single.body)];
      }
    }
    summary.calls.push({
      label,
      status: result.status,
      symbolsRequested: requested,
      symbolsReturned: items.length,
    });
    restLine(label, result);
    return items;
  }

  const hasRestSpot = (): boolean =>
    plan.restSpot !== null &&
    (plan.restSpot.last !== null || plan.restSpot.mark !== null);

  /** Files an index item: its name, its filled fields, and SPX's last and mark. */
  const noteIndexItem = (item: Record<string, unknown>): void => {
    const symbol = String(item.symbol ?? '');
    returnedIndexSymbols.add(symbol);
    for (const name of filledFieldNames(item).filled) indexFilled.add(name);
    if (symbol.replace(/^\$/, '') === 'SPX' && !hasRestSpot()) {
      plan.restSpot = {
        last: parseDecimal(item.last),
        mark: parseDecimal(item.mark),
      };
    }
  };

  const core = await call('by-type-core', {
    index: ['SPX'],
    equity: ['SPY', 'QQQ'],
  });
  for (const item of core) {
    const symbol = String(item.symbol ?? '');
    if (
      item['instrument-type'] === 'Equity' ||
      item.instrumentType === 'Equity'
    ) {
      summary.equitiesReturned.push(symbol);
    }
    if (symbol.replace(/^\$/, '') === 'SPX') noteIndexItem(item);
  }
  summary.restSpotAvailable = hasRestSpot();

  // One near-the-money SPXW option. The spot comes from the call above, so this
  // is a second request rather than part of the first; without a spot it takes
  // the middle strike of the expiration.
  const contracts =
    plan.expiration?.contracts.filter((c) => c.side === 'call') ?? [];
  if (contracts.length > 0) {
    const spot = plan.restSpot?.last ?? plan.restSpot?.mark ?? null;
    const sorted = [...contracts].sort((a, b) => a.strike - b.strike);
    const chosen =
      spot === null
        ? sorted[Math.floor(sorted.length / 2)]
        : sorted.reduce((best, c) =>
            Math.abs(c.strike - spot) < Math.abs(best.strike - spot) ? c : best,
          );
    summary.optionRequested =
      spot === null ? 'median-strike' : 'near-the-money';
    if (chosen) {
      const options = await call('by-type-option', {
        'equity-option': [chosen.occSymbol],
      });
      const item = options[0];
      summary.optionReturned = item !== undefined;
      if (item) {
        const fields = filledFieldNames(item);
        summary.optionFilledFields = fields.filled;
        summary.optionEmptyFields = fields.empty;
        summary.optionGreekLikeFields = [
          ...fields.filled,
          ...fields.empty,
        ].filter((name) =>
          /delta|gamma|theta|vega|rho|volatility|greek/i.test(name),
        );
      }
    }
  }

  // The remaining index candidates, in batches, so one rejected symbol cannot
  // hide the answers that matter. The core call asked for the bare SPX, so the
  // batches start with its `$` form.
  const candidates = [
    '$SPX',
    ...CANDIDATE_INDEX_SYMBOLS.filter((n) => n !== 'SPX').flatMap(
      candidateForms,
    ),
  ];
  for (let at = 0; at < candidates.length; at += BY_TYPE_BATCH) {
    const batch = candidates.slice(at, at + BY_TYPE_BATCH);
    const items = await call(`by-type-index-batch-${at / BY_TYPE_BATCH + 1}`, {
      index: batch,
    });
    for (const item of items) noteIndexItem(item);
  }
  summary.restSpotAvailable = hasRestSpot();
  const allIndexNames = ['SPX', ...candidates];
  summary.indexNamesReturned = allIndexNames.filter((n) =>
    returnedIndexSymbols.has(n),
  );
  summary.indexNamesNotReturned = allIndexNames.filter(
    (n) => !returnedIndexSymbols.has(n),
  );
  summary.indexFilledFields = [...indexFilled].sort();

  log(
    `   index names returned (${summary.indexNamesReturned.length}): ${summary.indexNamesReturned.join(', ') || 'none'}`,
  );
  log(
    `   index names not returned (${summary.indexNamesNotReturned.length}): ${summary.indexNamesNotReturned.join(', ') || 'none'}`,
  );
  log(
    `   index fields with a value: ${summary.indexFilledFields.join(', ') || 'none'}`,
  );
  log(
    `   option request: ${summary.optionRequested}; returned: ${summary.optionReturned}`,
  );
  log(
    `   option fields with a value: ${summary.optionFilledFields.join(', ') || 'none'}`,
  );
  log(
    `   option fields that are empty: ${summary.optionEmptyFields.join(', ') || 'none'}`,
  );
  log(
    `   option fields that look like Greeks or IV: ${summary.optionGreekLikeFields.join(', ') || 'none'}`,
  );
  log(
    `   single-symbol retries used: ${summary.singleRetries} of ${MAX_SINGLE_RETRIES}`,
  );
}

async function readMarketMetrics(): Promise<void> {
  log('\n=== /market-metrics (SPX, SPY) ===');
  const result = await rest(
    'market-metrics',
    'GET',
    `/market-metrics?symbols=${enc('SPX')},${enc('SPY')}`,
    { auth: true },
  );
  restLine('market-metrics', result);
  noteAccountCause('market-metrics', result);
  report.marketMetrics = itemsOf(result.body).map((item) => {
    const fields = filledFieldNames(item);
    return {
      symbol: String(item.symbol ?? 'unknown'),
      filledFields: fields.filled,
      emptyFields: fields.empty,
    };
  });
  for (const entry of report.marketMetrics) {
    log(
      `   ${entry.symbol} fields with a value: ${entry.filledFields.join(', ')}`,
    );
    log(
      `   ${entry.symbol} fields that are empty: ${entry.emptyFields.join(', ') || 'none'}`,
    );
  }
}

// ── Pass A: the chain and the indexes ─────────────────────────────────────────

const LAG_TYPES = ['Quote', 'Trade', 'Greeks'] as const;

/** Runs Pass A and returns the index names that delivered. */
async function runPassA(plan: Plan): Promise<Set<string>> {
  log(`\n=== Pass A: chain and indexes (${args.seconds} s) ===`);
  const delivered = new Set<string>();
  const passA: PassAReport = {
    skipped: null,
    partial: false,
    setupAttempts: [],
    timeFieldsAvailable: false,
    feedConfigsReceived: 0,
    fieldDifferences: [],
    contractsTotal: plan.expiration?.contracts.length ?? 0,
    contractsSubscribed: 0,
    indexNamesSubscribed: 0,
    entriesSent: 0,
    framesSent: 0,
    oversizedEntries: 0,
    budgetWaitMs: 0,
    windowSeconds: args.seconds,
    spot: { available: false, source: null, name: null },
    coverage: [],
    greeksUpdatesPerMinuteNearMoney: null,
    lags: {},
    indexDelivery: [],
    anomalies: {
      counts: {},
      examples: [],
      unknownTypes: {},
      eventsWithoutSymbol: 0,
    },
  };
  report.passA = passA;
  const quote = plan.quoteToken;
  if (quote === null) return delivered;

  const feed = await establishFeed(
    quote,
    PASS_A_CHANNELS,
    CHAIN_FIELDS,
    DOC_FIELDS,
    passA.setupAttempts,
  );
  if (feed === null) {
    passA.skipped = 'the feed setup failed on both attempts';
    log(`   skipped: ${passA.skipped}`);
    return delivered;
  }
  const { live, channel } = feed;
  passA.timeFieldsAvailable = feed.timeFieldsAvailable;
  if (!feed.timeFieldsAvailable) {
    log(
      "   only the docs' field lists were accepted: no event time is available",
    );
  }

  // What is subscribed.
  const contracts = plan.expiration?.contracts ?? [];
  const contractBySymbol = new Map(contracts.map((c) => [c.streamerSymbol, c]));
  const indexNames = [...new Set(Object.values(plan.namesTried).flat())];
  const logicalByName = new Map<string, string>();
  for (const [logical, names] of Object.entries(plan.namesTried)) {
    for (const name of names)
      if (!logicalByName.has(name)) logicalByName.set(name, logical);
  }
  passA.indexNamesSubscribed = indexNames.length;

  // State the handler fills.
  const tracker = new FirstQualifying();
  const subscribedAtMs = new Map<string, number>();
  const greeksCount = new Map<string, number>();
  const latestCallDelta = new Map<string, number>();
  const eventCounts = new Map<string, Record<string, number>>();
  // The first event of each type and symbol is the snapshot dxFeed sends when a
  // subscription starts: the last known value, hours old on a quiet contract.
  // It stays out of the lags and the Greeks update count, and gets its own list.
  const firstEvents = new FirstEventTracker();
  type LagList = Array<{ receivedMs: number; eventTimeMs: number }>;
  const newLagLists = (): Record<(typeof LAG_TYPES)[number], LagList> => ({
    Quote: [],
    Trade: [],
    Greeks: [],
  });
  const lagSamples = newLagLists();
  const snapshotSamples = newLagLists();
  const latestIndex = new Map<
    string,
    { trade: number | null; bid: number | null; ask: number | null }
  >();
  const liveTrade = new Map<string, number[]>();
  const liveMid = new Map<string, number[]>();
  const anomalies = newAnomalyTracker();
  const windowMs = args.seconds * 1000;
  let active = true;
  const internalsNames = new Set(
    indexNames.filter((n) =>
      INTERNALS_SYMBOLS.some((s) => logicalByName.get(n) === s),
    ),
  );

  const num = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;

  function handleEvent(event: FeedEvent, receivedMs: number): void {
    const symbol = event.values.eventSymbol;
    if (typeof symbol !== 'string') {
      anomalies.summary.eventsWithoutSymbol += 1;
      return;
    }
    const counts = eventCounts.get(symbol) ?? {};
    counts[event.type] = (counts[event.type] ?? 0) + 1;
    eventCounts.set(symbol, counts);
    // Coverage keeps the snapshot: it is what "has delivered" means.
    for (const metric of COVERAGE_METRICS) {
      tracker.note(metric, symbol, receivedMs, event);
    }
    const isSnapshot = firstEvents.isFirst(event.type, symbol);

    if (event.type === 'Greeks') {
      const sent = subscribedAtMs.get(symbol);
      if (!isSnapshot && sent !== undefined && receivedMs - sent <= windowMs) {
        greeksCount.set(symbol, (greeksCount.get(symbol) ?? 0) + 1);
      }
      const delta = num(event.values.delta);
      if (delta !== null && contractBySymbol.get(symbol)?.side === 'call') {
        latestCallDelta.set(symbol, delta);
      }
    }

    // Event time, when the feed gave one.
    const eventTime =
      event.type === 'Quote'
        ? Math.max(
            num(event.values.bidTime) ?? 0,
            num(event.values.askTime) ?? 0,
          )
        : num(event.values.time);
    if (
      (event.type === 'Quote' ||
        event.type === 'Trade' ||
        event.type === 'Greeks') &&
      eventTime !== null
    ) {
      const list = (isSnapshot ? snapshotSamples : lagSamples)[event.type];
      if (list.length < MAX_LAG_SAMPLES)
        list.push({ receivedMs, eventTimeMs: eventTime });
    }

    if (logicalByName.has(symbol)) {
      const latest = latestIndex.get(symbol) ?? {
        trade: null,
        bid: null,
        ask: null,
      };
      if (event.type === 'Trade') {
        latest.trade = num(event.values.price) ?? latest.trade;
        const price = num(event.values.price);
        if (price !== null && internalsNames.has(symbol)) {
          const list = liveTrade.get(symbol) ?? [];
          if (list.length < MAX_VALUE_SAMPLES) list.push(price);
          liveTrade.set(symbol, list);
        }
      } else if (event.type === 'Quote') {
        latest.bid = num(event.values.bidPrice) ?? latest.bid;
        latest.ask = num(event.values.askPrice) ?? latest.ask;
        if (
          latest.bid !== null &&
          latest.ask !== null &&
          internalsNames.has(symbol)
        ) {
          const list = liveMid.get(symbol) ?? [];
          if (list.length < MAX_VALUE_SAMPLES)
            list.push((latest.bid + latest.ask) / 2);
          liveMid.set(symbol, list);
        }
      }
      latestIndex.set(symbol, latest);
    }
  }

  onFeedData = (frame, receivedMs) => {
    if (!active || frame.channel !== channel) return;
    if (rawFeedSamples.passA && rawFeedSamples.passA.length < MAX_RAW_FRAMES) {
      rawFeedSamples.passA.push({ receivedMs, data: frame.data });
    }
    const parsed = parseCompactFeedData(frame.data, fieldsFor(channel));
    anomalies.add(parsed.anomalies);
    for (const [type, count] of Object.entries(parsed.unknownTypes)) {
      anomalies.summary.unknownTypes[type] =
        (anomalies.summary.unknownTypes[type] ?? 0) + count;
    }
    for (const event of parsed.events) handleEvent(event, receivedMs);
  };

  // Turns what the handler has collected into the report's results. It runs
  // once the window is over, and finish() runs it on whatever has arrived when
  // a run is cut short (`partial`), so a closed socket or the deadline does not
  // empty the coverage, spot, lags and index delivery.
  const takeResults = (partial: boolean): void => {
    passA.partial = partial;
    passA.contractsSubscribed = subscribedAtMs.size;
    passA.budgetWaitMs = budgetWaitMs;
    const state = channelFields.get(channel);
    passA.feedConfigsReceived = state?.configs ?? 0;
    passA.fieldDifferences = fieldListDifferences(
      state?.requested ?? {},
      state?.configured ?? {},
    );
    passA.anomalies = anomalies.summary;

    // An index name delivered when a Quote, Trade or Summary with a usable
    // value arrived for it.
    for (const name of indexNames) {
      if (
        tracker.firstMs('quote').has(name) ||
        tracker.firstMs('trade').has(name) ||
        tracker.firstMs('summary').has(name)
      ) {
        delivered.add(name);
      }
    }

    // Spot: a DXLink SPX name, then REST, then the delta-0.5 strike.
    const spxNames = plan.namesTried.SPX ?? [];
    const pick = pickSpot({
      dxlink: spxNames
        .filter((name) => delivered.has(name))
        .map((name) => ({
          name,
          tradePrice: latestIndex.get(name)?.trade ?? null,
          bid: latestIndex.get(name)?.bid ?? null,
          ask: latestIndex.get(name)?.ask ?? null,
        })),
      rest: plan.restSpot,
      callDeltas: [...latestCallDelta].flatMap(([symbol, delta]) => {
        const contract = contractBySymbol.get(symbol);
        return contract ? [{ strike: contract.strike, delta }] : [];
      }),
    });
    passA.spot = {
      available: pick !== null,
      source: pick?.source ?? null,
      name: pick?.name ?? null,
    };
    // The report shows whether there is a spot and where it came from, never
    // the value: that is a price, and goes under raw/ only (saved last below).
    const spot = pick?.spot ?? null;

    const checkpoints = CHECKPOINTS_S.filter((s) => s <= args.seconds);
    passA.coverage = [];
    for (const metric of COVERAGE_METRICS) {
      for (const distance of contracts.length > 0 ? DISTANCES : []) {
        const result = coverageAt({
          firstMs: tracker.firstMs(metric),
          subscribedAtMs,
          contracts,
          checkpointsS: checkpoints,
          spot,
          maxDistance: distance,
        });
        passA.coverage.push({
          metric,
          distance:
            distance === null ? 'all strikes' : `within ${distance} points`,
          contracts: result.status === 'ok' ? result.contracts : null,
          notSubscribed: result.status === 'ok' ? result.notSubscribed : null,
          shares: result.status === 'ok' ? result.byCheckpoint : [],
          note: result.status === 'ok' ? null : 'no spot to measure from',
        });
      }
    }

    passA.greeksUpdatesPerMinuteNearMoney = null;
    if (spot !== null) {
      const near = contracts.filter(
        (c) =>
          Math.abs(c.strike - spot) <= 50 &&
          subscribedAtMs.has(c.streamerSymbol),
      );
      passA.greeksUpdatesPerMinuteNearMoney = medianUpdatesPerMinute(
        near.map((c) => greeksCount.get(c.streamerSymbol) ?? 0),
        args.seconds,
      );
    }

    for (const type of LAG_TYPES) {
      const live = lagStats(lagSamples[type]);
      const snapshot = lagStats(snapshotSamples[type]);
      passA.lags[type] = {
        samples: live.samples,
        medianMs: live.medianMs,
        snapshotSamples: snapshot.samples,
        snapshotMedianMs: snapshot.medianMs,
      };
    }

    const indexFlags = nameIndexFlags(report.discovery);
    passA.indexDelivery = Object.keys(plan.namesTried).map((logical) => ({
      logical,
      names: (plan.namesTried[logical] ?? []).map((name) => ({
        name,
        indexKind: indexFlags.get(name) ?? null,
        delivered: delivered.has(name),
        eventCounts: eventCounts.get(name) ?? {},
        liveTradeStats: internalsNames.has(name)
          ? valueStats(liveTrade.get(name) ?? [])
          : null,
        liveQuoteMidStats: internalsNames.has(name)
          ? valueStats(liveMid.get(name) ?? [])
          : null,
      })),
    }));

    // Last, so a failed write cannot cost the results above.
    saveRaw('spot', pick);
  };
  pendingResults.set('Pass A', () => takeResults(true));

  // Subscribe. Index names first, so spot arrives early; then the contracts,
  // each one's four types together so a frame boundary splits at most one.
  const entries: SubscriptionEntry[] = [
    ...indexNames.flatMap((name) =>
      ['Quote', 'Trade', 'Summary'].map((type) => ({ type, symbol: name })),
    ),
    ...contracts.flatMap((c) =>
      ['Quote', 'Trade', 'Greeks', 'Summary'].map((type) => ({
        type,
        symbol: c.streamerSymbol,
      })),
    ),
  ];
  const planned = subscriptionFrames(channel, entries, MAX_FRAME_BYTES, true);
  passA.oversizedEntries = planned.oversized;
  log(
    `   subscribing ${entries.length} entries in ${planned.frames.length} frames (${contracts.length} contracts, ${indexNames.length} index names)`,
  );
  const lastSentAt = await sendFrames(
    live,
    planned.frames,
    (frame) => frame.add.length,
    (frame, atMs) => {
      passA.framesSent += 1;
      passA.entriesSent += frame.add.length;
      for (const entry of frame.add) {
        if (
          contractBySymbol.has(entry.symbol) &&
          !subscribedAtMs.has(entry.symbol)
        ) {
          subscribedAtMs.set(entry.symbol, atMs);
        }
      }
    },
  );

  // Listen: every contract gets the full window after its own frame.
  await sleep(Math.max(0, lastSentAt + windowMs - Date.now()));
  active = false;
  onFeedData = null;

  // The data is all in: take the results now, so a stall in the clear frame
  // below (the change budget can hold it for up to a minute) cannot lose them.
  takeResults(false);
  pendingResults.delete('Pass A');

  await endChannel(live, channel, entries.length);
  passA.budgetWaitMs = budgetWaitMs;
  log('   Pass A done');
  return delivered;
}

// ── Pass B: candle history ────────────────────────────────────────────────────

interface CandleEntry {
  request: CandleRequest;
  accumulator: CandleAccumulator;
  done: boolean;
  closes: number[];
}

async function runPassB(
  plan: Plan,
  delivered: ReadonlySet<string>,
): Promise<void> {
  log(`\n=== Pass B: candle history (up to ${args.candleSeconds} s) ===`);
  const nowS = Math.floor(Date.now() / 1000);
  const built = buildCandleRequests({
    nowS,
    deliveredNames: delivered,
    namesTried: plan.namesTried,
  });
  const passB: PassBReport = {
    skipped: null,
    partial: false,
    setupAttempts: [],
    feedConfigsReceived: 0,
    fieldDifferences: [],
    subscriptions: built.requests.length,
    droppedForCap: built.droppedForCap,
    allDone: false,
    windowSeconds: args.candleSeconds,
    fromTimeVerdict: 'unknown',
    results: [],
    unmatchedEventSymbols: [],
    anomalies: {
      counts: {},
      examples: [],
      unknownTypes: {},
      eventsWithoutSymbol: 0,
    },
  };
  report.passB = passB;
  const quote = plan.quoteToken;
  if (quote === null) return;

  const feed = await establishFeed(
    quote,
    PASS_B_CHANNELS,
    CANDLE_FIELDS,
    null,
    passB.setupAttempts,
  );
  if (feed === null) {
    passB.skipped = 'the feed setup failed on both attempts';
    log(`   skipped: ${passB.skipped}`);
    return;
  }
  const { live, channel } = feed;

  const barTimes = new BarTimeBudget(MAX_STORED_BAR_TIMES);
  const entries: CandleEntry[] = built.requests.map((request) => ({
    request,
    accumulator: new CandleAccumulator(MAX_BARS_PER_SUBSCRIPTION, barTimes),
    done: false,
    closes: [],
  }));
  const bySymbol = new Map(entries.map((e) => [e.request.symbol, e]));
  const byNormalized = new Map<string, CandleEntry[]>();
  for (const entry of entries) {
    const key = normalizeCandleSymbol(entry.request.symbol);
    byNormalized.set(key, [...(byNormalized.get(key) ?? []), entry]);
  }
  const unmatched = new Set<string>();
  const anomalies = newAnomalyTracker();
  let doneCount = 0;
  let finishWindow: () => void = () => undefined;
  const allDone = new Promise<void>((resolve) => {
    finishWindow = resolve;
  });
  const internals = new Set<string>(INTERNALS_SYMBOLS);

  onFeedData = (frame, receivedMs) => {
    if (frame.channel !== channel) return;
    if (rawFeedSamples.passB && rawFeedSamples.passB.length < MAX_RAW_FRAMES) {
      rawFeedSamples.passB.push({ receivedMs, data: frame.data });
    }
    const parsed = parseCompactFeedData(frame.data, fieldsFor(channel));
    anomalies.add(parsed.anomalies);
    for (const [type, count] of Object.entries(parsed.unknownTypes)) {
      anomalies.summary.unknownTypes[type] =
        (anomalies.summary.unknownTypes[type] ?? 0) + count;
    }
    for (const event of parsed.events) {
      const symbol = event.values.eventSymbol;
      if (typeof symbol !== 'string') {
        anomalies.summary.eventsWithoutSymbol += 1;
        continue;
      }
      const exact = bySymbol.get(symbol);
      const targets = exact
        ? [exact]
        : (byNormalized.get(normalizeCandleSymbol(symbol)) ?? []);
      if (targets.length === 0 && unmatched.size < 20) unmatched.add(symbol);
      const flags = event.values.eventFlags;
      const flagBits = typeof flags === 'number' ? Math.trunc(flags) : 0;
      for (const target of targets) {
        target.accumulator.add(event.values);
        const close = event.values.close;
        if (
          typeof close === 'number' &&
          internals.has(target.request.logical) &&
          target.closes.length < MAX_VALUE_SAMPLES &&
          (flagBits & CANDLE_FLAG.REMOVE_EVENT) === 0
        ) {
          target.closes.push(close);
        }
        const ends =
          (flagBits &
            (CANDLE_FLAG.SNAPSHOT_END | CANDLE_FLAG.SNAPSHOT_SNIP)) !==
          0;
        if (ends && !target.done) {
          target.done = true;
          doneCount += 1;
          if (doneCount === entries.length) finishWindow();
        }
      }
    }
  };

  // Turns what the handler has collected into the report's results. It runs
  // once the window is over, and finish() runs it on whatever has arrived when
  // a run is cut short (`partial`), so a closed socket, the deadline or Ctrl-C
  // still reports the depths of the series already in memory.
  const takeResults = (partial: boolean): void => {
    passB.partial = partial;
    passB.allDone = doneCount === entries.length;
    const state = channelFields.get(channel);
    passB.feedConfigsReceived = state?.configs ?? 0;
    passB.fieldDifferences = fieldListDifferences(
      state?.requested ?? {},
      state?.configured ?? {},
    );
    passB.anomalies = anomalies.summary;
    passB.unmatchedEventSymbols = [...unmatched];

    const depths = new Map<CandleEntry, CandleDepth>();
    for (const entry of entries) depths.set(entry, entry.accumulator.depth());
    const control = entries.find((e) => e.request.control);
    const controlDepth = control ? (depths.get(control) ?? null) : null;
    const controlRequest = control?.request;
    passB.fromTimeVerdict = controlRequest
      ? fromTimeVerdict(controlDepth, controlRequest.fromS, nowS)
      : 'unknown';

    const indexFlags = nameIndexFlags(report.discovery);
    passB.results = [];
    for (const entry of entries) {
      const depth = depths.get(entry);
      if (!depth) continue;
      const { request } = entry;
      const atStart = atRequestedStart(depth, request.fromS);
      passB.results.push({
        symbol: request.symbol,
        logical: request.logical,
        indexKind: indexFlags.get(request.name) ?? null,
        period: request.period,
        row: request.row,
        bars: depth.bars,
        earliest: iso(depth.earliestMs),
        latest: iso(depth.latestMs),
        complete: depth.complete,
        snapshotEnd: depth.flags.snapshotEnd,
        snapshotSnip: depth.flags.snapshotSnip,
        capped: depth.capped,
        atRequestedStart: atStart,
        requestedBackDays: Math.round((nowS - request.fromS) / 86_400),
        startGapDays: startGapDays(depth, request.fromS),
        atLeastDays:
          atStart && depth.earliestMs !== null && depth.latestMs !== null
            ? Math.floor((depth.latestMs - depth.earliestMs) / 86_400_000)
            : null,
        control: request.control,
        valueStats: internals.has(request.logical)
          ? valueStats(entry.closes)
          : null,
        sameSymbolAs:
          depth.bars > 0
            ? null
            : ((
                byNormalized.get(normalizeCandleSymbol(request.symbol)) ?? []
              ).find(
                (other) =>
                  other !== entry && (depths.get(other)?.bars ?? 0) > 0,
              )?.request.symbol ?? null),
      });
    }
  };
  pendingResults.set('Pass B', () => takeResults(true));

  const subscriptions: SubscriptionEntry[] = entries.map((e) => ({
    type: 'Candle',
    symbol: e.request.symbol,
    fromTime: e.request.fromS,
  }));
  const planned = subscriptionFrames(
    channel,
    subscriptions,
    MAX_FRAME_BYTES,
    true,
  );
  log(
    `   subscribing ${subscriptions.length} candle series in ${planned.frames.length} frames`,
  );
  await sendFrames(live, planned.frames, (frame) => frame.add.length);
  await Promise.race([allDone, sleep(args.candleSeconds * 1000)]);
  onFeedData = null;

  // The data is all in: take the results before the clear frame goes out.
  takeResults(false);
  pendingResults.delete('Pass B');
  await endChannel(live, channel, subscriptions.length);
  log('   Pass B done');
}

// ── Printing the report: aggregates only ──────────────────────────────────────

const pct = (share: number | null): string =>
  share === null ? 'n/a' : `${(share * 100).toFixed(0)}%`;

/**
 * Marks a name discovery does not plainly call an index: a bare internals name
 * such as TRIN is also a Nasdaq stock, and its prices are the stock's, not the
 * index's. Printed whenever any exact match says not an index (from any of the
 * discovery endpoints, not only the equities one), even when another says
 * index.
 */
function equityMarker(kind: IndexKind | null): string {
  if (kind === 'not-index') return ' (discovery: not an index)';
  if (kind === 'conflict') {
    return " (discovery sources conflict on whether this is an index: its prices may be a stock's)";
  }
  return '';
}

/** The first bar's distance from the requested start, as printed. */
function gapText(days: number | null): string {
  if (days === null) return '';
  const side = days < 0 ? 'before' : 'after';
  return (
    '; first bar ' +
    Math.abs(days).toFixed(1) +
    ' days ' +
    side +
    ' the requested start'
  );
}

function describeStats(stats: ValueStats | null): string {
  return stats
    ? `n=${stats.count} min=${stats.min} median=${stats.median} max=${stats.max} negative=${stats.negativeCount} zero=${stats.zeroCount}`
    : 'no values';
}

/** `name xN, name xN`, for a record of counts. */
function tally(counts: Readonly<Record<string, number>>): string {
  const parts = Object.entries(counts).map(([key, n]) => key + ' x' + n);
  return parts.length === 0 ? 'none' : parts.join(', ');
}

function describeAnomalies(summary: AnomalySummary): string[] {
  const lines: string[] = [];
  lines.push(`   parser anomalies: ${tally(summary.counts)}`);
  for (const e of summary.examples)
    lines.push(`      ${e.kind} (${e.eventType}): ${e.detail}`);
  if (Object.keys(summary.unknownTypes).length > 0) {
    lines.push(`   unknown event types: ${tally(summary.unknownTypes)}`);
  }
  if (summary.eventsWithoutSymbol > 0) {
    lines.push(`   events with no eventSymbol: ${summary.eventsWithoutSymbol}`);
  }
  return lines;
}

function describeDifferences(
  diffs: readonly FieldListDifference[],
  configs: number,
): string[] {
  const lines = [`   FEED_CONFIG frames received: ${configs}`];
  if (diffs.length === 0)
    lines.push(
      '   configured field lists match the requested ones (or none were named)',
    );
  for (const d of diffs) {
    lines.push(
      `   field list differs for ${d.eventType}: requested ${d.requested ? d.requested.join(',') : 'not requested'}; configured ${d.configured ? d.configured.join(',') : 'none'}`,
    );
  }
  return lines;
}

function printSetupAttempts(attempts: readonly SetupAttempt[]): void {
  for (const a of attempts) {
    const reason = a.reason ? ', ' + a.reason : '';
    log(
      `   feed setup on channel ${a.channel} (${a.fields} fields): ${a.outcome}${reason}`,
    );
  }
}

function printReport(): void {
  log('\n\n================ REPORT ================');
  if (report.accountNotes.length > 0) {
    log('\nPossible account causes:');
    for (const note of report.accountNotes) log(`   ${note}`);
  }
  const quoteToken = report.quoteToken;
  if (quoteToken) {
    log(
      `\nLive or delayed: quote token level ${quoteToken.level ?? 'absent'}; dxlink-url ends in /delayed: ${quoteToken.urlEndsInDelayed === null ? 'unknown' : quoteToken.urlEndsInDelayed ? 'yes' : 'no'}`,
    );
  }

  const passA = report.passA;
  if (passA) {
    log('\n--- Chain feed ---');
    printSetupAttempts(passA.setupAttempts);
    if (passA.skipped) log(`   skipped: ${passA.skipped}`);
    if (passA.partial) {
      log(
        '   PARTIAL: the window was cut short; these results cover only what had arrived',
      );
    }
    log(
      `   contracts: ${passA.contractsSubscribed} subscribed of ${passA.contractsTotal}; ${passA.entriesSent} entries in ${passA.framesSent} frames; ${passA.oversizedEntries} oversized; waited ${passA.budgetWaitMs} ms for the change budget`,
    );
    const spotName = passA.spot.name ? ' (' + passA.spot.name + ')' : '';
    log(
      `   spot: ${passA.spot.available ? 'available' : 'not available'}, source: ${passA.spot.source ?? 'none'}${spotName}`,
    );
    for (const row of passA.coverage) {
      if (row.note) {
        log(`   ${row.metric}, ${row.distance}: ${row.note}`);
        continue;
      }
      const shares = row.shares
        .map((s) => `${s.checkpointS}s ${pct(s.share)} (${s.covered})`)
        .join(', ');
      const never = row.notSubscribed
        ? ', ' + row.notSubscribed + ' never subscribed'
        : '';
      log(
        `   ${row.metric}, ${row.distance}: ${row.contracts} contracts${never}: ${shares}`,
      );
    }
    log(
      `   median Greeks updates a minute, near the money (within 50 points; each contract's first, snapshot, event not counted): ${passA.greeksUpdatesPerMinuteNearMoney ?? 'n/a'}`,
    );
    for (const [type, lag] of Object.entries(passA.lags)) {
      const median = lag.medianMs === null ? 'n/a' : lag.medianMs + ' ms';
      const snapshot =
        lag.snapshotMedianMs === null ? 'n/a' : lag.snapshotMedianMs + ' ms';
      log(
        `   median lag, receipt minus event time, ${type}: ${median} (${lag.samples} usable samples, each symbol's first, snapshot, event left out)`,
      );
      if (type === 'Quote') {
        log(
          '      caveat: Quote bidTime and askTime may be whole seconds, which adds up to about 500 ms to this median',
        );
      }
      log(
        `   median age of each symbol's first (snapshot) ${type} event: ${snapshot} (${lag.snapshotSamples} usable samples)`,
      );
    }
    for (const line of describeDifferences(
      passA.fieldDifferences,
      passA.feedConfigsReceived,
    ))
      log(line);
    for (const line of describeAnomalies(passA.anomalies)) log(line);

    log('\n--- Index and internals names over DXLink ---');
    for (const group of passA.indexDelivery) {
      const names = group.names
        .map(
          (n) =>
            `${n.name}${equityMarker(n.indexKind)}: ${n.delivered ? 'delivered' : 'nothing'} ${JSON.stringify(n.eventCounts)}`,
        )
        .join('; ');
      log(`   ${group.logical}: ${names}`);
      for (const n of group.names) {
        if (n.liveTradeStats || n.liveQuoteMidStats) {
          const label = `${n.name}${equityMarker(n.indexKind)}`;
          log(
            `      ${label} live trade price: ${describeStats(n.liveTradeStats)}`,
          );
          log(
            `      ${label} live quote mid: ${describeStats(n.liveQuoteMidStats)}`,
          );
        }
      }
    }
  }

  const passB = report.passB;
  if (passB) {
    log('\n--- Candle history ---');
    printSetupAttempts(passB.setupAttempts);
    if (passB.skipped) log(`   skipped: ${passB.skipped}`);
    if (passB.partial) {
      log(
        '   PARTIAL: the window was cut short; these results cover only what had arrived',
      );
    }
    const dropped =
      passB.droppedForCap > 0
        ? ' (' + passB.droppedForCap + ' dropped over the 100 cap)'
        : '';
    log(
      `   ${passB.subscriptions} series requested${dropped}; all reported SNAPSHOT_END or SNIP: ${passB.allDone}`,
    );
    const verdictText =
      passB.fromTimeVerdict === 'seconds'
        ? 'fromTime was honoured as seconds'
        : passB.fromTimeVerdict === 'milliseconds-or-ignored'
          ? "fromTime was read as milliseconds or ignored: the server sent all the history it has, so every depth below is the server's, not the request's"
          : 'unknown (the control row was missing or empty, or its snapshot was incomplete with few bars, or its first bar was 1 to 3 days early)';
    log(`   fromTime verdict: ${passB.fromTimeVerdict}: ${verdictText}`);
    for (const r of passB.results) {
      // Past a cap the count is an upper bound, not exact.
      const depthText =
        r.bars === 0
          ? 'no bars'
          : `${r.capped ? '~' : ''}${r.bars} bars, ${r.earliest} to ${r.latest}`;
      const limit = r.atRequestedStart
        ? `at least ${r.atLeastDays} days (the request set the limit at ${r.requestedBackDays} days back)`
        : 'the server set the limit';
      const completeness = r.complete
        ? 'complete'
        : `INCOMPLETE (${r.snapshotSnip ? 'snip' : 'no SNAPSHOT_END'})`;
      log(
        `   ${r.symbol}${equityMarker(r.indexKind)}${r.control ? ' [control]' : ''}: ${depthText}; ${completeness}; ${limit}${gapText(r.startGapDays)}`,
      );
      if (r.sameSymbolAs) {
        log(
          `      no events under this exact symbol, but ${r.sameSymbolAs} has bars and normalizes to the same symbol: the server may echo one form for both`,
        );
      }
      if (r.valueStats) {
        const kind =
          r.indexKind === 'not-index'
            ? 'equity prices'
            : r.indexKind === 'conflict'
              ? 'bar close values (index or stock: sources conflict)'
              : 'bar close values';
        log(`      ${kind}: ${describeStats(r.valueStats)}`);
      }
    }
    if (passB.unmatchedEventSymbols.length > 0) {
      log(
        `   event symbols that matched no request: ${passB.unmatchedEventSymbols.join(', ')}`,
      );
    }
    for (const line of describeDifferences(
      passB.fieldDifferences,
      passB.feedConfigsReceived,
    ))
      log(line);
    for (const line of describeAnomalies(passB.anomalies)) log(line);
  }

  log('\n--- REST extras ---');
  for (const m of report.marketMetrics ?? []) {
    log(
      `   /market-metrics ${m.symbol}: fields with a value: ${m.filledFields.join(', ')}`,
    );
  }
  const byType = report.byType;
  if (byType) {
    log(
      `   /market-data/by-type option fields with a value: ${byType.optionFilledFields.join(', ') || 'none'}`,
    );
    log(
      `   option fields that look like Greeks or IV: ${byType.optionGreekLikeFields.join(', ') || 'none'}`,
    );
  }

  const dx = report.dxlink;
  log('\n--- DXLink frames ---');
  log(
    `   frames by type: ${JSON.stringify(dx.frameCounts)}; unparseable: ${dx.unparseableFrames}`,
  );
  for (const e of dx.errorFrames)
    log(`   ERROR frame: ${e.error} ${e.message}`);
  for (const [type, keys] of Object.entries(dx.unexpectedFrameTypes)) {
    log(
      `   unexpected frame type ${type}, keys: ${keys.join(', ')} (whole frame in raw/)`,
    );
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────

// main() ends by calling finish(), which writes the report and exits.
main().catch((err: unknown) => finish(1, `error: ${errorText(err)}`));
