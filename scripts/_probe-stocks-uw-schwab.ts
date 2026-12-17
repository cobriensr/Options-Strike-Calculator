/**
 * Phase 0 probe for the Stocks view: what Unusual Whales REST and Schwab market
 * data return for the per-stock lookups Phase 1 will build on.
 *
 * Read-only. Every call is a GET through `uwFetch` or `schwabFetch`, so the
 * shared caps apply. One extra plain fetch reads only the `x-uw-*` usage
 * headers, because `uwFetch` returns no headers. `uwFetch`'s limiter writes
 * short-lived counter keys to Upstash and `schwabFetch` may refresh the Schwab
 * token in the same store, as the live app does. Nothing touches a database.
 *
 * Prints status codes, counts and field names, never a key or token. Raw
 * responses go to docs/tmp/stocks-research/probe-out/uw-schwab/ (gitignored),
 * and the printed output is saved there as run.log.
 *
 * Run once from the repo root, after the 15:00 CT close:
 *   npx tsx scripts/_probe-stocks-uw-schwab.ts
 */
import { config } from 'dotenv';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

config({ path: '.env.local' });
config({ path: '.env' });

// The Upstash clients read env when their module loads, so import after config().
const { uwFetch, UwHttpError } = await import('../api/_lib/uw-fetch.js');
const { schwabFetch } = await import('../api/_lib/schwab-fetch.js');
const { UW_BASE } = await import('../api/_lib/constants.js');

const TICKER = 'AAPL';
const OUT_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'docs',
  'tmp',
  'stocks-research',
  'probe-out',
  'uw-schwab',
);
mkdirSync(OUT_DIR, { recursive: true });

// ── Output: every line is redacted, echoed and kept for run.log ───────────────

const SECRET_ENV_NAMES = [
  'UW_API_KEY',
  'SCHWAB_CLIENT_ID',
  'SCHWAB_CLIENT_SECRET',
  'KV_REST_API_TOKEN',
  'KV_REST_API_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'UPSTASH_REDIS_REST_URL',
  'CRON_SECRET',
];
const QUERY_SECRET =
  /\b(apikey|api_key|access_token|refresh_token|token)=[^&\s"']+/gi;
const BEARER = /\bBearer\s+[\w.~+/=-]+/gi;
const AUTH_HEADER = /\bAuthorization:\s*[^\n]*/gi;

function redact(text: string): string {
  let out = text;
  for (const name of SECRET_ENV_NAMES) {
    const value = process.env[name];
    if (value && value.length >= 8) out = out.split(value).join('[redacted]');
  }
  return out
    .replace(QUERY_SECRET, '$1=[redacted]')
    .replace(BEARER, 'Bearer [redacted]')
    .replace(AUTH_HEADER, 'Authorization: [redacted]');
}

const printed: string[] = [];
function log(line = ''): void {
  const safe = redact(line);
  printed.push(safe);
  console.log(safe);
}

// ── Shape helpers ─────────────────────────────────────────────────────────────

const MAX_DEPTH = 4;
const MAX_KEYS_SHOWN = 40;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** One example row for an array: the first non-null value seen for each key. */
function mergeRows(rows: unknown[]): unknown {
  const objects = rows.filter(isRecord);
  if (objects.length === 0) return rows.find((r) => r != null) ?? null;
  const merged: Record<string, unknown> = {};
  for (const row of objects) {
    for (const [key, value] of Object.entries(row)) {
      if (merged[key] == null) merged[key] = value;
    }
  }
  return merged;
}

/** Field names and types of a JSON value, e.g. `{data: Array(3)<{a: string}>}`. */
function shape(v: unknown, depth = 0): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) {
    if (v.length === 0) return 'Array(0)';
    if (depth >= MAX_DEPTH) return `Array(${v.length})`;
    return `Array(${v.length})<${shape(mergeRows(v), depth + 1)}>`;
  }
  if (isRecord(v)) {
    const entries = Object.entries(v);
    if (depth >= MAX_DEPTH) return `{${entries.length} keys}`;
    const shown = entries
      .slice(0, MAX_KEYS_SHOWN)
      .map(([key, value]) => `${key}: ${shape(value, depth + 1)}`);
    if (entries.length > MAX_KEYS_SHOWN) {
      shown.push(`...+${entries.length - MAX_KEYS_SHOWN} more keys`);
    }
    return `{${shown.join(', ')}}`;
  }
  return typeof v;
}

function sizeOf(v: unknown): string {
  const bytes = Buffer.byteLength(JSON.stringify(v));
  return `${bytes} bytes (${(bytes / 1_000_000).toFixed(2)} MB)`;
}

function slug(text: string): string {
  return text
    .replace(/^\//, '')
    .replace(/[^\w-]+/g, '_')
    .replace(/^_|_$/g, '')
    .toLowerCase();
}

function saveRaw(file: string, value: unknown): string {
  const name = `${file}.json`;
  writeFileSync(join(OUT_DIR, name), JSON.stringify(value, null, 2));
  return name;
}

function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.length > 300 ? `${text.slice(0, 300)}...` : text;
}

function dataCount(body: Record<string, unknown> | null): string {
  const data = body?.data;
  if (Array.isArray(data)) return `${data.length} rows`;
  if (isRecord(data)) return `object with ${Object.keys(data).length} keys`;
  if (data === undefined) return 'no "data" key';
  return typeof data;
}

// ── Unusual Whales ────────────────────────────────────────────────────────────

type UwOutcome =
  | { ok: true; body: Record<string, unknown> | null; ms: number }
  | { ok: false; status: string; error: string; ms: number };

/** One `uwFetch` call that returns the whole body, never throws. */
async function uwCall(apiKey: string, path: string): Promise<UwOutcome> {
  const started = Date.now();
  try {
    const rows = await uwFetch<Record<string, unknown>>(
      apiKey,
      path,
      (body) => [body],
    );
    return { ok: true, body: rows[0] ?? null, ms: Date.now() - started };
  } catch (err) {
    return {
      ok: false,
      status:
        err instanceof UwHttpError ? String(err.status) : 'no HTTP status',
      error: errorText(err),
      ms: Date.now() - started,
    };
  }
}

function printUw(label: string, path: string, outcome: UwOutcome): void {
  log(`\n-- UW ${label}  GET ${path}`);
  if (!outcome.ok) {
    log(`   status: FAILED, HTTP ${outcome.status} (${outcome.ms} ms)`);
    log(`   error: ${outcome.error}`);
    return;
  }
  const { body } = outcome;
  log(`   status: ok, 2xx (${outcome.ms} ms)`);
  if (body == null) {
    log('   body: empty');
    return;
  }
  log(`   top-level keys: ${Object.keys(body).join(', ')}`);
  log(`   data: ${dataCount(body)}`);
  log(`   shape: ${shape(body)}`);
  log(`   size: ${sizeOf(body)}`);
  const rawFile = saveRaw(`uw-${slug(path)}`, body);
  log(`   raw: ${rawFile}`);
}

const UW_LOOKUPS: readonly string[] = [
  `/shorts/${TICKER}/interest-float/v2`,
  `/shorts/${TICKER}/data`,
  `/etfs/${TICKER}/exposure`,
  `/shorts/${TICKER}/volume-and-ratio`,
  `/stock/${TICKER}/options-volume`,
  `/option-trades/flow-alerts?ticker_symbol=${TICKER}`,
  `/congress/recent-trades?ticker=${TICKER}`,
  `/stock/${TICKER}/interpolated-iv`,
  `/stock/${TICKER}/volatility/term-structure`,
  `/stock/${TICKER}/volatility/context`,
  `/stock/${TICKER}/option-contracts`,
  `/seasonality/${TICKER}/monthly`,
  `/seasonality/${TICKER}/year-month`,
];

// UW's docs index lists "Optionable Tickers" under the option-trade tag.
const OPTIONABLE_PATH = '/option-trades/optionable-tickers';

/** The BRK-B forms to try on UW. A raw slash adds a path segment; %2F does not. */
const BRK_B_FORMS: readonly string[] = ['BRK/B', 'BRK%2FB', 'BRK.B', 'BRK-B'];
const BRK_B_ENDPOINTS: ReadonlyArray<(t: string) => string> = [
  (t) => `/stock/${t}/options-volume`,
  (t) => `/shorts/${t}/interest-float/v2`,
];

async function probeUsageHeaders(apiKey: string): Promise<void> {
  const path = `/stock/${TICKER}/options-volume`;
  log(`\n-- UW usage headers  GET ${path} (one plain fetch, headers only)`);
  try {
    const res = await fetch(`${UW_BASE}${path}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(15_000),
    });
    await res.body?.cancel();
    log(`   status: ${res.status}`);
    let seen = 0;
    res.headers.forEach((value, name) => {
      if (name.toLowerCase().startsWith('x-uw-')) {
        seen += 1;
        log(`   ${name}: ${value}`);
      }
    });
    if (seen === 0) log('   no x-uw-* headers on this response');
  } catch (err) {
    log(`   FAILED: ${errorText(err)}`);
  }
}

async function runUw(apiKey: string): Promise<void> {
  log(`\n=== Unusual Whales: ${UW_LOOKUPS.length} lookups for ${TICKER} ===`);
  for (const path of UW_LOOKUPS) {
    printUw(path.split('?')[0] ?? path, path, await uwCall(apiKey, path));
  }

  await probeUsageHeaders(apiKey);

  log('\n=== Unusual Whales: optionable underlyings ===');
  const optionable = await uwCall(apiKey, OPTIONABLE_PATH);
  printUw('optionable tickers', OPTIONABLE_PATH, optionable);
  const optionableRows = optionable.ok ? optionable.body?.data : undefined;
  if (Array.isArray(optionableRows)) {
    log(`   first 5: ${JSON.stringify(optionableRows.slice(0, 5))}`);
    log(`   last 5: ${JSON.stringify(optionableRows.slice(-5))}`);
  }

  log('\n=== Unusual Whales: BRK-B symbol forms ===');
  const worked: string[] = [];
  for (const endpoint of BRK_B_ENDPOINTS) {
    for (const form of BRK_B_FORMS) {
      const path = endpoint(form);
      const outcome = await uwCall(apiKey, path);
      if (!outcome.ok) {
        log(`   ${path} -> HTTP ${outcome.status}: ${outcome.error}`);
        continue;
      }
      const count = dataCount(outcome.body);
      log(`   ${path} -> ok, ${count}`);
      saveRaw(`uw-brkb-${slug(path)}`, outcome.body);
      const data = outcome.body?.data;
      const hasData = Array.isArray(data)
        ? data.length > 0
        : isRecord(data) && Object.keys(data).length > 0;
      if (hasData) worked.push(path);
    }
  }
  log(`   forms that answered 2xx with data: ${worked.join(' | ') || 'none'}`);
}

// ── Schwab ────────────────────────────────────────────────────────────────────

const QUOTES_PATH =
  '/quotes?symbols=BRK/B,BRK.B,BRK-B,BF/B,BF.B,BF-B&fields=quote';

function addDays(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

async function runSchwabQuotes(): Promise<void> {
  log(`\n-- Schwab quotes  GET ${QUOTES_PATH}`);
  const started = Date.now();
  const result = await schwabFetch<Record<string, unknown>>(QUOTES_PATH);
  const ms = Date.now() - started;
  if (!result.ok) {
    log(`   status: FAILED, HTTP ${result.status}, ${result.code} (${ms} ms)`);
    log(`   error: ${errorText(result.error)}`);
    return;
  }
  log(`   status: ok (${ms} ms)`);
  const body = result.data;
  const returned = Object.keys(body).filter((key) => key !== 'errors');
  log(`   top-level keys: ${Object.keys(body).join(', ')}`);
  log(`   symbols that came back (${returned.length}): ${returned.join(', ')}`);
  for (const key of returned) {
    const entry = body[key];
    if (!isRecord(entry)) {
      log(`   ${key}: ${shape(entry)}`);
      continue;
    }
    const quote = isRecord(entry.quote) ? entry.quote : null;
    log(
      `   ${key}: symbol=${String(entry.symbol)} assetMainType=${String(entry.assetMainType)}` +
        ` quote keys=${quote ? Object.keys(quote).length : 0}` +
        ` lastPrice=${typeof quote?.lastPrice}` +
        ` securityStatus=${String(quote?.securityStatus)}`,
    );
  }
  log(`   under errors: ${JSON.stringify(body.errors ?? null)}`);
  log(`   raw: ${saveRaw('schwab-quotes-brk-bf', body)}`);
}

async function runSchwabChains(): Promise<void> {
  const path =
    `/chains?symbol=${TICKER}&contractType=ALL` +
    `&fromDate=${addDays(7)}&toDate=${addDays(120)}&strikeCount=20`;
  log(`\n-- Schwab chains  GET ${path}`);
  const started = Date.now();
  const result = await schwabFetch<Record<string, unknown>>(path);
  const ms = Date.now() - started;
  if (!result.ok) {
    log(`   status: FAILED, HTTP ${result.status}, ${result.code} (${ms} ms)`);
    log(`   error: ${errorText(result.error)}`);
    return;
  }
  log(`   status: ok (${ms} ms)`);
  const body = result.data;
  log(`   response size: ${sizeOf(body)}`);
  log(`   top-level keys: ${Object.keys(body).join(', ')}`);
  for (const [key, value] of Object.entries(body)) {
    if (value === null || typeof value !== 'object') {
      log(`   ${key} = ${JSON.stringify(value)}`);
    }
  }
  for (const mapKey of ['callExpDateMap', 'putExpDateMap']) {
    const map = body[mapKey];
    if (!isRecord(map)) {
      log(`   ${mapKey}: absent`);
      continue;
    }
    let strikes = 0;
    let contracts = 0;
    let example: unknown;
    for (const byStrike of Object.values(map)) {
      if (!isRecord(byStrike)) continue;
      strikes += Object.keys(byStrike).length;
      for (const list of Object.values(byStrike)) {
        if (!Array.isArray(list)) continue;
        contracts += list.length;
        example ??= list[0];
      }
    }
    log(
      `   ${mapKey}: ${Object.keys(map).length} expiries, ${strikes} strikes, ${contracts} contracts`,
    );
    log(`   ${mapKey} expiry keys: ${Object.keys(map).join(', ')}`);
    log(`   ${mapKey} contract fields: ${shape(example)}`);
  }
  if (isRecord(body.underlying)) {
    log(`   underlying fields: ${shape(body.underlying)}`);
  }
  const rawFile = saveRaw(`schwab-chains-${TICKER.toLowerCase()}`, body);
  log(`   raw: ${rawFile}`);
}

async function runSchwab(): Promise<void> {
  log('\n=== Schwab market data ===');
  await runSchwabQuotes();
  await runSchwabChains();
}

// ── Main ──────────────────────────────────────────────────────────────────────

log(`Stocks view Phase 0 probe: UW + Schwab, ${new Date().toISOString()}`);
log(`output dir: ${OUT_DIR}`);

// Each section has its own try/catch, so a throw in one (a failed write of a
// raw response, say) cannot skip the other. A throw in either sets exit code 1.
let exitCode = 0;

const apiKey = process.env.UW_API_KEY;
if (apiKey) {
  try {
    await runUw(apiKey);
  } catch (err) {
    exitCode = 1;
    log(`\nUW SECTION ABORTED: ${errorText(err)}`);
  }
} else {
  log('\nUW_API_KEY is not set: skipping the Unusual Whales section');
}

try {
  await runSchwab();
} catch (err) {
  exitCode = 1;
  log(`\nSCHWAB SECTION ABORTED: ${errorText(err)}`);
}

writeFileSync(join(OUT_DIR, 'run.log'), `${printed.join('\n')}\n`);
console.log(`\nrun log: ${join(OUT_DIR, 'run.log')}`);
process.exit(exitCode);
