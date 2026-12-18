/**
 * Phase 0 probe for the Stocks view: what Financial Modeling Prep (FMP) returns
 * on the owner's free Basic key, before any product code is written.
 *
 * Plain `fetch` to https://financialmodelingprep.com/stable/ only. It imports
 * nothing from api/ and touches no database or store: its only writes are files
 * under docs/tmp/stocks-research/probe-out/fmp/ (gitignored).
 *
 * Call budget. The daily cap is documented as about 250 calls a day, and no
 * response or header has confirmed it. One full run is about 130 calls (the
 * count calls.log shows). So every response (a 402 too) is saved to its own
 * file, and a re-run reads that file instead of calling FMP. Flags:
 *   --refetch  call FMP for every request, ignoring the saved files
 *   --offline  never call FMP: analyse what is on disk (a missing file shows
 *              as "not fetched")
 * A 429 or a "limit reach" body (the daily cap), or a 401 (key rejected), stops
 * all further calls for the run (nothing is saved for that call, so the next
 * run asks again). calls.log gets one line for each completed network call, so
 * the day's count survives a killed run, short of the one call in flight. If
 * Basic refuses the `limit` parameter on a statement call, the refusal is kept
 * in state.json (and the refused body in <name>__limit-refused.json), so no
 * later run spends a call to learn it again.
 *
 * After a plan upgrade, delete state.json and run with --refetch: otherwise the
 * `limit=40` refusal stays remembered and the saved 402 responses stay on disk.
 *
 * A 402 or 403 means the Basic plan does not cover that endpoint or symbol: it
 * is recorded as "NOT ON BASIC" per endpoint and per symbol, and the run goes on.
 *
 * Prints status codes, counts, field names and the data values the plan asks
 * for, never the key: every URL shows `apikey=[redacted]`, and every line and
 * saved file passes through redact(). The printed output is saved as run.log.
 *
 * Run from the repo root:
 *   npx tsx scripts/_probe-stocks-fmp.ts
 * Exit code: 0 clean, 1 a section aborted, 2 it stopped calling FMP (the daily
 * cap or a rejected key).
 */
import { config } from 'dotenv';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

config({ path: '.env.local' });
config({ path: '.env' });

const BASE = 'https://financialmodelingprep.com/stable';
const OUT_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'docs',
  'tmp',
  'stocks-research',
  'probe-out',
  'fmp',
);
const CALLS_LOG = join(OUT_DIR, 'calls.log');
mkdirSync(OUT_DIR, { recursive: true });

const REFETCH = process.argv.includes('--refetch');
const OFFLINE = process.argv.includes('--offline');

const SYMBOLS = ['AAPL', 'WMT', 'JPM', 'NVDA', 'MSFT', 'KO'] as const;
/** ADRs to try in order with one `profile` call each; the first covered one is probed fully. */
const ADR_CANDIDATES = ['TSM', 'NVO', 'BABA'] as const;
const STATEMENT_LIMIT = 40;
/** About 4.96 years back. How far Basic really reaches is the depth call below. */
const PRICES_FROM = '2022-01-01';
/** The one depth call: AAPL prices from here, to see where Basic's history ends. */
const PRICES_DEPTH_FROM = '2000-01-01';
const REQUEST_TIMEOUT_MS = 60_000;
const CALL_SPACING_MS = 150;

const apiKey = process.env.FMP_API_KEY;

// ── Output: every line is redacted, echoed and kept for run.log ───────────────

const SECRET_ENV_NAMES = ['FMP_API_KEY'];
const QUERY_SECRET = /\b(apikey|api_key|access_token|token)=[^&\s"']+/gi;

function redact(text: string): string {
  let out = text;
  for (const name of SECRET_ENV_NAMES) {
    const value = process.env[name];
    if (value && value.length >= 8) out = out.split(value).join('[redacted]');
  }
  return out.replace(QUERY_SECRET, '$1=[redacted]');
}

const printed: string[] = [];
function log(line = ''): void {
  const safe = redact(line);
  printed.push(safe);
  console.log(safe);
}

// ── Small helpers ─────────────────────────────────────────────────────────────

type Row = Record<string, unknown>;

function isRecord(v: unknown): v is Row {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.length > 300 ? `${text.slice(0, 300)}...` : text;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function bodyText(body: unknown): string {
  if (typeof body === 'string') return body;
  try {
    return JSON.stringify(body) ?? '';
  } catch {
    return String(body);
  }
}

function excerpt(body: unknown, max = 220): string {
  const text = bodyText(body).replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

/** The message of an error body such as `{"Error Message": "..."}`, else null. */
function errorMessageOf(body: unknown): string | null {
  if (!isRecord(body)) return null;
  for (const key of ['Error Message', 'error', 'Error', 'message']) {
    const value = body[key];
    if (typeof value === 'string') return value;
  }
  return null;
}

function str(v: unknown): string {
  if (v === undefined) return 'absent';
  if (typeof v === 'string') return v;
  return JSON.stringify(v);
}

function pick(row: Row | undefined, keys: readonly string[]): string {
  if (!row) return 'no record';
  return keys.map((k) => `${k}=${str(row[k])}`).join(' ');
}

function daysSince(value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number') return 'unknown';
  const ms = Date.parse(String(value));
  if (Number.isNaN(ms)) return 'unparseable';
  return `${Math.round((Date.now() - ms) / 86_400_000)} days ago`;
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}

// ── FMP calls: one file per response, cache-first ─────────────────────────────

interface Stored {
  name: string;
  /** The URL with the key redacted. */
  url: string;
  fetchedAt: string;
  status: number;
  /** The headers worth printing every time (limit, quota, content type). */
  headers: Record<string, string>;
  /** Every response header (a cookie's value omitted); absent on older files. */
  allHeaders?: Record<string, string>;
  /** Parsed JSON, else the response text, else the error text (status 0). */
  body: unknown;
}

interface Reply {
  name: string;
  url: string;
  /** Every response header seen on the network call, when the file has them. */
  allHeaders: Record<string, string> | null;
  /** HTTP status; 0 when no answer came (network error, or no call made). */
  status: number;
  body: unknown;
  source: 'network' | 'disk' | 'none';
  note: string;
  ok: boolean;
  /** The daily cap: a 429 or a "limit reach" body. */
  cap: boolean;
  /** Not on the Basic plan: a 402 or 403, or a body that says so. */
  blocked: boolean;
  /** FMP rejected the key itself (401 or "invalid api key"): no call can work. */
  rejected: boolean;
}

let networkCalls = 0;
/** Why the run stopped calling FMP (the daily cap, or a rejected key), else null. */
let stopReason: string | null = null;
let headersLogged = false;

/**
 * What an earlier run learned about the `limit` parameter. It lives in a file so
 * that a re-run (even one that must refetch) does not spend a call to learn it
 * again, and so that run.log can still print the refusal.
 */
interface LimitState {
  refused: boolean;
  refusal: string;
}
const STATE_FILE = join(OUT_DIR, 'state.json');

function loadLimitState(): LimitState {
  if (!existsSync(STATE_FILE)) return { refused: false, refusal: '' };
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8')) as LimitState;
  } catch {
    return { refused: false, refusal: '' };
  }
}

const limitState = loadLimitState();

function displayUrl(path: string, params: Record<string, string>): string {
  const query = new URLSearchParams(params).toString();
  return `${BASE}/${path}?${query}${query ? '&' : ''}apikey=[redacted]`;
}

function classify(
  status: number,
  body: unknown,
): Pick<Reply, 'ok' | 'cap' | 'blocked' | 'rejected'> {
  const text = bodyText(body);
  const message = errorMessageOf(body);
  const isMessage = message !== null || typeof body === 'string';
  const cap = status === 429 || (isMessage && /limit\s*reach/i.test(text));
  const rejected =
    status === 401 || (isMessage && /invalid api key/i.test(text));
  const failed = status < 200 || status >= 300 || message !== null;
  const blocked =
    failed &&
    !cap &&
    !rejected &&
    (status === 402 ||
      status === 403 ||
      /subscription|premium|special endpoint|upgrade/i.test(text));
  return { ok: !failed, cap, blocked, rejected };
}

function toReply(stored: Stored, source: Reply['source'], note = ''): Reply {
  return {
    name: stored.name,
    url: stored.url,
    allHeaders: stored.allHeaders ?? null,
    status: stored.status,
    body: stored.body,
    source,
    note,
    ...classify(stored.status, stored.body),
  };
}

function noReply(
  name: string,
  path: string,
  params: Record<string, string>,
  note: string,
): Reply {
  return {
    name,
    url: displayUrl(path, params),
    allHeaders: null,
    status: 0,
    body: null,
    source: 'none',
    note,
    ok: false,
    cap: false,
    blocked: false,
    rejected: false,
  };
}

function cachePath(name: string): string {
  return join(OUT_DIR, `${name}.json`);
}

function readStored(name: string): Stored | null {
  const file = cachePath(name);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Stored;
  } catch {
    return null;
  }
}

function everyHeader(headers: Headers): Record<string, string> {
  const all: Record<string, string> = {};
  headers.forEach((value, name) => {
    all[name] = /^(set-)?cookie$/i.test(name) ? '[omitted]' : value;
  });
  return all;
}

function interestingHeaders(headers: Headers): Record<string, string> {
  const kept: Record<string, string> = {};
  headers.forEach((value, name) => {
    if (/limit|remain|quota|retry|usage|rate|content-type|x-fmp/i.test(name)) {
      kept[name] = value;
    }
  });
  return kept;
}

async function callNetwork(
  name: string,
  path: string,
  params: Record<string, string>,
  key: string,
): Promise<Stored> {
  await sleep(CALL_SPACING_MS);
  const shown = displayUrl(path, params);
  const real = shown.replace(
    'apikey=[redacted]',
    `apikey=${encodeURIComponent(key)}`,
  );
  networkCalls += 1;
  const stored: Stored = {
    name,
    url: shown,
    fetchedAt: new Date().toISOString(),
    status: 0,
    headers: {},
    body: null,
  };
  try {
    const res = await fetch(real, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    stored.status = res.status;
    stored.headers = interestingHeaders(res.headers);
    stored.allHeaders = everyHeader(res.headers);
    try {
      stored.body = JSON.parse(text);
    } catch {
      stored.body = text;
    }
  } catch (err) {
    stored.body = errorText(err);
  }
  appendFileSync(
    CALLS_LOG,
    `${stored.fetchedAt} ${stored.status} ${name} ${shown}\n`,
  );
  return stored;
}

/** A 4xx that names the `limit` query parameter, as opposed to the daily cap. */
function refusesLimitParam(stored: Stored): boolean {
  const text = bodyText(stored.body);
  return (
    [400, 402, 403].includes(stored.status) &&
    /limit/i.test(text) &&
    !/limit\s*reach/i.test(text)
  );
}

/**
 * One response, from disk when its file exists and --refetch is off. `limited`
 * adds `limit=STATEMENT_LIMIT`; if Basic refuses that parameter the call is
 * repeated once without it, and later limited calls leave it off. That refusal
 * and every saved 402 stay put after a plan upgrade: delete state.json and run
 * with --refetch to ask again.
 */
async function getReply(
  name: string,
  path: string,
  params: Record<string, string>,
  limited = false,
): Promise<Reply> {
  const onDisk = REFETCH ? null : readStored(name);
  if (onDisk) return toReply(onDisk, 'disk');
  if (OFFLINE) {
    return noReply(name, path, params, 'not on disk and --offline is set');
  }
  if (stopReason) {
    return noReply(name, path, params, `stopped earlier: ${stopReason}`);
  }
  if (!apiKey) return noReply(name, path, params, 'FMP_API_KEY is not set');

  const useLimit = limited && !limitState.refused;
  let stored = await callNetwork(
    name,
    path,
    useLimit ? { ...params, limit: String(STATEMENT_LIMIT) } : params,
    apiKey,
  );
  let note = '';
  if (useLimit && refusesLimitParam(stored)) {
    limitState.refused = true;
    limitState.refusal = `limit=${STATEMENT_LIMIT} on ${name} -> ${stored.status}: ${bodyText(stored.body)}`;
    writeFileSync(STATE_FILE, redact(JSON.stringify(limitState, null, 2)));
    writeFileSync(
      cachePath(`${name}__limit-refused`),
      redact(JSON.stringify(stored, null, 2)),
    );
    note = `${limitState.refusal}; repeated without limit, and later calls leave it off`;
    stored = await callNetwork(name, path, params, apiKey);
  }
  const reply = toReply(stored, 'network', note);
  const mustStop = reply.cap || reply.rejected;
  if (mustStop) {
    const kind = reply.cap ? 'daily cap' : 'key rejected';
    stopReason = `${kind} (${stored.status}: ${excerpt(stored.body, 120)})`;
    log(`\nSTOPPED CALLING FMP: ${stopReason}`);
  }
  // A cap, a rejected key, a server error or no answer is not an answer to keep.
  if (!mustStop && stored.status > 0 && stored.status < 500) {
    writeFileSync(cachePath(name), redact(JSON.stringify(stored, null, 2)));
  }
  if (!headersLogged && Object.keys(stored.headers).length > 0) {
    headersLogged = true;
    log(
      `\nresponse headers of interest (first network reply): ${JSON.stringify(stored.headers)}`,
    );
  }
  return reply;
}

// ── The endpoints ─────────────────────────────────────────────────────────────

interface Endpoint {
  key: string;
  path: string;
  params: (symbol: string) => Record<string, string>;
  /** Send `limit=STATEMENT_LIMIT` (statements and enterprise values). */
  limited?: boolean;
  /** Print only the header fields of the first record, not all of it. */
  headerSample?: boolean;
}

const bySymbol = (symbol: string): Record<string, string> => ({ symbol });
const withPeriod =
  (period: string) =>
  (symbol: string): Record<string, string> => ({ symbol, period });

const SYMBOL_ENDPOINTS: readonly Endpoint[] = [
  { key: 'profile', path: 'profile', params: bySymbol },
  { key: 'sec-profile', path: 'sec-profile', params: bySymbol },
  {
    key: 'income-annual',
    path: 'income-statement',
    params: withPeriod('annual'),
    limited: true,
    headerSample: true,
  },
  {
    key: 'income-quarter',
    path: 'income-statement',
    params: withPeriod('quarter'),
    limited: true,
    headerSample: true,
  },
  {
    key: 'balance-annual',
    path: 'balance-sheet-statement',
    params: withPeriod('annual'),
    limited: true,
    headerSample: true,
  },
  {
    key: 'balance-quarter',
    path: 'balance-sheet-statement',
    params: withPeriod('quarter'),
    limited: true,
    headerSample: true,
  },
  {
    key: 'cashflow-annual',
    path: 'cash-flow-statement',
    params: withPeriod('annual'),
    limited: true,
    headerSample: true,
  },
  {
    key: 'cashflow-quarter',
    path: 'cash-flow-statement',
    params: withPeriod('quarter'),
    limited: true,
    headerSample: true,
  },
  { key: 'splits', path: 'splits', params: bySymbol },
  { key: 'dividends', path: 'dividends', params: bySymbol },
  { key: 'quote', path: 'quote', params: bySymbol },
  {
    key: 'prices',
    path: 'historical-price-eod/full',
    params: (symbol) => ({ symbol, from: PRICES_FROM }),
  },
  { key: 'earnings', path: 'earnings', params: bySymbol },
  { key: 'stock-peers', path: 'stock-peers', params: bySymbol },
  {
    key: 'historical-employee-count',
    path: 'historical-employee-count',
    params: bySymbol,
  },
  {
    key: 'enterprise-values-annual',
    path: 'enterprise-values',
    params: withPeriod('annual'),
    limited: true,
  },
  {
    key: 'enterprise-values-quarter',
    path: 'enterprise-values',
    params: withPeriod('quarter'),
    limited: true,
  },
  { key: 'shares-float', path: 'shares-float', params: bySymbol },
];

const GLOBAL_ENDPOINTS: ReadonlyArray<{
  key: string;
  path: string;
  params: Record<string, string>;
}> = [
  {
    key: 'company-screener',
    path: 'company-screener',
    params: { limit: '20' },
  },
  {
    key: 'financial-statement-symbol-list',
    path: 'financial-statement-symbol-list',
    params: {},
  },
  { key: 'treasury-rates', path: 'treasury-rates', params: {} },
];

const GLOBAL = '*';
const replies = new Map<string, Reply>();
const symbolsProbed: string[] = [];
let adrSymbol: string | null = null;

function replyOf(symbol: string, key: string): Reply | undefined {
  return replies.get(`${symbol}|${key}`);
}

/** The records of a reply: a 2xx array of objects, an object, or `historical`. */
function rowsOf(reply: Reply | undefined): Row[] {
  if (!reply?.ok) return [];
  const { body } = reply;
  if (Array.isArray(body)) return body.filter(isRecord);
  if (isRecord(body)) {
    const historical = body.historical;
    if (Array.isArray(historical)) return historical.filter(isRecord);
    return [body];
  }
  return [];
}

const rowsFor = (symbol: string, key: string): Row[] =>
  rowsOf(replyOf(symbol, key));

// ── Printing one endpoint ─────────────────────────────────────────────────────

const MAX_NAMES_SHOWN = 60;
const STATEMENT_HEADER = [
  'date',
  'symbol',
  'reportedCurrency',
  'cik',
  'filingDate',
  'acceptedDate',
  'fiscalYear',
  'period',
] as const;

function fieldCounts(
  rows: Row[],
  test: (value: unknown) => boolean,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    for (const [key, value] of Object.entries(row)) {
      if (test(value)) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

function countsText(counts: Map<string, number>, total: number): string {
  if (counts.size === 0) return 'none';
  const entries = [...counts.entries()];
  const shown = entries
    .slice(0, MAX_NAMES_SHOWN)
    .map(([key, n]) => `${key}(${n}/${total})`);
  if (entries.length > MAX_NAMES_SHOWN) {
    shown.push(`...+${entries.length - MAX_NAMES_SHOWN} more`);
  }
  return shown.join(', ');
}

function namesText(names: string[]): string {
  if (names.length === 0) return 'none';
  const shown = names.slice(0, MAX_NAMES_SHOWN);
  if (names.length > MAX_NAMES_SHOWN) {
    shown.push(`...+${names.length - MAX_NAMES_SHOWN} more`);
  }
  return shown.join(', ');
}

/** Keys that appear in some records but not in all of them. */
function patchyKeys(rows: Row[]): string[] {
  const seen = new Map<string, number>();
  for (const row of rows) {
    for (const key of Object.keys(row)) seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  return [...seen.entries()]
    .filter(([, n]) => n < rows.length)
    .map(([key, n]) => `${key}(${n}/${rows.length})`);
}

function topLevelText(body: unknown): string {
  if (Array.isArray(body)) return `Array, ${body.length} records`;
  if (isRecord(body)) return `Object, ${Object.keys(body).length} keys`;
  if (typeof body === 'string') return `string, ${body.length} chars`;
  return String(typeof body);
}

function describeReply(
  label: string,
  reply: Reply,
  headerSample = false,
): void {
  log(`\n-- ${label}`);
  log(`   GET ${reply.url}`);
  if (reply.note) log(`   note: ${reply.note}`);
  if (reply.source === 'none') {
    log(`   status: NOT FETCHED (${reply.note})`);
    return;
  }
  const via = reply.source === 'disk' ? 'from disk' : 'network';
  if (!reply.ok) {
    let kind = 'FAILED';
    if (reply.cap) kind = 'DAILY CAP HIT';
    else if (reply.rejected) kind = 'KEY REJECTED';
    else if (reply.blocked) kind = 'NOT ON BASIC';
    log(`   status: ${reply.status || 'no HTTP status'} ${kind} (${via})`);
    log(`   body: ${excerpt(reply.body)}`);
    return;
  }
  log(`   status: ${reply.status} ok (${via})`);
  log(`   top-level: ${topLevelText(reply.body)}`);
  const rows = rowsOf(reply);
  const first = rows[0];
  if (!first) {
    log(`   records: 0; body: ${excerpt(reply.body, 120)}`);
    return;
  }
  log(
    `   first record keys (${Object.keys(first).length}): ${Object.keys(first).join(', ')}`,
  );
  log(
    headerSample
      ? `   first record header: ${pick(first, STATEMENT_HEADER)}`
      : `   first record: ${excerpt(first, 700)}`,
  );
  const zeros = fieldCounts([first], (v) => v === 0);
  const nulls = fieldCounts([first], (v) => v === null);
  log(`   first record fields that are 0: ${namesText([...zeros.keys()])}`);
  log(`   first record fields that are null: ${namesText([...nulls.keys()])}`);
  if (rows.length > 1) {
    log(
      `   across all ${rows.length} records, null in: ${countsText(
        fieldCounts(rows, (v) => v === null),
        rows.length,
      )}`,
    );
    log(
      `   across all ${rows.length} records, 0 in: ${countsText(
        fieldCounts(rows, (v) => v === 0),
        rows.length,
      )}`,
    );
    const patchy = patchyKeys(rows);
    if (patchy.length > 0)
      log(`   keys missing from some records: ${namesText(patchy)}`);
    const dates = rows.map((r) => r.date).filter((d) => typeof d === 'string');
    if (dates.length > 1) {
      log(
        `   date range: ${String(dates[0])} (first record) .. ${String(dates.at(-1))} (last record)`,
      );
    }
  }
}

// ── Fetching ──────────────────────────────────────────────────────────────────

const PROFILE_ENDPOINT = SYMBOL_ENDPOINTS[0] as Endpoint;

async function fetchSymbolEndpoint(
  symbol: string,
  endpoint: Endpoint,
): Promise<void> {
  const params = endpoint.params(symbol);
  const reply = await getReply(
    `${symbol.toLowerCase()}__${endpoint.key}`,
    endpoint.path,
    params,
    endpoint.limited,
  );
  replies.set(`${symbol}|${endpoint.key}`, reply);
  describeReply(
    `${symbol} ${endpoint.path} (${endpoint.key})`,
    reply,
    endpoint.headerSample,
  );
  if (endpoint.key === 'stock-peers') {
    const peers = rowsOf(reply).map((r) => str(r.symbol));
    log(`   peer symbols (${peers.length}): ${peers.join(', ')}`);
  }
}

/** Try each candidate's `profile`; the first one whose `isAdr` is true is probed fully. */
async function chooseAdr(): Promise<void> {
  log('\n=== ADR coverage: one profile call per candidate ===');
  for (const candidate of ADR_CANDIDATES) {
    await fetchSymbolEndpoint(candidate, PROFILE_ENDPOINT);
    const profile = rowsFor(candidate, 'profile')[0];
    const flag = profile ? str(profile.isAdr) : 'no record';
    const reply = replyOf(candidate, 'profile');
    log(`   ${candidate}: status ${reply?.status ?? 0}, isAdr=${flag}`);
    if (profile?.isAdr === true) {
      adrSymbol = candidate;
      return;
    }
  }
  log('   no ADR candidate is covered by the Basic key');
}

/**
 * One extra call: how far back does Basic's price history reach? The same call
 * also prints every response header once, to settle whether FMP sends any rate
 * or quota header (the other calls keep only a filtered few).
 */
async function probePriceDepth(): Promise<void> {
  log(`\n=== Price history depth: AAPL from ${PRICES_DEPTH_FROM} ===`);
  const reply = await getReply(
    'aapl__prices-depth',
    'historical-price-eod/full',
    {
      symbol: 'AAPL',
      from: PRICES_DEPTH_FROM,
    },
  );
  replies.set('AAPL|prices-depth', reply);
  describeReply('AAPL historical-price-eod/full (prices-depth)', reply);
  const rows = rowsOf(reply);
  log(
    `   oldest date returned: ${str(rows.at(-1)?.date)}; newest: ${str(rows[0]?.date)}; records: ${rows.length}`,
  );
  if (!reply.allHeaders) {
    log('   no header dump: this response was saved before the dump existed');
    return;
  }
  const names = Object.keys(reply.allHeaders);
  log(`   all response header names (${names.length}): ${names.join(', ')}`);
  for (const [name, value] of Object.entries(reply.allHeaders)) {
    log(`   header ${name}: ${value}`);
  }
}

async function runFetch(): Promise<void> {
  await chooseAdr();
  const symbols: string[] = [...SYMBOLS];
  if (adrSymbol) symbols.push(adrSymbol);
  for (const symbol of symbols) {
    symbolsProbed.push(symbol);
    log(`\n=== ${symbol}: ${SYMBOL_ENDPOINTS.length} endpoints ===`);
    for (const endpoint of SYMBOL_ENDPOINTS) {
      await fetchSymbolEndpoint(symbol, endpoint);
    }
  }
  await probePriceDepth();
  log('\n=== Market-wide endpoints ===');
  for (const endpoint of GLOBAL_ENDPOINTS) {
    const reply = await getReply(
      `global__${endpoint.key}`,
      endpoint.path,
      endpoint.params,
    );
    replies.set(`${GLOBAL}|${endpoint.key}`, reply);
    describeReply(`${endpoint.path} (${endpoint.key})`, reply);
  }
}

// ── Analysis, redone from the replies on every run ────────────────────────────

const STATEMENTS = [
  { label: 'income-statement', prefix: 'income' },
  { label: 'balance-sheet-statement', prefix: 'balance' },
  { label: 'cash-flow-statement', prefix: 'cashflow' },
] as const;
const PERIODS = ['annual', 'quarter'] as const;
type Period = (typeof PERIODS)[number];

const statementKey = (
  prefix: (typeof STATEMENTS)[number]['prefix'],
  period: Period,
): string => `${prefix}-${period}`;

function statusCell(reply: Reply | undefined): string {
  if (!reply || reply.source === 'none') return '-';
  if (reply.ok) return `${reply.status}/${rowsOf(reply).length}`;
  if (reply.cap) return 'CAP';
  if (reply.rejected) return 'KEY';
  return String(reply.status || 'ERR');
}

function printPlanMatrix(): void {
  log('\n=== Plan coverage: status/record count per endpoint and symbol ===');
  log(
    '   cell: HTTP status and record count; 402 and 403 are "not on Basic"; - means not fetched',
  );
  const columns = [...symbolsProbed, GLOBAL];
  const keys = [
    ...SYMBOL_ENDPOINTS.map((e) => e.key),
    ...GLOBAL_ENDPOINTS.map((e) => e.key),
  ];
  log(
    `   ${pad('endpoint', 34)}${columns.map((c) => pad(c === GLOBAL ? 'market' : c, 9)).join('')}`,
  );
  for (const key of keys) {
    const cells = columns.map((c) => pad(statusCell(replyOf(c, key)), 9));
    log(`   ${pad(key, 34)}${cells.join('')}`);
  }

  const failures = new Map<string, string[]>();
  const blockedEndpoints = new Map<string, string[]>();
  const blockedSymbols = new Map<string, string[]>();
  for (const [id, reply] of replies) {
    if (reply.source === 'none' || reply.ok) continue;
    const [symbol = '', key = ''] = id.split('|');
    const group = `${reply.status || 'no status'}: ${excerpt(reply.body, 160)}`;
    failures.set(group, [...(failures.get(group) ?? []), `${symbol}:${key}`]);
    if (reply.blocked) {
      blockedEndpoints.set(key, [...(blockedEndpoints.get(key) ?? []), symbol]);
      blockedSymbols.set(symbol, [...(blockedSymbols.get(symbol) ?? []), key]);
    }
  }
  log('\n   distinct failure bodies:');
  if (failures.size === 0) log('   none');
  for (const [group, where] of failures) {
    log(`   ${where.length} x ${group}`);
    const more =
      where.length > 12 ? ' ...+' + (where.length - 12) + ' more' : '';
    log(`      at: ${where.slice(0, 12).join(' ')}${more}`);
  }
  log('\n   not on Basic, by endpoint (symbols refused):');
  if (blockedEndpoints.size === 0) log('   none');
  for (const [key, who] of blockedEndpoints) log(`   ${key}: ${who.join(' ')}`);
  log('\n   not on Basic, by symbol (endpoints refused):');
  if (blockedSymbols.size === 0) log('   none');
  for (const [symbol, what] of blockedSymbols) {
    log(`   ${symbol} (${what.length}): ${what.join(' ')}`);
  }
}

function printProfileAndQuote(): void {
  log('\n=== /profile and /quote ===');
  for (const symbol of symbolsProbed) {
    const profile = rowsFor(symbol, 'profile')[0];
    if (!profile) {
      log(
        `   ${symbol} profile: no record (${statusCell(replyOf(symbol, 'profile'))})`,
      );
    } else {
      const shareLike = Object.keys(profile).filter((k) =>
        /share|outstanding|float/i.test(k),
      );
      log(
        `   ${symbol} profile: carries cik=${'cik' in profile} (${str(profile.cik)}), ` +
          `${pick(profile, ['isAdr', 'currency', 'exchange', 'isEtf', 'isFund'])}; ` +
          `share-count-like keys: ${namesText(shareLike)}`,
      );
    }
    const quote = rowsFor(symbol, 'quote')[0];
    if (!quote) {
      log(
        `   ${symbol} quote: no record (${statusCell(replyOf(symbol, 'quote'))})`,
      );
      continue;
    }
    const change = Object.keys(quote).filter((k) => /^change/i.test(k));
    log(
      `   ${symbol} quote keys (${Object.keys(quote).length}): ${Object.keys(quote).join(', ')}`,
    );
    log(
      `   ${symbol} quote day-change fields: ${namesText(change)}; ${pick(quote, change)}`,
    );
  }
}

const B11_FIELDS = [
  'capitalExpenditure',
  'investmentsInPropertyPlantAndEquipment',
  'commonDividendsPaid',
  'preferredDividendsPaid',
  'netDividendsPaid',
  'commonStockRepurchased',
  'acquisitionsNet',
  'incomeTaxesPaid',
  'interestPaid',
  'netStockIssuance',
  'netDebtIssuance',
  'shortTermNetDebtIssuance',
  'longTermNetDebtIssuance',
  'changeInWorkingCapital',
  'netCashProvidedByOperatingActivities',
  'netCashProvidedByInvestingActivities',
  'netCashProvidedByFinancingActivities',
] as const;
/** Not in the catalog's list; printed beside it because B11 reads both. */
const B11_EXTRA = ['operatingCashFlow', 'freeCashFlow'] as const;

const SIGN_ORDER = ['+', '-', '0', 'null', 'absent', 'other'] as const;
type Sign = (typeof SIGN_ORDER)[number];

function signOf(row: Row, field: string): Sign {
  if (!(field in row)) return 'absent';
  const v = row[field];
  if (v === null) return 'null';
  if (typeof v !== 'number' || Number.isNaN(v)) return 'other';
  if (v > 0) return '+';
  return v < 0 ? '-' : '0';
}

function signCountsText(counts: Map<Sign, number>): string {
  const parts = SIGN_ORDER.filter((s) => counts.has(s)).map(
    (s) => `${s}:${counts.get(s)}`,
  );
  return parts.length > 0 ? parts.join(' ') : 'no records';
}

function printCashFlowSigns(): void {
  log('\n=== B11 cash-flow sign table (every record, annual and quarter) ===');
  log(
    '   signs: + positive, - negative, 0 zero, null null, absent key missing from the record',
  );
  log(
    "   per symbol: A=annual Q=quarter, set of signs seen across that symbol's records",
  );
  const fields: string[] = [...B11_FIELDS, ...B11_EXTRA];
  for (const field of fields) {
    const total = new Map<Period, Map<Sign, number>>();
    const perSymbol: string[] = [];
    const mixed: string[] = [];
    const nonzeroSigns = new Set<Sign>();
    for (const period of PERIODS) total.set(period, new Map());
    for (const symbol of symbolsProbed) {
      const parts: string[] = [];
      for (const period of PERIODS) {
        const rows = rowsFor(symbol, statementKey('cashflow', period));
        if (rows.length === 0) continue;
        const seen = new Set<Sign>();
        for (const row of rows) {
          const sign = signOf(row, field);
          seen.add(sign);
          const counts = total.get(period) as Map<Sign, number>;
          counts.set(sign, (counts.get(sign) ?? 0) + 1);
        }
        if (seen.has('+') && seen.has('-')) mixed.push(`${symbol}/${period}`);
        if (seen.has('+')) nonzeroSigns.add('+');
        if (seen.has('-')) nonzeroSigns.add('-');
        const label = period === 'annual' ? 'A' : 'Q';
        parts.push(
          `${label}[${SIGN_ORDER.filter((s) => seen.has(s)).join(',')}]`,
        );
      }
      if (parts.length > 0) perSymbol.push(`${symbol} ${parts.join(' ')}`);
    }
    const flags: string[] = [];
    if (mixed.length > 0)
      flags.push(`SIGN VARIES within a symbol: ${mixed.join(' ')}`);
    if (mixed.length === 0 && nonzeroSigns.size > 1) {
      flags.push('SIGN DIFFERS between symbols');
    }
    const extra = (B11_EXTRA as readonly string[]).includes(field)
      ? ' (extra)'
      : '';
    log(`   ${field}${extra}`);
    log(
      `      annual: ${signCountsText(total.get('annual') as Map<Sign, number>)} | quarter: ${signCountsText(total.get('quarter') as Map<Sign, number>)}`,
    );
    log(
      `      ${perSymbol.length > 0 ? perSymbol.join(' | ') : 'no cash-flow data fetched'}`,
    );
    log(
      `      flags: ${flags.length > 0 ? flags.join('; ') : 'one sign (zero and null aside)'}`,
    );
  }
}

function printPeriodLabels(): void {
  log(
    '\n=== Period labels, and whether a Q4 row sits on the fiscal-year end ===',
  );
  for (const symbol of symbolsProbed) {
    const secProfile = rowsFor(symbol, 'sec-profile')[0];
    log(
      `   ${symbol}: sec-profile ${pick(secProfile, ['fiscalYearEnd', 'isAdr'])}`,
    );
    for (const { label, prefix } of STATEMENTS) {
      const annual = rowsFor(symbol, statementKey(prefix, 'annual'));
      const quarterly = rowsFor(symbol, statementKey(prefix, 'quarter'));
      if (annual.length === 0 && quarterly.length === 0) {
        log(`   ${symbol} ${label}: no data`);
        continue;
      }
      const tally = (rows: Row[]): string => {
        const counts = new Map<string, number>();
        for (const row of rows) {
          const period = str(row.period);
          counts.set(period, (counts.get(period) ?? 0) + 1);
        }
        return (
          [...counts.entries()].map(([p, n]) => `${p}:${n}`).join(' ') || 'none'
        );
      };
      const q4 = quarterly.filter((r) => r.period === 'Q4');
      const annualDates = annual.map((r) => str(r.date));
      const annualDateSet = new Set(annualDates);
      const q4OnAnnual = q4.filter((r) => annualDateSet.has(str(r.date)));
      const q4Strays = q4
        .filter((r) => !annualDateSet.has(str(r.date)))
        .map((r) => str(r.date));
      // Annual years that the quarterly window covers: no older than its oldest row.
      const oldestQuarter = quarterly.at(-1)?.date;
      const q4Dates = new Set(q4.map((r) => str(r.date)));
      const covered = annualDates.filter(
        (d) => typeof oldestQuarter === 'string' && d >= oldestQuarter,
      );
      const coveredNoQ4 = covered.filter((d) => !q4Dates.has(d));
      log(
        `   ${symbol} ${label}: annual labels {${tally(annual)}}; quarterly labels {${tally(quarterly)}}`,
      );
      log(
        `      Q4 rows: ${q4.length}; Q4 rows dated on an annual (fiscal-year-end) date: ${q4OnAnnual.length} of ${q4.length}; ` +
          `annual dates inside the quarterly window: ${covered.length}, of which with no Q4 row on that date: ${coveredNoQ4.length}`,
      );
      if (coveredNoQ4.length > 0) {
        log(
          `      annual dates in the window with no Q4 row on the same date: ${coveredNoQ4.join(' ')}`,
        );
      }
      if (q4Strays.length > 0) {
        log(`      Q4 dates that are no annual date: ${q4Strays.join(' ')}`);
      }
      const latest = quarterly
        .slice(0, 5)
        .map((r) => `${str(r.date)} FY${str(r.fiscalYear)} ${str(r.period)}`);
      log(`      latest quarterly rows: ${latest.join(' | ') || 'none'}`);
    }
  }
}

const LEASE_FIELDS = [
  'capitalLeaseObligationsCurrent',
  'capitalLeaseObligationsNonCurrent',
] as const;

function printLeases(): void {
  log(
    '\n=== Lease figures on the balance sheet (for EDGAR comparison, Task 0.5) ===',
  );
  for (const symbol of ['AAPL', 'WMT']) {
    const first = rowsFor(symbol, 'balance-annual')[0];
    const others = first
      ? Object.keys(first).filter(
          (k) =>
            /lease/i.test(k) &&
            !(LEASE_FIELDS as readonly string[]).includes(k),
        )
      : [];
    log(
      `   ${symbol}: other lease-like balance-sheet keys: ${namesText(others)}`,
    );
    for (const period of PERIODS) {
      const rows = rowsFor(symbol, statementKey('balance', period));
      if (rows.length === 0) {
        log(`   ${symbol} ${period}: no balance-sheet data`);
        continue;
      }
      const limit = period === 'annual' ? 10 : 1;
      rows.slice(0, limit).forEach((row, i) => {
        log(
          `   ${symbol} ${period}${i === 0 ? ' (latest)' : ''}: ` +
            `${pick(row, ['date', 'fiscalYear', 'period', 'reportedCurrency', ...LEASE_FIELDS, ...others])}`,
        );
      });
    }
  }
}

const ZERO_FIELDS = [
  { field: 'shortTermInvestments', source: 'balance' },
  { field: 'longTermInvestments', source: 'balance' },
  { field: 'acquisitionsNet', source: 'cashflow' },
  { field: 'stockBasedCompensation', source: 'cashflow' },
] as const;

function printZeroRecords(): void {
  log(
    '\n=== Records where shortTermInvestments, longTermInvestments, acquisitionsNet or stockBasedCompensation is 0 ===',
  );
  log(
    '   each zero record is listed as date(cashAndShortTermInvestments|cashAndCashEquivalents), read from the balance sheet of the same date',
  );
  for (const symbol of symbolsProbed) {
    for (const period of PERIODS) {
      const balance = rowsFor(symbol, statementKey('balance', period));
      const cashByDate = new Map<string, string>();
      for (const row of balance) {
        cashByDate.set(
          str(row.date),
          `${str(row.cashAndShortTermInvestments)}|${str(row.cashAndCashEquivalents)}`,
        );
      }
      const noZeros: string[] = [];
      let recordCount = 0;
      for (const { field, source } of ZERO_FIELDS) {
        const rows = rowsFor(symbol, statementKey(source, period));
        recordCount = Math.max(recordCount, rows.length);
        if (rows.length === 0) continue;
        const zeros = rows.filter((r) => r[field] === 0);
        if (zeros.length === 0) {
          noZeros.push(field);
          continue;
        }
        const listed = zeros.map(
          (r) =>
            `${str(r.date)}(${cashByDate.get(str(r.date)) ?? 'no balance row'})`,
        );
        log(
          `   ${symbol} ${period} ${field}: ${zeros.length} of ${rows.length} records are 0: ${listed.join(' ')}`,
        );
        const firstZero = zeros[0];
        if (firstZero) {
          const date = str(firstZero.date);
          const cashRow = balance.find((r) => str(r.date) === date);
          log(
            `      first zero record: ${pick(firstZero, ['date', 'fiscalYear', 'period'])}; ` +
              `${pick(cashRow, ['cashAndShortTermInvestments', 'cashAndCashEquivalents'])}`,
          );
        }
      }
      if (recordCount === 0) {
        log(`   ${symbol} ${period}: no statement data`);
      } else if (noZeros.length > 0) {
        log(
          `   ${symbol} ${period}: no zero records (of ${recordCount}) for ${noZeros.join(', ')}`,
        );
      }
    }
  }
}

function printBank(): void {
  log('\n=== JPM: what FMP fills in for a bank (Task 12 marks these na) ===');
  for (const period of PERIODS) {
    const income = rowsFor('JPM', statementKey('income', period))[0];
    const balance = rowsFor('JPM', statementKey('balance', period))[0];
    log(
      `   JPM latest ${period} income: ${pick(income, ['date', 'fiscalYear', 'period', 'revenue', 'costOfRevenue', 'grossProfit', 'operatingIncome'])}`,
    );
    log(
      `   JPM latest ${period} balance: ${pick(balance, ['date', 'fiscalYear', 'period', 'totalCurrentAssets', 'totalCurrentLiabilities'])}`,
    );
  }
}

function printShares(): void {
  log(
    '\n=== Share counts: shares-float, enterprise-values numberOfShares, weighted shares ===',
  );
  for (const symbol of symbolsProbed) {
    const float = rowsFor(symbol, 'shares-float')[0];
    if (float) {
      log(
        `   ${symbol} shares-float: ${pick(float, ['date', 'outstandingShares', 'floatShares', 'freeFloat', 'source'])}; date is ${daysSince(float.date)}`,
      );
    } else {
      log(
        `   ${symbol} shares-float: no record (${statusCell(replyOf(symbol, 'shares-float'))})`,
      );
    }
    for (const period of PERIODS) {
      const ev = rowsFor(symbol, `enterprise-values-${period}`);
      const income = rowsFor(symbol, statementKey('income', period));
      const weighted = new Map(
        income.map((r) => [
          str(r.date),
          `${str(r.weightedAverageShsOut)}/${str(r.weightedAverageShsOutDil)}`,
        ]),
      );
      const shown = ev
        .slice(0, 4)
        .map(
          (r) =>
            `${str(r.date)} numberOfShares=${str(r.numberOfShares)} (income weighted basic/diluted ${weighted.get(str(r.date)) ?? 'no income row'})`,
        );
      const evKey = `enterprise-values-${period}`;
      const evText =
        shown.join(' | ') ||
        'no records (' + statusCell(replyOf(symbol, evKey)) + ')';
      log(`   ${symbol} enterprise-values ${period}: ${evText}`);
    }
  }
  const nvdaFloat = rowsFor('NVDA', 'shares-float')[0];
  const splits = rowsFor('NVDA', 'splits');
  log(`\n   NVDA shares-float record: ${excerpt(nvdaFloat, 600)}`);
  log(
    `   NVDA shares-float date field: ${str(nvdaFloat?.date)} (${daysSince(nvdaFloat?.date)})`,
  );
  log(
    `   NVDA splits (newest first): ${
      splits
        .slice(0, 3)
        .map((s) => pick(s, ['date', 'numerator', 'denominator', 'splitType']))
        .join(' | ') || 'none'
    }`,
  );
  const splitDate = Date.parse(str(splits[0]?.date));
  const floatDate = Date.parse(str(nvdaFloat?.date));
  if (!Number.isNaN(splitDate) && !Number.isNaN(floatDate)) {
    log(
      `   NVDA shares-float date is ${floatDate > splitDate ? 'AFTER' : 'BEFORE'} its latest split`,
    );
  }
  // Are old share counts restated for a later split? List the ones dated before it.
  for (const period of PERIODS) {
    const before = rowsFor('NVDA', `enterprise-values-${period}`).filter(
      (r) => Date.parse(str(r.date)) < splitDate,
    );
    const beforeText = before
      .map((r) => pick(r, ['date', 'numberOfShares']))
      .join(' | ');
    log(
      `   NVDA enterprise-values ${period} rows dated before the latest split: ${beforeText || 'none in the window'}`,
    );
  }
}

function printNullFields(): void {
  log('\n=== Statement fields that are null in any record ===');
  for (const { label, prefix } of STATEMENTS) {
    const byField = new Map<string, string[]>();
    for (const symbol of symbolsProbed) {
      for (const period of PERIODS) {
        const rows = rowsFor(symbol, statementKey(prefix, period));
        for (const [field, n] of fieldCounts(rows, (v) => v === null)) {
          byField.set(field, [
            ...(byField.get(field) ?? []),
            `${symbol} ${period} ${n}/${rows.length}`,
          ]);
        }
      }
    }
    log(`   ${label}: ${byField.size} fields are null somewhere`);
    for (const [field, where] of byField)
      log(`      ${field}: ${where.join(', ')}`);
  }
}

function printAdr(): void {
  log('\n=== ADR ===');
  if (!adrSymbol) {
    log(
      `   no ADR was covered (candidates tried: ${ADR_CANDIDATES.join(', ')})`,
    );
    return;
  }
  const profile = rowsFor(adrSymbol, 'profile')[0];
  const secProfile = rowsFor(adrSymbol, 'sec-profile')[0];
  const quote = rowsFor(adrSymbol, 'quote')[0];
  const income = rowsFor(adrSymbol, statementKey('income', 'annual'))[0];
  const ev = rowsFor(adrSymbol, 'enterprise-values-annual')[0];
  const entry = rowsFor(GLOBAL, 'financial-statement-symbol-list').find(
    (r) => r.symbol === adrSymbol,
  );
  log(
    `   ${adrSymbol} covered. profile: ${pick(profile, ['companyName', 'isAdr', 'currency', 'exchange', 'country', 'cik', 'price', 'marketCap'])}`,
  );
  log(
    `   ${adrSymbol} sec-profile: ${pick(secProfile, ['exchange', 'country', 'fiscalYearEnd', 'isAdr', 'priceCurrency'])}`,
  );
  log(
    `   ${adrSymbol} quote: ${pick(quote, ['price', 'marketCap', 'exchange'])}`,
  );
  log(
    `   ${adrSymbol} latest annual income: ${pick(income, ['date', 'fiscalYear', 'reportedCurrency', 'revenue', 'netIncome', 'eps', 'epsDiluted', 'weightedAverageShsOut', 'weightedAverageShsOutDil'])}`,
  );
  const netIncome = Number(income?.netIncome);
  const diluted = Number(income?.weightedAverageShsOutDil);
  if (Number.isFinite(netIncome) && Number.isFinite(diluted) && diluted > 0) {
    log(
      `   ${adrSymbol} netIncome / weightedAverageShsOutDil = ${(netIncome / diluted).toFixed(2)} (epsDiluted is ${str(income?.epsDiluted)})`,
    );
  }
  log(
    `   ${adrSymbol} latest annual enterprise-values: ${pick(ev, ['date', 'stockPrice', 'numberOfShares', 'marketCapitalization', 'enterpriseValue'])}`,
  );
  log(
    `   ${adrSymbol} financial-statement-symbol-list entry: ${entry ? pick(entry, ['tradingCurrency', 'reportingCurrency']) : 'not in the fetched list'}`,
  );
}

function printSymbolList(): void {
  log(
    '\n=== financial-statement-symbol-list membership of the probed symbols ===',
  );
  const rows = rowsFor(GLOBAL, 'financial-statement-symbol-list');
  if (rows.length === 0) {
    log(
      `   no list (${statusCell(replyOf(GLOBAL, 'financial-statement-symbol-list'))})`,
    );
    return;
  }
  log(`   ${rows.length} symbols in the list`);
  for (const symbol of symbolsProbed) {
    const entry = rows.find((r) => r.symbol === symbol);
    log(
      `   ${symbol}: ${entry ? pick(entry, ['companyName', 'tradingCurrency', 'reportingCurrency']) : 'not in the list'}`,
    );
  }
}

function printCallSummary(): void {
  log('\n=== Calls ===');
  log(`   network calls this run: ${networkCalls}`);
  if (existsSync(CALLS_LOG)) {
    const lines = readFileSync(CALLS_LOG, 'utf8').split('\n').filter(Boolean);
    const today = new Date().toISOString().slice(0, 10);
    const todays = lines.filter((l) => l.startsWith(today)).length;
    log(
      `   calls.log: ${lines.length} calls in all, ${todays} dated ${today} (UTC)`,
    );
  }
  log(`   stopped calling FMP: ${stopReason ?? 'no'}`);
  const limitText = limitState.refused
    ? 'refused on Basic, left off: ' + limitState.refusal
    : 'limit=' + STATEMENT_LIMIT + ' accepted or not needed';
  log(`   statement limit parameter: ${limitText}`);
  log(`   ADR covered: ${adrSymbol ?? 'none'}`);
  log(`   symbols probed: ${symbolsProbed.join(' ')}`);
}

// ── Main ──────────────────────────────────────────────────────────────────────

log(`Stocks view Phase 0 probe: FMP Basic key, ${new Date().toISOString()}`);
log(`output dir: ${OUT_DIR}`);
log(
  `mode: ${OFFLINE ? 'offline (disk only)' : REFETCH ? 'refetch (network for every call)' : 'cache-first (network only for files missing on disk)'}`,
);
log(`FMP_API_KEY: ${apiKey ? 'set' : 'NOT set'}`);
if (limitState.refused) {
  log(`limit parameter, learned earlier: ${limitState.refusal}`);
}

// Each section has its own try/catch, so a throw in one (a failed write of a
// raw response, say) cannot skip the others. A throw in any sets exit code 1.
let exitCode = 0;
async function section(
  name: string,
  work: () => void | Promise<void>,
): Promise<void> {
  try {
    await work();
  } catch (err) {
    exitCode = 1;
    log(`\n${name} SECTION ABORTED: ${errorText(err)}`);
  }
}

await section('FETCH', runFetch);
await section('PLAN COVERAGE', printPlanMatrix);
await section('PROFILE AND QUOTE', printProfileAndQuote);
await section('CASH-FLOW SIGNS', printCashFlowSigns);
await section('PERIOD LABELS', printPeriodLabels);
await section('LEASES', printLeases);
await section('ZERO RECORDS', printZeroRecords);
await section('BANK', printBank);
await section('SHARES', printShares);
await section('NULL FIELDS', printNullFields);
await section('SYMBOL LIST', printSymbolList);
await section('ADR', printAdr);
await section('CALLS', printCallSummary);

if (stopReason && exitCode === 0) exitCode = 2;
writeFileSync(join(OUT_DIR, 'run.log'), `${printed.join('\n')}\n`);
console.log(`\nrun log: ${join(OUT_DIR, 'run.log')}`);
process.exit(exitCode);
