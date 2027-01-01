/**
 * Phase 1a probe for the Stocks view, SEC debt (plan Task 6c; spec decision
 * 55): which debt and lease tags each surveyed company files in EDGAR, how the
 * tags nest, and what total debt (B4) every tag route builds from them, so the
 * tag order can be set from data. It decides nothing. It makes no FMP call: the
 * FMP side comes from Task 6b's saved free-key bodies in
 * probe-out/universe-basic/fmp/. Results go in the design spec's "As found,
 * Phase 1a: SEC debt".
 *
 * Requests. One `companyfacts` request per CIK and the `frames` requests for the
 * two samples are raw GETs (the client has no function for them); each filer's
 * SIC and forms come from the client's `getSubmissionsProjection`. Every
 * request takes a slot from `acquireEdgarSlot()` first and carries `User-Agent`
 * from SEC_USER_AGENT. `globalThis.fetch` is wrapped for data.sec.gov only: it
 * times each request, counts its decoded bytes and keeps every 200 and 404
 * answer on disk under probe-out/sec-debt/raw/ (the body gzipped, beside a
 * .meta.json with the status, the time and the bytes of the first fetch). A
 * re-run reads from there and asks SEC only for what isn't kept, so a fix
 * re-runs from disk. A body that holds a redacted value is never kept, and
 * neither is a frame whose quarter is still filling (FRAME_SETTLE_DAYS). A
 * quarter still running, by the UTC date, isn't requested at all.
 *
 * No write to production Redis (ruling R9). `.env.local` and `.env` are loaded,
 * then the four Redis variables and SENTRY_DSN are deleted BEFORE anything from
 * api/ is imported (static imports hoist, so the api/ modules are imported
 * dynamically below). The limiter then runs its per-instance fallback (4 a
 * second, under SEC's 10 and the plan's 8) and the client's caches fail soft (a
 * warn, which LOG_LEVEL=error hides).
 *
 * Secrets. SEC_USER_AGENT is the owner's name and email: it goes only into the
 * request header. It, FMP_API_KEY and every other value the env files hold are
 * never printed, logged or written: every printed line (run.log included) and
 * every saved file passes through redact(), which replaces each such value by
 * value. With SEC_USER_AGENT unset the script exits before any request. A 403
 * or 429 stops all further requests for the run.
 *
 * Where it runs (ruling R23). The worktree has no `.env.local`, so run it from
 * the MAIN checkout's directory, pointing at the worktree's script:
 *   cd F:/dev/strike-calculator
 *   npx tsx .worktrees/stocks-6c/scripts/_probe-stocks-sec-debt.ts
 * Paths are relative to the working directory, not to this file. `--only=WMT,T`
 * runs just those labels, with no samples, and writes to sec-debt-partial/
 * (the raw cache stays shared).
 *
 * Tolerances. Every nesting check is judged twice: within $1M ("1M") and within
 * Task 13b's FILING_TOLERANCE ("FT": a difference is more than 1% of the larger
 * value and more than $1M). The routes are built on the FT verdicts; where the
 * 1M verdicts would change a route's total, the end is listed.
 *
 * Saved (relative to probe-out/sec-debt/):
 *   run.log          the printed output
 *   inventory.json   per filer: ends, tag inventory, switches, every pattern tag's facts at each end (both readings)
 *   routes.json      per filer and end: lease figure, nesting checks, every route (both readings, both tolerances)
 *   summary.json     samples, stop, history, FMP comparison, lag, XOM and BLK, request cost, the 6a cross-check
 *   requests.json    every data.sec.gov request: path, caller, status, ms, bytes, from the disk cache or not
 *   raw/             the SEC bodies (gzipped) and their .meta.json
 * Exit code: 0 clean, 1 a section aborted, 2 it stopped calling SEC (403 or 429).
 */
import { config } from 'dotenv';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

import type { SubmissionsProjection } from '../api/_lib/stocks/edgar-client.js';

/** Every value the env files hold: none may reach a printed line or a saved file. */
const envValues: string[] = [];
for (const path of ['.env.local', '.env']) {
  const loaded = config({ path, quiet: true });
  envValues.push(...Object.values(loaded.parsed ?? {}));
}

// Ruling R9: no write to production Redis. Delete BEFORE the dynamic imports.
for (const name of [
  'KV_REST_API_URL',
  'KV_REST_API_TOKEN',
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'SENTRY_DSN',
]) {
  delete process.env[name];
}
process.env.LOG_LEVEL = 'error';
process.env.VERCEL_ENV = 'development';

const edgar = await import('../api/_lib/stocks/edgar-client.js');
const { acquireEdgarSlot } = await import('../api/_lib/stocks/edgar-rate.js');

const only = process.argv
  .find((a) => a.startsWith('--only='))
  ?.slice('--only='.length)
  .split(',')
  .map((s) => s.trim().toUpperCase())
  .filter(Boolean);

const PROBE_OUT = join(
  process.cwd(),
  'docs',
  'tmp',
  'stocks-research',
  'probe-out',
);
/** A partial (`--only`) run writes beside the real output, never over it. */
const OUT_DIR = join(PROBE_OUT, only ? 'sec-debt-partial' : 'sec-debt');
/** One cache for every run, partial or not. */
const RAW_DIR = join(PROBE_OUT, 'sec-debt', 'raw');
const FMP_DIR = join(PROBE_OUT, 'universe-basic', 'fmp');
const SEC1A_SURVEY = join(PROBE_OUT, 'sec-1a', 'lease-survey.json');
const PHASE0_RAW = join(PROBE_OUT, 'edgar', 'raw');

const DATA = 'https://data.sec.gov';
const DAY_MS = 86_400_000;
/** Task 13b's LEASE_MATCH_DAYS: an end matches a date within 7 days. */
const MATCH_DAYS = 7;
/** Task 13b's LEASE_FACT_CARRY_DAYS. */
const CARRY_DAYS = 380;
/**
 * Task 13b's FILING_TOLERANCE (plan Task 13b, `src/utils/stocks/refiled.ts`,
 * not built yet; the same pair under the same name): two dollar figures differ
 * when the gap is above 1% of the larger and above $1M. Two zeros never differ.
 */
const FILING_TOLERANCE = { pct: 0.01, usd: 1_000_000 } as const;
/** The tight tolerance: a gap above $1M is a difference. */
const TIGHT_USD = 1_000_000;
/** The quarters the lookup response carries (plan Constants, "Statements in the response"). */
const QUARTERS = 48;
/** The stop's window (plan Task 6c Step 3). */
const STOP_QUARTERS = 16;
/** The annual periods the response carries. */
const ANNUAL_PERIODS = 30;
/** Task 23's peer fetch cap. */
const PEERS = 28;
/** The plan's EDGAR rate, for the cost arithmetic. */
const EDGAR_RATE = 8;
/** Today's requests (plan Constants, "EDGAR finance-lease facts"). */
const TODAY_SUBJECT_REQUESTS = 9;
const TODAY_PEER_REQUESTS = 5;
const RANDOM_SEED = 20_261_231;
const RANDOM_COUNT = 20;
const RANDOM_MAX_TRIES = 80;
const TAG_DIVERSE_PER_TAG = 3;
const FACTS_TIMEOUT_MS = 120_000;
const FRAMES_TIMEOUT_MS = 90_000;
/**
 * A quarter's instant frame fills as its filings arrive, and the slowest 10-Q
 * is due 45 days after the quarter (non-accelerated filers). A quarter that
 * ended fewer days ago is fetched and printed but not sampled, and its answer
 * is never kept on disk, nor read from it, so a later run can't sample a
 * frame that was still filling: on the morning of 2026-12-31 CY2026Q4I held
 * 0 to 16 filers a tag (two of the seven tags answered 404), all with fiscal
 * quarters ending in November or December; by the afternoon `Assets` had 17.
 */
const FRAME_SETTLE_DAYS = 45;
/** Ends printed in full per named filer, and per sample filer. */
const DETAIL_ENDS = 16;
const SAMPLE_DETAIL_ENDS = 4;

const userAgent = (process.env.SEC_USER_AGENT ?? '').trim();
if (userAgent === '') {
  console.log(
    'SEC_USER_AGENT is not set in .env.local or .env (run this from F:/dev/strike-calculator, the main checkout; the worktree has no env file). No request was made.',
  );
  process.exit(1);
}
mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(RAW_DIR, { recursive: true });

// ── Output: every line is redacted, echoed and kept for run.log ───────────────

const SECRETS = [
  ...new Set(
    [
      userAgent,
      ...userAgent.split(/\s+/).filter((part) => part.includes('@')),
      (process.env.FMP_API_KEY ?? '').trim(),
      ...envValues.map((v) => v.trim()),
    ].filter((value) => value.length >= 8),
  ),
].sort((a, b) => b.length - a.length);

function redact(text: string): string {
  let out = text;
  for (const value of SECRETS) out = out.split(value).join('[redacted]');
  return out;
}

function holdsSecret(text: string): boolean {
  return SECRETS.some((value) => text.includes(value));
}

const printed: string[] = [];
function log(line = ''): void {
  const safe = redact(line);
  printed.push(safe);
  console.log(safe);
}

function writeOut(name: string, content: string): void {
  writeFileSync(join(OUT_DIR, name), redact(content));
}

// ── Small helpers ─────────────────────────────────────────────────────────────

type Row = Record<string, unknown>;

function isRecord(v: unknown): v is Row {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
const asRecord = (v: unknown): Row => (isRecord(v) ? v : {});
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const asString = (v: unknown): string => (typeof v === 'string' ? v : '');
const asNumber = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : Number.NaN;
const numOrNull = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

/** An error's message plus its cause's. The message of an EDGAR error names a path, never the agent. */
function errorText(err: unknown): string {
  let text = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error ? err.cause : undefined;
  if (cause instanceof Error && cause.message !== '') {
    text += `: ${cause.message}`;
  }
  const name = err instanceof Error ? `${err.name}: ` : '';
  const full = `${name}${text}`;
  return full.length > 300 ? `${full.slice(0, 300)}...` : full;
}

function dayCount(start: string, end: string): number {
  return Math.round((Date.parse(end) - Date.parse(start)) / DAY_MS);
}

/** Dollars in millions: 18,618; 441.5; 0.271. */
function mm(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return 'n/a';
  const v = n / 1e6;
  const a = Math.abs(v);
  let digits = 0;
  if (a < 1) digits = 3;
  else if (a < 100) digits = 1;
  return v.toLocaleString('en-US', { maximumFractionDigits: digits });
}

function signedMm(n: number): string {
  return n > 0 ? `+${mm(n)}` : mm(n);
}

function mb(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(2)} MB`;
}

function median(values: number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const hi = sorted[mid] ?? Number.NaN;
  return sorted.length % 2 === 1 ? hi : ((sorted[mid - 1] ?? hi) + hi) / 2;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return (
    sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0
  );
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

/** "3 x carried; 1 x missing": how often each key occurs. */
function tally(keys: string[]): string {
  const counts = new Map<string, number>();
  for (const key of keys) bump(counts, key);
  const parts = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${n} x ${k}`);
  return parts.join('; ') || 'none';
}

/** "k1 3, k2 1", most first. */
function counts(map: Map<string, number>): string {
  const parts = [...map.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k} ${n}`);
  return parts.join(', ') || 'none';
}

/** A list of ends, shortened past `max`. */
function listEnds(ends: string[], max = 10): string {
  if (ends.length === 0) return 'none';
  if (ends.length <= max) return ends.join(', ');
  const head = ends.slice(0, 4).join(', ');
  const tail = ends.slice(-3).join(', ');
  return `${head}, ... ${tail} (${ends.length})`;
}

/** Every non-empty subset of `items`. */
function subsetsOf<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let mask = 1; mask < 1 << items.length; mask += 1) {
    out.push(items.filter((_x, i) => (mask >> i) & 1));
  }
  return out;
}

/** Seeded PRNG (mulberry32), so the random sample is the same on every run. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

type Tol = 'tight' | 'filing';

/** Whether two dollar figures differ at a tolerance. */
function differs(a: number, b: number, tol: Tol): boolean {
  const gap = Math.abs(a - b);
  if (tol === 'tight') return gap > TIGHT_USD;
  return (
    gap > FILING_TOLERANCE.pct * Math.max(Math.abs(a), Math.abs(b)) &&
    gap > FILING_TOLERANCE.usd
  );
}

// ── The request layer: a fetch wrapper that times, sizes and keeps bodies ─────

interface CacheMeta {
  path: string;
  status: number;
  /** Until the whole body had arrived, on the first fetch. */
  ms: number;
  /** Until the headers arrived, on the first fetch. */
  ttfbMs: number;
  /** Decoded body length. */
  bytes: number;
  fetchedAt: string;
}

interface ReqRecord extends CacheMeta {
  caller: 'client' | 'raw';
  fromCache: boolean;
}

const reqs: ReqRecord[] = [];
let stopReason: string | null = null;
let currentCaller: ReqRecord['caller'] = 'client';
let notKept = 0;

function cacheKey(path: string): string {
  return path.replace(/^\/+/, '').replace(/[^\w.-]+/g, '_');
}

function metaFile(path: string): string {
  return join(RAW_DIR, `${cacheKey(path)}.meta.json`);
}

function bodyFile(path: string): string {
  return join(RAW_DIR, `${cacheKey(path)}.gz`);
}

const FRAME_PERIOD = /\/frames\/.+\/CY(\d{4})Q([1-4])I\.json$/;

/** Whether `path` is an instant frame whose quarter had ended under FRAME_SETTLE_DAYS before `at` (an ISO time). */
function frameSettling(path: string, at: string): boolean {
  const m = FRAME_PERIOD.exec(path);
  if (!m) return false;
  const lastDay = ['03-31', '06-30', '09-30', '12-31'][Number(m[2]) - 1];
  return dayCount(`${m[1]}-${lastDay}`, at.slice(0, 10)) < FRAME_SETTLE_DAYS;
}

/** The kept answer's meta, or null when there is none to reuse. */
function cachedMeta(path: string): CacheMeta | null {
  const file = metaFile(path);
  if (!existsSync(file)) return null;
  const meta = JSON.parse(readFileSync(file, 'utf8')) as CacheMeta;
  // A frame fetched while its quarter was still filling is never reused.
  if (frameSettling(path, meta.fetchedAt)) return null;
  if (meta.status === 200 && !existsSync(bodyFile(path))) return null;
  return meta;
}

function readCache(
  path: string,
): { meta: CacheMeta; text: string | null } | null {
  const meta = cachedMeta(path);
  if (meta === null) return null;
  if (meta.status !== 200) return { meta, text: null };
  return {
    meta,
    text: gunzipSync(readFileSync(bodyFile(path))).toString('utf8'),
  };
}

function keepInCache(meta: CacheMeta, text: string | null): void {
  if (frameSettling(meta.path, meta.fetchedAt)) return;
  if (text !== null && holdsSecret(text)) {
    notKept += 1;
    return;
  }
  if (text !== null) writeFileSync(bodyFile(meta.path), gzipSync(text));
  writeFileSync(metaFile(meta.path), JSON.stringify(meta));
}

type FetchInput = Parameters<typeof fetch>[0];

function requestUrl(input: FetchInput): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (async (
  input: FetchInput,
  init?: RequestInit,
): Promise<Response> => {
  const url = requestUrl(input);
  if (!url.startsWith(DATA)) return realFetch(input, init);
  const path = url.slice(DATA.length);
  const hit = readCache(path);
  if (hit) {
    reqs.push({ ...hit.meta, caller: currentCaller, fromCache: true });
    return new Response(hit.text, { status: hit.meta.status });
  }
  if (stopReason !== null) throw new Error(`stopped: ${stopReason}`);
  const started = performance.now();
  const res = await realFetch(input, init);
  const ttfbMs = performance.now() - started;
  let text: string | null = null;
  if (res.ok) text = await res.text();
  else res.body?.cancel().catch(() => undefined);
  const meta: CacheMeta = {
    path,
    status: res.status,
    ms: Math.round(performance.now() - started),
    ttfbMs: Math.round(ttfbMs),
    bytes: text === null ? 0 : Buffer.byteLength(text),
    fetchedAt: new Date().toISOString(),
  };
  reqs.push({ ...meta, caller: currentCaller, fromCache: false });
  if (res.status === 403 || res.status === 429) {
    stopReason = `HTTP ${res.status} from data.sec.gov (a 403 means the User-Agent was refused; a 429 means too many requests)`;
    log(`\nSTOPPED CALLING SEC: ${stopReason}`);
  }
  if (res.status === 200 || res.status === 404) keepInCache(meta, text);
  return new Response(text, { status: res.status });
}) as typeof fetch;

interface RawGot {
  status: number;
  body: Row | null;
  error: string | null;
  meta: ReqRecord | null;
}

function lastRequest(path: string): ReqRecord | null {
  for (let i = reqs.length - 1; i >= 0; i -= 1) {
    const r = reqs[i];
    if (r?.path === path) return r;
  }
  return null;
}

/** One raw GET of `path` on data.sec.gov, through the limiter unless it is on disk. A 404 is a normal answer. */
async function secJson(path: string, timeoutMs: number): Promise<RawGot> {
  if (cachedMeta(path) === null) {
    if (stopReason !== null) {
      return {
        status: 0,
        body: null,
        error: `stopped: ${stopReason}`,
        meta: null,
      };
    }
    await acquireEdgarSlot();
  }
  currentCaller = 'raw';
  let res: Response;
  try {
    res = await fetch(`${DATA}${path}`, {
      headers: { 'User-Agent': userAgent, 'Accept-Encoding': 'gzip' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { status: 0, body: null, error: errorText(err), meta: null };
  }
  const meta = lastRequest(path);
  if (!res.ok) return { status: res.status, body: null, error: null, meta };
  try {
    const parsed: unknown = JSON.parse(await res.text());
    if (isRecord(parsed)) {
      return { status: res.status, body: parsed, error: null, meta };
    }
    return {
      status: res.status,
      body: null,
      error: 'body is not a JSON object',
      meta,
    };
  } catch (err) {
    return { status: res.status, body: null, error: errorText(err), meta };
  }
}

/** A client call: its failure is printed and gives null, so one filer cannot end the run. */
async function viaClient<T>(
  what: string,
  call: () => Promise<T>,
): Promise<T | null> {
  currentCaller = 'client';
  try {
    return await call();
  } catch (err) {
    log(`   ${what}: FAILED (${errorText(err)})`);
    return null;
  }
}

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

// ── Tags ──────────────────────────────────────────────────────────────────────

/** The tags the routes and the nesting checks read, by a short name for the printout. */
const TAG = {
  LTDC: 'LongTermDebtCurrent',
  LTDN: 'LongTermDebtNoncurrent',
  LTD: 'LongTermDebt',
  DC: 'DebtCurrent',
  STB: 'ShortTermBorrowings',
  CP: 'CommercialPaper',
  CMB: 'LongTermDebtAndCapitalLeaseObligations',
  CMBC: 'LongTermDebtAndCapitalLeaseObligationsCurrent',
  CMBT: 'LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities',
  DCLO: 'DebtAndCapitalLeaseObligations',
  DLS: 'DebtLongtermAndShorttermCombinedAmount',
  FLL: 'FinanceLeaseLiability',
  FLLC: 'FinanceLeaseLiabilityCurrent',
  FLLN: 'FinanceLeaseLiabilityNoncurrent',
  CLO: 'CapitalLeaseObligations',
  CLOC: 'CapitalLeaseObligationsCurrent',
  CLON: 'CapitalLeaseObligationsNoncurrent',
  NP: 'NotesPayable',
  SD: 'SecuredDebt',
  UD: 'UnsecuredDebt',
  LOC: 'LineOfCredit',
  LP: 'LoansPayable',
  OSTB: 'OtherShortTermBorrowings',
} as const;
type Short = keyof typeof TAG;
const SHORTS = Object.keys(TAG) as Short[];
/**
 * Read by a nesting check only, never added by a route (ruling R44: STB = CP +
 * OSTB shows the paper inside ShortTermBorrowings). It stays a pattern tag no
 * route reads, under its own name.
 */
const CHECK_ONLY: ReadonlySet<Short> = new Set(['OSTB']);
const SHORT_OF = new Map<string, Short>(
  SHORTS.filter((s) => !CHECK_ONLY.has(s)).map((s) => [TAG[s], s]),
);
const LEASE_SHORTS: readonly Short[] = [
  'FLL',
  'FLLC',
  'FLLN',
  'CLO',
  'CLOC',
  'CLON',
];
/** The tags t5 reads, for a REIT only. */
const REIT_SHORTS: readonly Short[] = ['NP', 'SD', 'UD', 'LOC', 'LP', 'CP'];
const REIT_ONLY: ReadonlySet<Short> = new Set(['NP', 'SD', 'UD', 'LOC', 'LP']);
/** The debt lines a tag switch is read on (the lease tags change with the forms, so they are left out). */
const CORE_SHORTS: readonly Short[] = [
  'LTDC',
  'LTDN',
  'LTD',
  'DC',
  'STB',
  'CP',
  'CMB',
  'CMBC',
  'CMBT',
  'DCLO',
  'DLS',
];
const ASSETS = edgar.BALANCE_SHEET_TAG;
const ASSETS_CURRENT = 'AssetsCurrent';
const OLL_CURRENT = 'OperatingLeaseLiabilityCurrent';
/** Catalog Appendix A's interest-expense row, in the order read. */
const INTEREST_TAGS = [
  'InterestExpenseNonoperating',
  'InterestExpenseOperating',
  'InterestExpenseDebt',
  'InterestExpense',
] as const;
const INTEREST_SET: ReadonlySet<string> = new Set(INTEREST_TAGS);
/** The inventory's pattern (plan Task 6c Step 1), printed in the output. */
const DEBT_PATTERN_PARTS = [
  'Debt',
  'Borrowing',
  'CommercialPaper',
  'NotesPayable',
  'LoansPayable',
  'LineOfCredit',
  'FederalHomeLoanBank',
  'SecuredDebt',
  'UnsecuredDebt',
  'LeaseObligation',
  'LeaseLiabilit',
  'SeniorNotes',
  'ConvertibleNotes',
  'Debentures',
];
const DEBT_PATTERN = new RegExp(DEBT_PATTERN_PARTS.join('|'));

/** The forms whose facts count (edgar-client.ts `FACT_FORMS`). */
const FACT_FORMS: ReadonlySet<string> = new Set([
  '10-K',
  '10-K/A',
  '10-KT',
  '10-KT/A',
  '10-Q',
  '10-Q/A',
]);

const MATURITY_NAME = /Maturit|PaymentsDue|Undiscounted|DueAfter|DueInNext/;
const DETAIL_NAME =
  /Unamortized|IssuanceCost|Discount|Premium|DeferredFinanc|Amortization/;
/** Pattern tags that name debt but aren't a debt balance (an undrawn facility, an acquisition's allocation, an asset). */
const NOT_A_BALANCE =
  /Capacity|MaximumAmountAvailable|^Capitalization|^BusinessAcquisition|^BusinessCombination|^LiabilitiesOtherThan|^SecuredBorrowingsGross|^Noncash|^TransfersAccountedFor|^FreshStart|FederalHomeLoanBankStock|^DebtConversion|^DebtDefault/;

/** A pattern tag no route reads, by what it most likely is (a guess from the name, for the printout). */
function gapCategory(tag: string): string {
  if (NOT_A_BALANCE.test(tag)) return 'not a debt balance';
  if (tag.includes('OperatingLease')) return 'operating lease';
  if (tag.includes('Securit')) return 'debt securities (an asset)';
  if (MATURITY_NAME.test(tag)) return 'maturity schedule';
  if (tag.includes('FairValue')) return 'fair value';
  if (tag.startsWith('DebtInstrument') || DETAIL_NAME.test(tag)) {
    return 'instrument detail';
  }
  if (tag.includes('Lease')) return 'lease detail';
  return 'possible debt line';
}

// ── Company types (catalog §18's SIC table) ───────────────────────────────────

type CompanyType =
  | 'bank'
  | 'insurer'
  | 'lender_broker'
  | 'fee_financial'
  | 'reit'
  | 'utility'
  | 'general';

const SIC_TYPES: Record<Exclude<CompanyType, 'general'>, readonly string[]> = {
  bank: ['6021', '6022', '6029', '6035', '6036', '6099'],
  insurer: ['6311', '6321', '6331', '6351', '6361', '6399'],
  lender_broker: [
    '6111',
    '6141',
    '6153',
    '6159',
    '6162',
    '6163',
    '6172',
    '6199',
    '6211',
    '6221',
  ],
  fee_financial: ['6200', '6282', '6411'],
  reit: ['6798'],
  utility: ['4911', '4923', '4924', '4931', '4932', '4941'],
};

/** Task 12's `NO_CLASSIFIED_BALANCE_SHEET`: these get the total-only routes only. */
const NO_CLASSIFIED: ReadonlySet<CompanyType> = new Set([
  'bank',
  'insurer',
  'lender_broker',
  'reit',
]);

function typeFromSic(sic: string | null): CompanyType {
  if (sic === null) return 'general';
  for (const [type, codes] of Object.entries(SIC_TYPES)) {
    if (codes.includes(sic)) return type as CompanyType;
  }
  return 'general';
}

// ── The filers ────────────────────────────────────────────────────────────────

interface Filer {
  label: string;
  /** The company: XOM's and BLK's two CIKs share one. */
  company: string;
  /** FMP's symbol, for Task 6b's saved bodies. */
  ticker: string;
  /** Ten digits. */
  cik: string;
  group: string;
  typeOverride: { type: CompanyType; why: string } | null;
}

function filer(
  label: string,
  cik: number,
  group: string,
  company = label,
): Filer {
  return {
    label,
    company,
    ticker: company,
    cik: String(cik).padStart(10, '0'),
    group,
    typeOverride: null,
  };
}

const BLK_TYPE = {
  type: 'fee_financial' as const,
  why: "catalog §18 moves a 6211 filer whose FMP industry is asset management to fee businesses (BlackRock's, unverified: no FMP call)",
};

const BASE_FILERS: Filer[] = [
  filer('WMT', 104169, 'survey'),
  filer('AAPL', 320193, 'survey'),
  filer('AMZN', 1018724, 'survey'),
  filer('COST', 909832, 'survey'),
  filer('KR', 56873, 'survey'),
  filer('TGT', 27419, 'survey'),
  filer('HD', 354950, 'survey'),
  filer('FDX', 1048911, 'survey'),
  filer('UPS', 1090727, 'survey'),
  filer('DAL', 27904, 'survey'),
  filer('UAL', 100517, 'survey'),
  filer('CVS', 64803, 'survey'),
  filer('KO', 21344, 'survey'),
  filer('DUK', 1326160, 'survey'),
  filer('XOM-NEW', 2115436, 'survey', 'XOM'),
  filer('XOM-OLD', 34088, 'survey', 'XOM'),
  filer('VZ', 732712, 'survey'),
  filer('T', 732717, 'survey'),
  filer('CMCSA', 1166691, 'survey'),
  filer('NVDA', 1045810, 'extra'),
  filer('GOOGL', 1652044, 'extra'),
  filer('META', 1326801, 'extra'),
  filer('BRK-B', 1067983, 'extra'),
  filer('JPM', 19617, 'type'),
  filer('TRV', 86312, 'type'),
  filer('PGR', 80661, 'type'),
  filer('O', 726728, 'type'),
  filer('SCHW', 316709, 'type'),
  { ...filer('BLK-NEW', 2012383, 'type', 'BLK'), typeOverride: BLK_TYPE },
  { ...filer('BLK-OLD', 1364742, 'type', 'BLK'), typeOverride: BLK_TYPE },
  filer('SO', 92122, 'type'),
];

/** The tag-diverse sample's frames, with a short label for each pick. */
const TAG_DIVERSE: readonly { tag: string; short: string }[] = [
  { tag: 'ConvertibleNotesPayable', short: 'CNP' },
  { tag: 'LongTermNotesPayable', short: 'LTNP' },
  { tag: 'SeniorNotes', short: 'SN' },
  { tag: 'NotesPayableCurrent', short: 'NPC' },
  { tag: 'LinesOfCreditCurrent', short: 'LOCC' },
  { tag: 'OtherLongTermDebtNoncurrent', short: 'OLTDN' },
];

// ── Phase 0's company_tickers.json, read from disk (no request) ──────────────

const tickerByCik = new Map<string, string>();
function loadTickers(): number {
  if (!existsSync(PHASE0_RAW)) return 0;
  const name = readdirSync(PHASE0_RAW).find(
    (n) => n.startsWith('www__company_tickers.json__') && n.endsWith('.body'),
  );
  if (!name) return 0;
  const parsed: unknown = JSON.parse(
    readFileSync(join(PHASE0_RAW, name), 'utf8'),
  );
  for (const raw of Object.values(asRecord(parsed))) {
    const r = asRecord(raw);
    const ticker = asString(r.ticker).toUpperCase();
    const cik = String(asNumber(r.cik_str)).padStart(10, '0');
    if (ticker === '' || cik.includes('NaN')) continue;
    if (!tickerByCik.has(cik)) tickerByCik.set(cik, ticker);
  }
  return tickerByCik.size;
}

// ── companyfacts: the facts one CIK files ─────────────────────────────────────

interface Fact {
  end: string;
  value: number;
  form: string;
  filed: string;
  accn: string;
}

interface DurFact extends Fact {
  start: string;
  days: number;
}

interface Facts {
  entityName: string;
  /** tag -> every periodic instant USD row (pattern tags, Assets, AssetsCurrent). */
  rows: Map<string, Fact[]>;
  /** tag -> end -> the fact filed last: Task 4b's projection. */
  last: Map<string, Map<string, Fact>>;
  /** Interest tags: periodic USD duration rows. */
  durations: Map<string, DurFact[]>;
  /** Pattern tags with periodic USD balances. */
  patternTags: string[];
  /** Pattern tags without them (other units, durations only, or other forms). */
  patternOther: number;
  usGaapTags: number;
}

/** Task 4b's projection: one fact per end, the one filed last (a later row wins a tie). */
function project(rows: readonly Fact[]): Map<string, Fact> {
  const best = new Map<string, Fact>();
  for (const r of rows) {
    const current = best.get(r.end);
    if (current && r.filed < current.filed) continue;
    best.set(r.end, r);
  }
  return new Map([...best.entries()].sort((a, b) => a[0].localeCompare(b[0])));
}

function extractFacts(body: Row): Facts {
  const usGaap = asRecord(asRecord(body.facts)['us-gaap']);
  const rows = new Map<string, Fact[]>();
  const durations = new Map<string, DurFact[]>();
  const patternTags: string[] = [];
  let patternOther = 0;
  for (const [tag, raw] of Object.entries(usGaap)) {
    const inPattern = DEBT_PATTERN.test(tag);
    const wantInstant = inPattern || tag === ASSETS || tag === ASSETS_CURRENT;
    const wantDuration = INTEREST_SET.has(tag);
    if (!wantInstant && !wantDuration) continue;
    const instants: Fact[] = [];
    const durs: DurFact[] = [];
    for (const r of asArray(asRecord(asRecord(raw).units).USD)) {
      if (!isRecord(r)) continue;
      const val = r.val;
      if (typeof val !== 'number' || !Number.isFinite(val)) continue;
      const form = asString(r.form);
      if (!FACT_FORMS.has(form)) continue;
      const fact: Fact = {
        end: asString(r.end),
        value: val,
        form,
        filed: asString(r.filed),
        accn: asString(r.accn),
      };
      const start = asString(r.start);
      if (start === '') instants.push(fact);
      else durs.push({ ...fact, start, days: dayCount(start, fact.end) });
    }
    if (wantInstant && instants.length > 0) rows.set(tag, instants);
    if (wantDuration && durs.length > 0) durations.set(tag, durs);
    if (inPattern) {
      if (instants.length > 0) patternTags.push(tag);
      else patternOther += 1;
    }
  }
  const last = new Map<string, Map<string, Fact>>();
  for (const [tag, list] of rows) last.set(tag, project(list));
  return {
    entityName: asString(body.entityName),
    rows,
    last,
    durations,
    patternTags: patternTags.sort((a, b) => a.localeCompare(b)),
    patternOther,
    usGaapTags: Object.keys(usGaap).length,
  };
}

// ── Balance-sheet ends and each end's own filing ──────────────────────────────

interface Filing {
  accn: string;
  form: string;
  filed: string;
  /** The newest Assets end the filing reports: its period. */
  reportDate: string;
}

interface EndInfo {
  end: string;
  /** A fiscal year-end: some 10-K's or 10-KT's period. */
  fy: boolean;
  /** Among the newest 48 balance-sheet ends. */
  recent: boolean;
  /** The 10-K or 10-Q whose period is this end (the original, else the first amendment). */
  own: Filing | null;
}

interface Ends {
  /** Every Assets end, ascending, two under 20 days apart read as one. */
  all: string[];
  examined: EndInfo[];
  fyEnds: string[];
}

function filingsOf(assetRows: readonly Fact[]): Map<string, Filing> {
  const out = new Map<string, Filing>();
  for (const r of assetRows) {
    const f = out.get(r.accn);
    if (!f) {
      out.set(r.accn, {
        accn: r.accn,
        form: r.form,
        filed: r.filed,
        reportDate: r.end,
      });
      continue;
    }
    if (r.end > f.reportDate) f.reportDate = r.end;
    if (r.filed < f.filed) f.filed = r.filed;
  }
  return out;
}

function endsOf(facts: Facts): Ends {
  const filings = filingsOf(facts.rows.get(ASSETS) ?? []);
  const reportDates = new Set([...filings.values()].map((f) => f.reportDate));
  const raw = [...(facts.last.get(ASSETS)?.keys() ?? [])].sort((a, b) =>
    a.localeCompare(b),
  );
  const all: string[] = [];
  for (const end of raw) {
    const prev = all.at(-1);
    if (prev !== undefined && dayCount(prev, end) < 20) {
      // Two ends under 20 days apart are one balance sheet: keep a filing's period over a comparative-only date.
      if (reportDates.has(end) || !reportDates.has(prev)) {
        all[all.length - 1] = end;
      }
      continue;
    }
    all.push(end);
  }
  const fySet = new Set(
    [...filings.values()]
      .filter((f) => f.form.startsWith('10-K'))
      .map((f) => f.reportDate),
  );
  const recent = new Set(all.slice(-QUARTERS));
  const ownByEnd = new Map<string, Filing>();
  const sorted = [...filings.values()].sort(
    (a, b) =>
      Number(a.form.endsWith('/A')) - Number(b.form.endsWith('/A')) ||
      a.filed.localeCompare(b.filed),
  );
  for (const f of sorted) {
    if (!ownByEnd.has(f.reportDate)) ownByEnd.set(f.reportDate, f);
  }
  const examined = all
    .filter((end) => recent.has(end) || fySet.has(end))
    .map((end) => ({
      end,
      fy: fySet.has(end),
      recent: recent.has(end),
      own: ownByEnd.get(end) ?? null,
    }));
  return { all, examined, fyEnds: all.filter((end) => fySet.has(end)) };
}

// ── Readings: the facts at one end ────────────────────────────────────────────

/** tag -> the fact read at one end. */
type Reading = Map<string, Fact>;

/** Every tag's last-filed fact at `end` (Task 4b's projection). */
function lastReading(facts: Facts, end: string): Reading {
  const out: Reading = new Map();
  for (const [tag, byEnd] of facts.last) {
    const f = byEnd.get(end);
    if (f) out.set(tag, f);
  }
  return out;
}

/** Every tag's fact at `end` from the period's own filing; two values from that filing are a conflict. */
function ownReading(
  facts: Facts,
  end: string,
  own: Filing,
): { reading: Reading; conflicts: string[] } {
  const reading: Reading = new Map();
  const conflicts: string[] = [];
  for (const [tag, list] of facts.rows) {
    const mine = list.filter((r) => r.end === end && r.accn === own.accn);
    const first = mine[0];
    if (!first) continue;
    if (mine.some((r) => r.value !== first.value)) conflicts.push(tag);
    reading.set(tag, mine.at(-1) ?? first);
  }
  return { reading, conflicts };
}

function valueOf(r: Reading, s: Short): number | undefined {
  return r.get(TAG[s])?.value;
}

// ── Task 13b's lease figure, standalone ───────────────────────────────────────

type LeaseState = 'at' | 'carried' | 'zero' | 'zero-combined' | 'missing';

interface LeaseFig {
  state: LeaseState;
  /** The end the figure is read at (E itself, or the carried end). */
  leaseEnd: string | null;
  /** How far back a carried figure is. */
  days: number | null;
  total: number | null;
  cur: number | null;
  noncur: number | null;
  /** The current or non-current part is tagged (else only the total). */
  parts: boolean;
  pre842: boolean;
  /** Short names read. */
  read: Short[];
  /** Accessions read. */
  accns: string[];
  text: string;
}

/** The lease figure at one end L from a fact getter, by Task 13b's first row. */
function leaseFigAt(
  get: (s: Short) => Fact | undefined,
  state: 'at' | 'carried',
  leaseEnd: string,
  days: number,
): LeaseFig {
  const asc = get('FLL') ?? get('FLLC') ?? get('FLLN');
  const [T, C, N]: [Short, Short, Short] = asc
    ? ['FLL', 'FLLC', 'FLLN']
    : ['CLO', 'CLOC', 'CLON'];
  const t = get(T);
  const c = get(C);
  const n = get(N);
  const parts = c !== undefined || n !== undefined;
  const cur = parts ? (c?.value ?? 0) : null;
  const noncur = parts ? (n?.value ?? 0) : null;
  const total = t?.value ?? (parts ? (cur ?? 0) + (noncur ?? 0) : null);
  const read: Short[] = [];
  const accns = new Set<string>();
  for (const [s, f] of [
    [T, t],
    [C, c],
    [N, n],
  ] as const) {
    if (f) {
      read.push(s);
      accns.add(f.accn);
    }
  }
  const where =
    state === 'at'
      ? `at ${leaseEnd}`
      : `carried from ${leaseEnd} (${days} days)`;
  const split = parts
    ? `current ${mm(cur)}, non-current ${mm(noncur)}`
    : 'total only';
  return {
    state,
    leaseEnd,
    days,
    total,
    cur,
    noncur,
    parts,
    pre842: asc === undefined,
    read,
    accns: [...accns],
    text: `${where}: ${read.join('+')} = ${mm(total)} (${split})`,
  };
}

interface LeaseIndex {
  /** Ascending ends with any lease fact. */
  ends: string[];
  /** Ascending ends of the combined line. */
  combinedEnds: string[];
}

function leaseIndex(facts: Facts): LeaseIndex {
  const ends = new Set<string>();
  for (const s of LEASE_SHORTS) {
    for (const end of facts.last.get(TAG[s])?.keys() ?? []) ends.add(end);
  }
  return {
    ends: [...ends].sort((a, b) => a.localeCompare(b)),
    combinedEnds: [...(facts.last.get(TAG.CMB)?.keys() ?? [])].sort((a, b) =>
      a.localeCompare(b),
    ),
  };
}

/** Task 13b's rule for the balance sheet at `end`, on last-filed facts; `ownAt` reads the own filing at E first. */
function leaseFigure(
  facts: Facts,
  idx: LeaseIndex,
  end: string,
  ownAt: Reading | null,
): LeaseFig {
  if (ownAt && LEASE_SHORTS.some((s) => ownAt.has(TAG[s]))) {
    return leaseFigAt((s) => ownAt.get(TAG[s]), 'at', end, 0);
  }
  const getAt = (at: string) => (s: Short) => facts.last.get(TAG[s])?.get(at);
  let near: { end: string; offset: number } | null = null;
  for (const e of idx.ends) {
    const offset = dayCount(end, e);
    if (Math.abs(offset) > MATCH_DAYS) continue;
    if (!near || Math.abs(offset) < Math.abs(near.offset)) {
      near = { end: e, offset };
    }
  }
  if (near) return leaseFigAt(getAt(near.end), 'at', near.end, 0);
  const before = idx.ends.filter((e) => e < end).at(-1);
  if (before !== undefined && dayCount(before, end) <= CARRY_DAYS) {
    return leaseFigAt(getAt(before), 'carried', before, dayCount(before, end));
  }
  const after = idx.ends.find((e) => e > end && dayCount(end, e) <= CARRY_DAYS);
  const none = {
    leaseEnd: null,
    days: null,
    parts: true,
    pre842: false,
    read: [] as Short[],
    accns: [] as string[],
  };
  if (after !== undefined) {
    return {
      ...none,
      state: 'missing',
      total: null,
      cur: null,
      noncur: null,
      text: `missing: no lease fact within ${CARRY_DAYS} days before, one ${dayCount(end, after)} days after (${after})`,
    };
  }
  const combined = idx.combinedEnds.filter((e) => e <= end).at(-1);
  const zero = { ...none, total: 0, cur: 0, noncur: 0 };
  if (combined !== undefined && dayCount(combined, end) <= CARRY_DAYS) {
    return {
      ...zero,
      state: 'zero-combined',
      text: `0: no lease fact within ${CARRY_DAYS} days either side; inside the debt line (CMB at ${combined})`,
    };
  }
  return {
    ...zero,
    state: 'zero',
    text: `0: no lease fact within ${CARRY_DAYS} days either side`,
  };
}

// ── The nesting checks ────────────────────────────────────────────────────────

/** A check's term: a tag, or a part of the lease figure at the end itself (never a carried one). */
type Term = Short | 'LeaseC' | 'LeaseN' | 'LeaseT';

interface CheckDef {
  id: string;
  lhs: Short;
  /** Each a sum of terms the lhs is tried against, in order. */
  candidates: Term[][];
  /** Tagged ones may be added to a candidate, any subset. */
  optional: Short[];
  /** Fewest optional terms a subset must hold (1 when the candidate is empty). */
  minSubset: number;
}

const CHECKS: readonly CheckDef[] = [
  {
    id: 'LTD=LTDC+LTDN',
    lhs: 'LTD',
    candidates: [['LTDC', 'LTDN']],
    optional: ['STB', 'CP'],
    minSubset: 0,
  },
  {
    id: 'DC~LTDC+STB+CP',
    lhs: 'DC',
    candidates: [[]],
    optional: ['LTDC', 'STB', 'CP'],
    minSubset: 1,
  },
  {
    id: 'STB~CP',
    lhs: 'STB',
    candidates: [['CP']],
    optional: [],
    minSubset: 0,
  },
  {
    // Ruling R44: ShortTermBorrowings may hold the paper (KO 2019-12-31: 10,994 = 10,007 + 987).
    id: 'STB=CP+OSTB',
    lhs: 'STB',
    candidates: [['CP', 'OSTB']],
    optional: [],
    minSubset: 0,
  },
  {
    id: 'DC~CMBC',
    lhs: 'DC',
    candidates: [['CMBC']],
    optional: ['STB', 'CP'],
    minSubset: 0,
  },
  {
    id: 'LTDC~CMBC',
    lhs: 'LTDC',
    candidates: [['CMBC']],
    optional: ['STB', 'CP'],
    minSubset: 0,
  },
  {
    id: 'CMB=LTDN+FLLN',
    lhs: 'CMB',
    candidates: [['LTDN', 'LeaseN']],
    optional: [],
    minSubset: 0,
  },
  {
    id: 'CMBC=LTDC+FLLC',
    lhs: 'CMBC',
    candidates: [['LTDC', 'LeaseC']],
    optional: ['STB', 'CP'],
    minSubset: 0,
  },
  {
    id: 'LTDN~CMB',
    lhs: 'LTDN',
    candidates: [['CMB']],
    optional: [],
    minSubset: 0,
  },
  {
    id: 'CMBT~parts',
    lhs: 'CMBT',
    candidates: [
      ['CMBC', 'CMB'],
      ['LTD', 'LeaseT'],
      ['LTDC', 'LTDN', 'LeaseT'],
    ],
    optional: ['STB', 'CP'],
    minSubset: 0,
  },
  {
    id: 'DCLO~parts',
    lhs: 'DCLO',
    candidates: [
      ['CMBC', 'CMB'],
      ['DC', 'CMB'],
      ['LTD', 'LeaseT'],
      ['LTDC', 'LTDN', 'LeaseT'],
      ['CMBT'],
    ],
    optional: ['STB', 'CP'],
    minSubset: 0,
  },
  {
    id: 'DLS~parts',
    lhs: 'DLS',
    candidates: [['LTD'], ['LTDC', 'LTDN'], ['DC', 'LTDN'], ['CMBC', 'CMB']],
    optional: ['STB', 'CP'],
    minSubset: 0,
  },
  {
    id: 'LTD~withLeases',
    lhs: 'LTD',
    candidates: [
      ['CMBC', 'CMB'],
      ['LTDC', 'LTDN', 'LeaseT'],
    ],
    optional: ['STB', 'CP'],
    minSubset: 0,
  },
];
const CHECK_BY_ID = new Map(CHECKS.map((c) => [c.id, c]));

type Verdict = 'holds' | 'differs' | 'unchecked';

interface CheckOut {
  verdict: Verdict;
  /** The verdict on the first checkable candidate with no optional term: the relation as the plan states it. */
  plain: Verdict;
  /** The candidate that decided, -1 when none could run. */
  cand: number;
  subset: Short[];
  lhs: number | null;
  rhs: number | null;
  diff: number | null;
  plainDiff: number | null;
  /** Terms missing from the first candidate. */
  missing: Term[];
  /** Read at the fiscal year-end before, since the end itself can't check it. */
  yearEnd: string | null;
}

function termValue(
  t: Term,
  r: Reading,
  leaseHere: LeaseFig,
): number | undefined {
  if (t !== 'LeaseC' && t !== 'LeaseN' && t !== 'LeaseT') return valueOf(r, t);
  const usable =
    leaseHere.state === 'at' ||
    leaseHere.state === 'zero' ||
    leaseHere.state === 'zero-combined';
  if (!usable) return undefined;
  if (t === 'LeaseT') return leaseHere.total ?? undefined;
  if (!leaseHere.parts) return undefined;
  return (t === 'LeaseC' ? leaseHere.cur : leaseHere.noncur) ?? undefined;
}

function evalCheck(
  def: CheckDef,
  r: Reading,
  leaseHere: LeaseFig,
  tol: Tol,
): CheckOut {
  const lhs = valueOf(r, def.lhs);
  const out: CheckOut = {
    verdict: 'unchecked',
    plain: 'unchecked',
    cand: -1,
    subset: [],
    lhs: lhs ?? null,
    rhs: null,
    diff: null,
    plainDiff: null,
    missing: [],
    yearEnd: null,
  };
  if (lhs === undefined) {
    out.missing = [def.lhs];
    return out;
  }
  const opts = def.optional.filter((s) => valueOf(r, s) !== undefined);
  const subsets = [[], ...subsetsOf(opts)].filter(
    (s) => s.length >= def.minSubset,
  );
  let closest: { cand: number; subset: Short[]; rhs: number } | null = null;
  let firstCheckable = true;
  for (const [ci, cand] of def.candidates.entries()) {
    const values = cand.map((t) => termValue(t, r, leaseHere));
    if (values.some((v) => v === undefined)) {
      if (ci === 0)
        out.missing = cand.filter((_t, i) => values[i] === undefined);
      continue;
    }
    const base = values.reduce<number>((a, v) => a + (v ?? 0), 0);
    let best: { subset: Short[]; rhs: number } | null = null;
    for (const subset of subsets) {
      const rhs = subset.reduce((a, s) => a + (valueOf(r, s) ?? 0), base);
      if (!closest || Math.abs(lhs - rhs) < Math.abs(lhs - closest.rhs)) {
        closest = { cand: ci, subset, rhs };
      }
      if (differs(lhs, rhs, tol)) continue;
      const gap = Math.abs(lhs - rhs);
      const better =
        !best ||
        gap < Math.abs(lhs - best.rhs) ||
        (gap === Math.abs(lhs - best.rhs) &&
          subset.length < best.subset.length);
      if (better) best = { subset, rhs };
    }
    if (firstCheckable && def.minSubset === 0) {
      out.plain = differs(lhs, base, tol) ? 'differs' : 'holds';
      out.plainDiff = lhs - base;
    }
    firstCheckable = false;
    if (best) {
      return {
        ...out,
        verdict: 'holds',
        plain: def.minSubset === 0 ? out.plain : 'holds',
        cand: ci,
        subset: best.subset,
        rhs: best.rhs,
        diff: lhs - best.rhs,
      };
    }
  }
  if (!closest) return out;
  return {
    ...out,
    verdict: 'differs',
    plain: def.minSubset === 0 ? out.plain : 'differs',
    cand: closest.cand,
    subset: closest.subset,
    rhs: closest.rhs,
    diff: lhs - closest.rhs,
  };
}

function checkText(id: string, c: CheckOut): string {
  if (c.verdict === 'unchecked') return 'unchecked';
  const def = CHECK_BY_ID.get(id);
  const cand = def?.candidates[c.cand] ?? [];
  const rhsTerms = [...cand, ...c.subset].join('+') || '0';
  const ye = c.yearEnd ? ` [year-end relation, ${c.yearEnd}]` : '';
  const diff = c.diff !== null && c.diff !== 0 ? ` (${signedMm(c.diff)})` : '';
  const word = c.verdict === 'holds' ? '=' : 'differs from';
  return `${def?.lhs ?? '?'} ${word} ${rhsTerms}${diff}${ye}`;
}

// ── Containment: what a line already holds, from the checks ───────────────────

type Inside = 'inside' | 'outside';

interface Contain {
  v: Inside;
  /** The check that decided, or UNCHECKED when none could run. */
  by: string;
  yearEnd: string | null;
}

/**
 * Where no check can run, the addend (ShortTermBorrowings, CommercialPaper or
 * a lease part) is added and the route is marked "unchecked" (plan Task 6c
 * Step 1, "Current routes"), whatever the tag's definition says: T's
 * DebtCurrent holds its CommercialPaper at some year-ends, WMT's
 * DebtLongtermAndShorttermCombinedAmount leaves its ShortTermBorrowings out.
 */
const UNCHECKED = 'unchecked';
const DEFAULT_OUT: Contain = { v: 'outside', by: UNCHECKED, yearEnd: null };

function fromCheck(
  ch: Record<string, CheckOut>,
  id: string,
  decide: (c: CheckOut) => Inside,
): Contain | null {
  const c = ch[id];
  if (!c || c.verdict !== 'holds') return null;
  return { v: decide(c), by: id, yearEnd: c.yearEnd };
}

/**
 * Of two checks that each decide, one run at the end itself beats one carried
 * from a year-end, whose gap was measured at another end (GOOGL 2018-03-31: the
 * 2017-12-31 check's gap is 0, the one at the end 29). Otherwise the one whose
 * sum is nearer the line decides (the first on a tie).
 */
function nearer(
  ch: Record<string, CheckOut>,
  a: Contain | null,
  b: Contain | null,
): Contain | null {
  if (!a || !b) return a ?? b;
  if ((a.yearEnd === null) !== (b.yearEnd === null)) {
    return a.yearEnd === null ? a : b;
  }
  const gap = (x: Contain): number => Math.abs(ch[x.by]?.diff ?? 0);
  return gap(b) < gap(a) ? b : a;
}

// ── Expansion: a line written as the tags and lease parts it holds ────────────

/**
 * The checks that write each line as a sum of other terms, in the order tried.
 * The first that holds (and isn't left out below) is the line's makeup.
 */
const DECOMPOSE: Partial<Record<Short, readonly string[]>> = {
  LTD: ['LTD=LTDC+LTDN', 'LTD~withLeases'],
  DC: ['DC~LTDC+STB+CP', 'DC~CMBC'],
  LTDC: ['LTDC~CMBC'],
  CMBC: ['CMBC=LTDC+FLLC'],
  LTDN: ['LTDN~CMB'],
  CMB: ['CMB=LTDN+FLLN'],
  CMBT: ['CMBT~parts'],
  DCLO: ['DCLO~parts'],
  DLS: ['DLS~parts'],
};

/** A signed sum of terms: term -> how many times it is counted. */
type Parts = Map<Term, number>;

interface Expansion {
  parts: Parts;
  /** The checks used, outermost first. */
  by: string[];
  yearEnd: string | null;
}

function addParts(into: Parts, from: Parts, sign: number): void {
  for (const [t, n] of from) {
    const sum = (into.get(t) ?? 0) + sign * n;
    if (sum === 0) into.delete(t);
    else into.set(t, sum);
  }
}

/**
 * Each line at one end written as the terms it holds, by the checks that hold
 * there, followed down (LongTermDebt = LongTermDebtCurrent + ..., and
 * LongTermDebtCurrent = the combined current line + ShortTermBorrowings).
 * The combined lines and the plain ones can each be written as the other, so
 * of LTDC~CMBC and CMBC=LTDC+FLLC (and LTDN~CMB and CMB=LTDN+FLLN) only the
 * one the lease containment chose is followed; so too of LongTermDebt's two
 * makeups. A lease total splits into its parts where they are tagged.
 */
function makeExpander(
  ch: Record<string, CheckOut>,
  lease: LeaseFig,
  leaseIn: Pick<LeaseContain, 'c3' | 'n2' | 'ltd'>,
): (t: Term) => Expansion {
  const skip = new Set<string>();
  const pairs: [Contain, string, string][] = [
    [leaseIn.c3, 'LTDC~CMBC', 'CMBC=LTDC+FLLC'],
    [leaseIn.n2, 'LTDN~CMB', 'CMB=LTDN+FLLN'],
    [leaseIn.ltd, 'LTD=LTDC+LTDN', 'LTD~withLeases'],
  ];
  for (const [chosen, a, b] of pairs) {
    if (chosen.by === a) skip.add(b);
    else if (chosen.by === b) skip.add(a);
  }
  const busy = new Set<Term>();
  const expand = (t: Term): Expansion => {
    const atom: Expansion = { parts: new Map([[t, 1]]), by: [], yearEnd: null };
    if (t === 'LeaseT') {
      if (!lease.parts) return atom;
      return {
        parts: new Map<Term, number>([
          ['LeaseC', 1],
          ['LeaseN', 1],
        ]),
        by: [],
        yearEnd: null,
      };
    }
    if (t === 'LeaseC' || t === 'LeaseN') return atom;
    for (const id of DECOMPOSE[t] ?? []) {
      const c = ch[id];
      const def = CHECK_BY_ID.get(id);
      if (skip.has(id) || !def || c?.verdict !== 'holds') continue;
      const terms: Term[] = [...(def.candidates[c.cand] ?? []), ...c.subset];
      if (terms.some((x) => busy.has(x) || x === t)) continue;
      busy.add(t);
      const parts: Parts = new Map();
      const by = [id];
      let yearEnd = c.yearEnd;
      for (const x of terms) {
        const sub = expand(x);
        addParts(parts, sub.parts, 1);
        by.push(...sub.by);
        yearEnd ??= sub.yearEnd;
      }
      busy.delete(t);
      return { parts, by, yearEnd };
    }
    return atom;
  };
  return expand;
}

type ExtraLine = 'c1' | 'c2' | 'c3' | 't1' | 't2' | 't3' | 't4';

const EXTRA_PRIMARY: Record<ExtraLine, Short> = {
  c1: 'CMBC',
  c2: 'DC',
  c3: 'LTDC',
  t1: 'DCLO',
  t2: 'CMBT',
  t3: 'DLS',
  t4: 'LTD',
};

/**
 * Checks that put `x` beside a line rather than inside it: the line plus `x`
 * is another line (DC = CMBC + STB shows STB outside CMBC; LTD = LTDC + LTDN
 * + STB shows it outside LTDC). `with` is a term that must sit in the check's
 * sum beside `x` (DC = LTDC + STB, not DC = STB alone). CMBC=LTDC+FLLC reads
 * as "outside LTDC" whatever its subset: CMBC is LTDC and the lease, plus
 * what sits beside LTDC.
 */
interface Beside {
  id: string;
  with?: Short;
  anySubset?: boolean;
}

const BESIDE: Record<ExtraLine, readonly Beside[]> = {
  c1: [{ id: 'DC~CMBC' }, { id: 'LTDC~CMBC' }],
  c2: [],
  c3: [
    { id: 'CMBC=LTDC+FLLC', anySubset: true },
    { id: 'LTD=LTDC+LTDN' },
    { id: 'DC~LTDC+STB+CP', with: 'LTDC' },
  ],
  t1: [],
  t2: [],
  t3: [],
  t4: [],
};

/**
 * Whether `x` (ShortTermBorrowings or CommercialPaper) is already inside a
 * route's line: inside when the line's expansion holds it at any depth (VZ's
 * DebtCurrent = LongTermDebtCurrent, which = the combined current line +
 * ShortTermBorrowings), outside when the line's makeup is known and leaves it
 * out or a check puts it beside the line, else unchecked.
 */
function containExtra(line: ExtraLine, x: 'STB' | 'CP', ctx: Ctx): Contain {
  const exp = ctx.expand(EXTRA_PRIMARY[line]);
  const by = exp.by.join(', then ');
  if ((exp.parts.get(x) ?? 0) > 0) {
    return { v: 'inside', by, yearEnd: exp.yearEnd };
  }
  if (exp.by.length > 0) return { v: 'outside', by, yearEnd: exp.yearEnd };
  for (const b of BESIDE[line]) {
    const c = ctx.ch[b.id];
    if (c?.verdict !== 'holds') continue;
    if (!b.anySubset && !c.subset.includes(x)) continue;
    if (b.with && !c.subset.includes(b.with)) continue;
    return { v: 'outside', by: b.id, yearEnd: c.yearEnd };
  }
  return DEFAULT_OUT;
}

/** A total's lease: one verdict for the whole figure, or the current and non-current parts apart. */
type TotalLease = Contain | { cur: Contain; non: Contain };

interface LeaseContain {
  c3: Contain;
  n2: Contain;
  /** LongTermDebt's makeup: its parts (outside: no lease of its own) or the leases inside it. */
  ltd: Contain;
  n3: Contain;
  t3: TotalLease;
  t4: TotalLease;
}

function containLeases(ch: Record<string, CheckOut>): LeaseContain {
  const inside = (): Inside => 'inside';
  const outside = (): Inside => 'outside';
  // Where both readings fit, the check at the end decides first, else the nearer
  // (GOOGL's small lease fits both).
  const c3 =
    nearer(
      ch,
      fromCheck(ch, 'LTDC~CMBC', inside),
      fromCheck(ch, 'CMBC=LTDC+FLLC', outside),
    ) ?? DEFAULT_OUT;
  const n2 =
    nearer(
      ch,
      fromCheck(ch, 'LTDN~CMB', inside),
      fromCheck(ch, 'CMB=LTDN+FLLN', outside),
    ) ?? DEFAULT_OUT;
  // LongTermDebt = its current and non-current parts (with any ShortTermBorrowings
  // or CommercialPaper), so it holds no lease of its own; or it holds the leases.
  // Where both fit, the check at the end decides first, else the nearer, as for
  // c3 and n2.
  const ltd =
    nearer(
      ch,
      fromCheck(ch, 'LTD=LTDC+LTDN', outside),
      fromCheck(ch, 'LTD~withLeases', inside),
    ) ?? DEFAULT_OUT;
  const splitHolds = ltd.by === 'LTD=LTDC+LTDN';
  const withLeases = ltd.by === 'LTD~withLeases' ? ltd : null;
  let n3: Contain = DEFAULT_OUT;
  if (splitHolds && n2.by !== UNCHECKED) {
    n3 = { ...n2, by: `LTD=LTDC+LTDN, then ${n2.by}` };
  } else if (splitHolds) n3 = n2;
  else if (withLeases) n3 = withLeases;
  let t4: TotalLease = DEFAULT_OUT;
  if (withLeases && !splitHolds) t4 = withLeases;
  else if (splitHolds) t4 = { cur: c3, non: n2 };
  // DLS holds a lease the way the parts it matched hold one.
  const dls = ch['DLS~parts'];
  let t3: TotalLease = DEFAULT_OUT;
  if (dls?.verdict === 'holds') {
    const by = 'DLS~parts';
    if (dls.cand === 3) t3 = { v: 'inside', by, yearEnd: dls.yearEnd };
    else if (dls.cand === 0) t3 = t4;
    else if (dls.cand === 1) t3 = { cur: c3, non: n2 };
    else {
      // DLS = DC + LTDN: the current part as c2 reads DC, which adds no lease.
      const cur: Contain = { v: 'inside', by, yearEnd: dls.yearEnd };
      t3 = { cur, non: n2 };
    }
  }
  return { c3, n2, ltd, n3, t3, t4 };
}

// ── The routes ────────────────────────────────────────────────────────────────

const CURRENT_IDS = ['c1', 'c2', 'c3'] as const;
const NONCURRENT_IDS = ['n1', 'n2', 'n3'] as const;
type CurrentId = (typeof CURRENT_IDS)[number];
type NoncurrentId = (typeof NONCURRENT_IDS)[number];
const PAIR_IDS: readonly string[] = CURRENT_IDS.flatMap((c) =>
  NONCURRENT_IDS.map((n) => `${c}+${n}`),
);
const TOTAL_IDS = ['t1', 't2', 't3', 't4'] as const;
type TotalId = (typeof TOTAL_IDS)[number];

function allowedRoutes(type: CompanyType): string[] {
  const totals: string[] = [...TOTAL_IDS];
  if (type === 'reit') totals.push('t5');
  return NO_CLASSIFIED.has(type) ? totals : [...PAIR_IDS, ...totals];
}

/** The routes printed first, for the lag's series and the CIK comparison. */
const DISPLAY_ORDER: readonly string[] = [
  'c2+n1',
  'c1+n1',
  'c3+n2',
  'c3+n3',
  'c2+n2',
  'c1+n2',
  'c3+n1',
  'c2+n3',
  'c1+n3',
  't2',
  't1',
  't4',
  't3',
  't5',
];

interface RouteOut {
  id: string;
  /** Every addend present (the lease carry allowed, nothing read as 0); null when it can't build. */
  strict: number | null;
  /** A missing addend read as 0; null when a line it needs is missing. */
  lenient: number | null;
  why: string | null;
  formula: string;
  /** The current part (pairings only), with its lease part. */
  current: number | null;
  marks: string[];
  /** Short names read, and the checks that decided. */
  read: string[];
  /** The addends the strict total sums, each with its sign (for the double-count check). */
  parts: Part[];
  /** CommercialPaper added beside ShortTermBorrowings that no check shows inside or beside it (ruling R44): the total less it prints beside. */
  paper: number | null;
}

/** One addend of a route's total: a tag at the end, or a part of the lease figure. */
interface Part {
  t: Term;
  sign: 1 | -1;
}

interface Ctx {
  fy: boolean;
  reading: Reading;
  lease: LeaseFig;
  ch: Record<string, CheckOut>;
  leaseIn: LeaseContain;
  expand: (t: Term) => Expansion;
  tol: Tol;
  /** ShortTermBorrowings and CommercialPaper filed at fiscal year-ends only: non-zero at n of m year-ends. */
  yearEndOnly: Map<Short, { nonZero: number; fyCount: number }>;
}

interface Piece {
  id: string;
  /** The piece's own line is tagged at the end. */
  primaryOk: boolean;
  strictOk: boolean;
  lenientOk: boolean;
  why: string | null;
  value: number;
  lenient: number;
  terms: string[];
  marks: string[];
  read: string[];
  parts: Part[];
  leaseWant: 'cur' | 'non' | null;
  leaseHeld: boolean;
  /** Read as 0, this line holds a current line too (n3 with no LTDC to take off), so it pairs only with a missing current line. */
  holdsCurrent: boolean;
  /** The paper added beside ShortTermBorrowings where no check shows it inside or beside (ruling R44), else 0. */
  paper: number;
}

function startPiece(id: string, primary: Short, ctx: Ctx): Piece {
  const v = valueOf(ctx.reading, primary);
  const ok = v !== undefined;
  return {
    id,
    primaryOk: ok,
    strictOk: ok,
    lenientOk: ok,
    why: ok ? null : `no ${primary}`,
    value: v ?? 0,
    lenient: v ?? 0,
    terms: [ok ? `${primary} ${mm(v)}` : `${primary} n/a (read as 0)`],
    marks: [],
    read: [primary],
    parts: ok ? [{ t: primary, sign: 1 }] : [],
    leaseWant: null,
    leaseHeld: false,
    holdsCurrent: false,
    paper: 0,
  };
}

/** A mark where the containment was not checked at the end itself. */
function containMark(what: string, c: Contain): string | null {
  if (c.by === UNCHECKED) return `${what} unchecked, added`;
  if (c.yearEnd) {
    return `${what} ${c.v} by year-end relation ${c.yearEnd} (${c.by})`;
  }
  return null;
}

function pushRead(p: Piece, c: Contain): void {
  if (c.by !== UNCHECKED) p.read.push(c.by);
}

/** Where ShortTermBorrowings and CommercialPaper are two figures: whether the paper is shown inside the borrowings. */
type Paper =
  | { inside: true; yearEnd: string | null }
  | { inside: false; open: boolean; mark: string };

/**
 * Ruling R44. ShortTermBorrowings may hold the paper: where the two differ,
 * STB = CP + OtherShortTermBorrowings shows it inside (KO 2019-12-31: 10,994 =
 * 10,007 + 987), at the end or by the year-end relation. Where that check
 * can't run or differs, nothing shows the paper inside or beside, so both are
 * added, as the plan's default has it. That is open only where STB is above a
 * non-zero CP, the one case where the paper could sit inside.
 */
function paperInStb(ctx: Ctx, stb: number, cp: number): Paper {
  const c = ctx.ch['STB=CP+OSTB'];
  if (c?.verdict === 'holds') return { inside: true, yearEnd: c.yearEnd };
  const mark =
    c?.verdict === 'differs'
      ? `CP vs STB: STB differs from CP + OSTB (${signedMm(c.diff ?? 0)})`
      : 'CP vs STB unchecked';
  return { inside: false, open: stb > cp && cp > 0, mark };
}

/** Adds ShortTermBorrowings and CommercialPaper where tagged and not inside the line. */
function addExtras(p: Piece, line: ExtraLine, ctx: Ctx): void {
  const stb = valueOf(ctx.reading, 'STB');
  const cp = valueOf(ctx.reading, 'CP');
  const stbIn = containExtra(line, 'STB', ctx);
  const cpIn = containExtra(line, 'CP', ctx);
  let addStb = stb !== undefined && stbIn.v !== 'inside';
  let addCp = cp !== undefined && cpIn.v !== 'inside';
  const sameFigure =
    stb !== undefined &&
    cp !== undefined &&
    ctx.ch['STB~CP']?.verdict === 'holds';
  if (sameFigure) {
    // One figure under two tags: inside when either is, else added once.
    const insideAny = stbIn.v === 'inside' || cpIn.v === 'inside';
    addStb = !insideAny;
    addCp = false;
    p.marks.push(insideAny ? 'CP = STB, inside' : 'CP = STB, added once');
  }
  const paper =
    !sameFigure && stb !== undefined && cp !== undefined
      ? paperInStb(ctx, stb, cp)
      : null;
  const paperMarks: string[] = [];
  if (paper) p.read.push('STB=CP+OSTB', 'OSTB');
  if (paper?.inside) {
    // The paper goes where ShortTermBorrowings goes: inside the line with it, or added within it.
    addCp = false;
    const ye = paper.yearEnd ? `, by year-end relation ${paper.yearEnd}` : '';
    paperMarks.push(`CP inside STB (STB = CP + OSTB${ye})`);
  } else if (paper?.open && addCp) {
    // STB is added beside the paper or sits inside the line by a check: either
    // way the paper added may be inside it.
    p.paper = cp ?? 0;
    paperMarks.push(paper.mark);
  }
  const extras = [
    { x: 'STB' as const, value: stb, add: addStb, c: stbIn },
    { x: 'CP' as const, value: cp, add: addCp, c: cpIn },
  ];
  for (const { x, value, add, c } of extras) {
    if (value === undefined) {
      const ye = ctx.yearEndOnly.get(x);
      if (ye && !ctx.fy) {
        p.marks.push(
          `${x} filed at year-ends only (non-zero at ${ye.nonZero} of ${ye.fyCount}), not added`,
        );
      }
      continue;
    }
    p.read.push(x);
    pushRead(p, c);
    const mark = containMark(x, c);
    // The paper's own mark says nothing where it goes with STB.
    const withStb = x === 'CP' && (sameFigure || paper?.inside === true);
    if (mark && !withStb) p.marks.push(mark);
    if (!add) continue;
    p.value += value;
    p.lenient += value;
    p.terms.push(`${x} ${mm(value)}`);
    p.parts.push({ t: x, sign: 1 });
  }
  p.marks.push(...paperMarks);
}

const CURRENT_PRIMARY: Record<CurrentId, Short> = {
  c1: 'CMBC',
  c2: 'DC',
  c3: 'LTDC',
};
const NONCURRENT_PRIMARY: Record<NoncurrentId, Short> = {
  n1: 'CMB',
  n2: 'LTDN',
  n3: 'LTD',
};
const TOTAL_PRIMARY: Record<TotalId, Short> = {
  t1: 'DCLO',
  t2: 'CMBT',
  t3: 'DLS',
  t4: 'LTD',
};

function currentPiece(id: CurrentId, ctx: Ctx): Piece {
  const p = startPiece(id, CURRENT_PRIMARY[id], ctx);
  if (id === 'c1') p.leaseHeld = true;
  if (id === 'c3') {
    const c = ctx.leaseIn.c3;
    pushRead(p, c);
    if (c.v === 'inside') p.leaseHeld = true;
    else p.leaseWant = 'cur';
    const mark = containMark('current lease vs LTDC', c);
    if (mark) p.marks.push(mark);
  }
  addExtras(p, id, ctx);
  return p;
}

function takeOff(p: Piece, t: Term, value: number, term: string): void {
  p.value -= value;
  p.lenient -= value;
  p.terms.push(term);
  p.parts.push({ t, sign: -1 });
}

function failStrict(p: Piece, why: string, term: string): void {
  if (p.strictOk) p.why = why;
  p.strictOk = false;
  p.terms.push(term);
}

/**
 * n3 is LongTermDebt less LongTermDebtCurrent, and less what else LongTermDebt
 * holds that is not non-current debt: the ShortTermBorrowings or
 * CommercialPaper its nesting check finds inside it beyond LongTermDebtCurrent
 * (AMZN: LongTermDebt = the two parts + ShortTermBorrowings), and the current
 * lease where it holds the leases (LTD~withLeases) and LongTermDebtCurrent
 * doesn't hold that lease (GOOGL 2019-12-31). The current route adds those
 * itself. Where LongTermDebtCurrent is missing and LongTermDebt's makeup
 * holds the combined current line (FDX 2013-05-31: LTD = CMBC + CMB), n3 read
 * as 0 is the whole of LongTermDebt: c3 + n3 (and c2 + n3 with no DC) read
 * that way is the total, while c1 + n3 would count the current line twice, so
 * a present current line blocks the read-as-0 total.
 */
function n3TakeOffs(p: Piece, ctx: Ctx): void {
  const ltdc = valueOf(ctx.reading, 'LTDC');
  const ltd = ctx.expand('LTD');
  p.read.push('LTDC');
  if (ltdc === undefined) {
    const held = (['CMBC', 'DC'] as const).filter(
      (t) => (ltd.parts.get(t) ?? 0) > 0,
    );
    if (held.length === 0) {
      failStrict(p, 'no LTDC to subtract', '− LTDC n/a (read as 0)');
    } else {
      failStrict(
        p,
        `no LTDC to subtract; read as 0, n3 is all of LTD, which holds ${held.join(' and ')} (${ltd.by.join(', then ')}), so it pairs only with a missing current line`,
        '− LTDC n/a (read as 0)',
      );
      p.holdsCurrent = true;
    }
  } else {
    takeOff(p, 'LTDC', ltdc, `− LTDC ${mm(ltdc)}`);
  }
  const beyond = new Map(ltd.parts);
  addParts(beyond, ctx.expand('LTDC').parts, -1);
  for (const x of ['STB', 'CP'] as const) {
    const v = valueOf(ctx.reading, x);
    if (v === undefined || (beyond.get(x) ?? 0) <= 0) continue;
    p.read.push(x, ...ltd.by);
    takeOff(p, x, v, `− ${x} ${mm(v)} (inside LTD)`);
  }
  if (ctx.leaseIn.n3.by !== 'LTD~withLeases' || ctx.leaseIn.c3.v === 'inside') {
    return;
  }
  const lease = ctx.lease;
  if (lease.state === 'missing') {
    failStrict(
      p,
      `LTD holds the leases, and the current lease to take off is missing: ${lease.text}`,
      '− current lease n/a (read as 0)',
    );
  } else if (lease.state === 'zero') {
    p.terms.push('− current lease 0');
  } else if (lease.state === 'zero-combined') {
    const z = combinedZero('cur', ctx.ch);
    if (z.ok) {
      p.terms.push('− current lease 0');
      if (z.mark) p.marks.push(z.mark);
    } else {
      failStrict(
        p,
        `LTD holds the leases, and ${z.why}`,
        '− current lease n/a (read as 0)',
      );
    }
  } else if (lease.parts) {
    const cur = lease.cur ?? 0;
    takeOff(p, 'LeaseC', cur, `− current lease ${mm(cur)}`);
    if (lease.state === 'carried') p.marks.push(`lease ${lease.text}`);
  } else {
    failStrict(
      p,
      'LTD holds the leases, and only the lease total is tagged (the current part to take off is unknown)',
      '− current lease n/a (read as 0)',
    );
  }
}

function noncurrentPiece(id: NoncurrentId, ctx: Ctx): Piece {
  const primary = NONCURRENT_PRIMARY[id];
  const p = startPiece(id, primary, ctx);
  if (id === 'n1') {
    p.leaseHeld = true;
    return p;
  }
  if (id === 'n3' && p.primaryOk) n3TakeOffs(p, ctx);
  const c = id === 'n2' ? ctx.leaseIn.n2 : ctx.leaseIn.n3;
  pushRead(p, c);
  if (c.v === 'inside') p.leaseHeld = true;
  else p.leaseWant = 'non';
  const mark = containMark(`non-current lease vs ${primary}`, c);
  if (mark) p.marks.push(mark);
  return p;
}

interface LeaseAdd {
  strictOk: boolean;
  lenientOk: boolean;
  /**
   * The route's current part counts. False only where the lease is missing,
   * where `zero-combined` can't show the current side's 0, and wherever only
   * the lease total is tagged and the other line holds part of it: the
   * current part is then dropped, even where the current line holds its
   * lease and only the non-current part is unknown. Under `zero-combined` it
   * can hold while the non-current side is missing.
   */
  curOk: boolean;
  why: string | null;
  value: number;
  lenient: number;
  curPart: number;
  term: string | null;
  mark: string | null;
  parts: Part[];
}

const NO_LEASE: LeaseAdd = {
  strictOk: true,
  lenientOk: true,
  curOk: true,
  why: null,
  value: 0,
  lenient: 0,
  curPart: 0,
  term: null,
  mark: null,
  parts: [],
};

type LeaseSide = 'cur' | 'non';

/** Each side's combined debt-and-lease line, its plain debt line, and the check that sets the two side by side. */
const SIDE_LINES: Record<
  LeaseSide,
  { name: string; combined: Short; plain: Short; check: string }
> = {
  cur: { name: 'current', combined: 'CMBC', plain: 'LTDC', check: 'LTDC~CMBC' },
  non: {
    name: 'non-current',
    combined: 'CMB',
    plain: 'LTDN',
    check: 'LTDN~CMB',
  },
};

/**
 * Ruling R43. Under `zero-combined` no lease fact is filed and a combined
 * debt-and-lease line is, so the leases sit in the combined lines. A side's
 * lease is 0 only where a filed line shows it: that side's combined line
 * equals its plain line within the reading's tolerance, STB and CP left out
 * (the check's plain verdict), at the end or by the year-end relation. Where
 * the two differ, the gap is what a route reading the plain line leaves out
 * (KR 2014-02-01: CMB 9,654 is 490 over LTDN 9,164). Where they can't be set
 * side by side, nothing shows the 0 either (R-ACCH 2026-09-30 files CMB and
 * LTDC, and no CMBC). Either way that side's lease is missing. A route that
 * reads a side's combined line holds that side's lease and never asks.
 */
function combinedZero(
  side: LeaseSide,
  ch: Record<string, CheckOut>,
): { ok: true; mark: string | null } | { ok: false; why: string } {
  const s = SIDE_LINES[side];
  const c = ch[s.check];
  if (c?.plain === 'holds') {
    const mark = c.yearEnd
      ? `${s.name} lease 0 by year-end relation ${c.yearEnd} (${s.combined} = ${s.plain})`
      : null;
    return { ok: true, mark };
  }
  const lead = `the ${s.name} lease is missing: no lease fact within ${CARRY_DAYS} days either side, and`;
  if (c?.plain === 'differs' && c.lhs !== null && c.plainDiff !== null) {
    const combined = c.lhs - c.plainDiff;
    const gap = combined - c.lhs;
    const at = c.yearEnd ? ` at the year-end ${c.yearEnd}` : '';
    const word = gap > 0 ? 'over' : 'under';
    return {
      ok: false,
      why: `${lead} ${s.combined} ${mm(combined)} is ${mm(Math.abs(gap))} ${word} ${s.plain} ${mm(c.lhs)}${at}`,
    };
  }
  const none = c?.missing.length ? c.missing.join(' and ') : s.combined;
  return {
    ok: false,
    why: `${lead} ${s.combined} can't be set beside ${s.plain} (no ${none})`,
  };
}

/** The lease addend under `zero-combined`: each side the route wants is 0 where a filed line shows it, else missing. */
function combinedZeroAddend(
  wantCur: boolean,
  wantNon: boolean,
  lease: LeaseFig,
  ch: Record<string, CheckOut>,
): LeaseAdd {
  const sides: LeaseSide[] = [];
  if (wantCur) sides.push('cur');
  if (wantNon) sides.push('non');
  const marks = [`lease ${lease.text}`];
  const shown: LeaseSide[] = [];
  const missing: LeaseSide[] = [];
  const whys: string[] = [];
  for (const side of sides) {
    const z = combinedZero(side, ch);
    if (z.ok) {
      shown.push(side);
      if (z.mark) marks.push(z.mark);
    } else {
      missing.push(side);
      whys.push(z.why);
    }
  }
  const mark = marks.join('; ');
  if (missing.length === 0) return { ...NO_LEASE, term: 'lease 0', mark };
  const names = (list: LeaseSide[]): string =>
    list.map((x) => SIDE_LINES[x].name).join(' + ');
  const terms = [`lease ${names(missing)} n/a (read as 0)`];
  if (shown.length > 0) terms.unshift(`lease ${names(shown)} 0`);
  return {
    ...NO_LEASE,
    strictOk: false,
    curOk: !missing.includes('cur'),
    why: whys.join('; '),
    term: terms.join(' + '),
    mark,
  };
}

/** The lease addend a route takes, by Task 13b's figure. */
function leaseAddend(
  wantCur: boolean,
  wantNon: boolean,
  curHeld: boolean,
  nonHeld: boolean,
  lease: LeaseFig,
  ch: Record<string, CheckOut>,
): LeaseAdd {
  if (!wantCur && !wantNon) return NO_LEASE;
  if (lease.state === 'missing') {
    return {
      ...NO_LEASE,
      strictOk: false,
      curOk: false,
      why: `lease figure ${lease.text}`,
      term: 'lease n/a (read as 0)',
    };
  }
  if (lease.state === 'zero') {
    return { ...NO_LEASE, term: 'lease 0', mark: `lease ${lease.text}` };
  }
  if (lease.state === 'zero-combined') {
    return combinedZeroAddend(wantCur, wantNon, lease, ch);
  }
  const carried = lease.state === 'carried' ? `lease ${lease.text}` : null;
  const tags = lease.read.join('+');
  if (lease.parts) {
    const cur = wantCur ? (lease.cur ?? 0) : 0;
    const non = wantNon ? (lease.noncur ?? 0) : 0;
    const which = [wantCur ? 'current' : '', wantNon ? 'non-current' : '']
      .filter(Boolean)
      .join(' + ');
    const parts: Part[] = [];
    if (wantCur) parts.push({ t: 'LeaseC', sign: 1 });
    if (wantNon) parts.push({ t: 'LeaseN', sign: 1 });
    return {
      ...NO_LEASE,
      value: cur + non,
      lenient: cur + non,
      curPart: cur,
      term: `lease ${which} ${mm(cur + non)} (${tags})`,
      mark: carried,
      parts,
    };
  }
  const otherHolds =
    (wantCur && !wantNon && nonHeld) || (wantNon && !wantCur && curHeld);
  if (otherHolds) {
    // The part this route needs is unknown: strict can't build; lenient reads it as 0.
    const part = wantCur ? 'current' : 'non-current';
    return {
      ...NO_LEASE,
      strictOk: false,
      curOk: false,
      why: `only the lease total is tagged, and the other line already holds part of it (the ${part} part is unknown)`,
      term: `lease ${part} n/a (read as 0)`,
    };
  }
  return {
    ...NO_LEASE,
    value: lease.total ?? 0,
    lenient: lease.total ?? 0,
    term: `lease total ${mm(lease.total)} (${tags})`,
    mark: carried ? `${carried}; total once` : 'lease total, once',
    parts: [{ t: 'LeaseT', sign: 1 }],
  };
}

/**
 * A route's total. Read as 0, a pairing needs one of its two lines (META
 * 2025-03-31 tags `LongTermDebtNoncurrent` and no current line: c3 + n2 reads
 * the missing `LongTermDebtCurrent` as 0); a total route needs its line. A
 * line that, read as 0, holds the current line too (n3 below) pairs only with
 * a missing current line.
 */
function routeOut(
  id: string,
  pieces: Piece[],
  add: LeaseAdd,
  current: number | null,
): RouteOut {
  const strictOk = pieces.every((p) => p.strictOk) && add.strictOk;
  const lenientOk =
    (pieces.length > 1
      ? pieces.some((p) => p.primaryOk) &&
        !pieces.some(
          (p) => p.holdsCurrent && pieces.some((q) => q !== p && q.primaryOk),
        )
      : pieces.every((p) => p.lenientOk)) && add.lenientOk;
  const strict = pieces.reduce((a, p) => a + p.value, add.value);
  const lenient = pieces.reduce((a, p) => a + p.lenient, add.lenient);
  const why = pieces.find((p) => !p.strictOk)?.why ?? add.why;
  const terms = pieces.flatMap((p) => p.terms);
  if (add.term) terms.push(add.term);
  const marks = pieces.flatMap((p) => p.marks);
  if (add.mark) marks.push(add.mark);
  const paper = pieces.reduce((a, p) => a + p.paper, 0);
  return {
    id,
    strict: strictOk ? strict : null,
    lenient: lenientOk ? lenient : null,
    why: strictOk ? null : why,
    formula: terms.join(' + ').replaceAll('+ −', '−'),
    current,
    marks,
    read: [...new Set(pieces.flatMap((p) => p.read))],
    parts: [...pieces.flatMap((p) => p.parts), ...add.parts],
    paper: paper > 0 ? paper : null,
  };
}

function copyPiece(p: Piece): Piece {
  return {
    ...p,
    terms: [...p.terms],
    marks: [...p.marks],
    read: [...p.read],
    parts: [...p.parts],
  };
}

function pairRoute(c: Piece, n: Piece, ctx: Ctx): RouteOut {
  const add = leaseAddend(
    c.leaseWant === 'cur',
    n.leaseWant === 'non',
    c.leaseHeld,
    n.leaseHeld,
    ctx.lease,
    ctx.ch,
  );
  const current = c.strictOk && add.curOk ? c.value + add.curPart : null;
  return routeOut(`${c.id}+${n.id}`, [c, n], add, current);
}

function totalRoute(id: TotalId, ctx: Ctx): RouteOut {
  const primary = TOTAL_PRIMARY[id];
  const p = startPiece(id, primary, ctx);
  let add = NO_LEASE;
  if (id === 't3' || id === 't4') {
    const c = id === 't3' ? ctx.leaseIn.t3 : ctx.leaseIn.t4;
    if ('v' in c) {
      pushRead(p, c);
      const mark = containMark(`lease vs ${primary}`, c);
      if (mark) p.marks.push(mark);
      if (c.v !== 'inside') {
        add = leaseAddend(true, true, false, false, ctx.lease, ctx.ch);
      }
    } else {
      // The line equals a current part plus a non-current part: each part's lease goes in unless that part holds it.
      pushRead(p, c.cur);
      pushRead(p, c.non);
      const curMark = containMark('current lease', c.cur);
      const nonMark = containMark('non-current lease', c.non);
      if (curMark) p.marks.push(curMark);
      if (nonMark) p.marks.push(nonMark);
      add = leaseAddend(
        c.cur.v !== 'inside',
        c.non.v !== 'inside',
        c.cur.v === 'inside',
        c.non.v === 'inside',
        ctx.lease,
        ctx.ch,
      );
    }
  }
  addExtras(p, id, ctx);
  return routeOut(id, [p], add, null);
}

/** t5, for a REIT: the tagged ones of NP, SD, UD, LOC, LP and CP, each checked against the others for nesting. */
function reitRoute(ctx: Ctx): RouteOut {
  const v = (s: Short): number => valueOf(ctx.reading, s) ?? 0;
  const tagged = REIT_SHORTS.filter(
    (s) => valueOf(ctx.reading, s) !== undefined,
  ).sort((a, b) => Math.abs(v(b)) - Math.abs(v(a)));
  if (tagged.length === 0) {
    return {
      id: 't5',
      strict: null,
      lenient: null,
      why: 'none of NP, SD, UD, LOC, LP, CP',
      formula: '',
      current: null,
      marks: [],
      read: [...REIT_SHORTS],
      parts: [],
      paper: null,
    };
  }
  const sum = (xs: readonly Short[]): number =>
    xs.reduce((a, s) => a + v(s), 0);
  const dropped = new Set<Short>();
  const marks: string[] = [];
  for (const x of tagged) {
    if (dropped.has(x)) continue;
    const others = tagged.filter((s) => s !== x && !dropped.has(s));
    let match: Short[] | null = null;
    for (const subset of subsetsOf(others)) {
      if (differs(v(x), sum(subset), ctx.tol)) continue;
      if (!match || subset.length > match.length) match = subset;
    }
    if (match) {
      for (const s of match) dropped.add(s);
      marks.push(`${x} holds ${match.join('+')}`);
    }
  }
  const kept = tagged.filter((s) => !dropped.has(s));
  let total = sum(kept);
  const terms = kept.map((s) => `${s} ${mm(v(s))}`);
  const parts: Part[] = kept.map((s) => ({ t: s, sign: 1 }));
  const stb = valueOf(ctx.reading, 'STB');
  let open: number | null = null;
  if (stb !== undefined) {
    // STB is the sum of tags read, or a tag read holds STB with others.
    const isSum = subsetsOf(kept).some((s) => !differs(stb, sum(s), ctx.tol));
    const isHeld = kept.some((x) =>
      [[], ...subsetsOf(kept.filter((s) => s !== x))].some(
        (s) => !differs(v(x), stb + sum(s), ctx.tol),
      ),
    );
    if (isSum || isHeld) marks.push('STB matches the tags read, not added');
    else {
      total += stb;
      terms.push(`STB ${mm(stb)}`);
      parts.push({ t: 'STB', sign: 1 });
      marks.push('STB unchecked, added');
      // Ruling R44, as for the other routes: the paper goes with STB where STB holds it.
      const at = kept.indexOf('CP');
      const paper = at >= 0 ? paperInStb(ctx, stb, v('CP')) : null;
      if (paper?.inside) {
        total -= v('CP');
        terms.splice(at, 1);
        parts.splice(at, 1);
        marks.push('CP inside STB (STB = CP + OSTB), not added');
      } else if (paper?.open) {
        open = v('CP');
        marks.push(paper.mark);
      }
    }
  }
  return {
    id: 't5',
    strict: total,
    lenient: total,
    why: null,
    formula: terms.join(' + '),
    current: null,
    marks,
    read: stb === undefined ? [...tagged] : [...tagged, 'STB'],
    parts,
    paper: open,
  };
}

function buildRoutes(ctx: Ctx, allowed: readonly string[]): RouteOut[] {
  const out: RouteOut[] = [];
  const curr = new Map(CURRENT_IDS.map((id) => [id, currentPiece(id, ctx)]));
  const non = new Map(
    NONCURRENT_IDS.map((id) => [id, noncurrentPiece(id, ctx)]),
  );
  for (const id of allowed) {
    if (id === 't5') {
      out.push(reitRoute(ctx));
      continue;
    }
    if (id.startsWith('t')) {
      out.push(totalRoute(id as TotalId, ctx));
      continue;
    }
    const [cId, nId] = id.split('+') as [CurrentId, NoncurrentId];
    const c = curr.get(cId);
    const n = non.get(nId);
    if (c && n) out.push(pairRoute(copyPiece(c), copyPiece(n), ctx));
  }
  return out;
}

// ── The double-count check ────────────────────────────────────────────────────

/** The three readings the routes are built from at an end. */
type ReadingName = 'last-filed FT' | 'last-filed 1M' | 'own filing';

/** A fact one route's total counts more than once. */
interface DoubleCount {
  reading: ReadingName;
  route: string;
  /** The total checked: built (every addend present), or read as 0 where it can't build. */
  total: 'built' | 'read as 0';
  /** "STB 380 x2 [accession]" per fact. */
  facts: string[];
}

/** A line whose makeup, followed down, holds one term more than once. */
interface RepeatedTerm {
  reading: ReadingName;
  line: Short;
  /** "LeaseT x2, STB x2". */
  terms: string;
  /** The checks used, outermost first. */
  by: string[];
}

function termAmount(t: Term, ctx: Ctx): number | undefined {
  if (t === 'LeaseC') return ctx.lease.cur ?? undefined;
  if (t === 'LeaseN') return ctx.lease.noncur ?? undefined;
  if (t === 'LeaseT') return ctx.lease.total ?? undefined;
  return valueOf(ctx.reading, t);
}

/**
 * Every route's addends, each written as what it holds by the checks that
 * hold at the end (`makeExpander`): a fact (one tag at the end, so one
 * accession) or lease part that feeds more addends than it is taken off by is
 * printed. It runs on the built totals and, where a route can't build, on its
 * read-as-0 total (the same addends, a missing one absent), for each reading
 * it is given. It flags a fact counted more than once only: a fact that a
 * take-off nets to 0, so that the total leaves it out, is not seen. An addend
 * holds a fact once, however its checks write it: where one
 * line's makeup holds a term twice (`repeatedTerms`, DUK 2011-12-31's
 * DebtAndCapitalLeaseObligations), the checks can't both be right, and that
 * is printed apart. ShortTermBorrowings and CommercialPaper count as one fact
 * where STB~CP shows them one figure, and ShortTermBorrowings holds the paper
 * where STB=CP+OSTB shows it inside (ruling R44), so a route adding both
 * would print the paper twice. Where no check shows the paper inside or
 * beside STB, it can't see a count twice: `paperOpen` lists those apart. This
 * stands in for a test of the route logic (task review finding 15): AMZN's
 * c3 + n3 once counted its ShortTermBorrowings twice, once inside LongTermDebt
 * and once added.
 */
function doubleCounts(
  routes: readonly RouteOut[],
  ctx: Ctx,
  reading: ReadingName,
): DoubleCount[] {
  const both =
    valueOf(ctx.reading, 'STB') !== undefined &&
    valueOf(ctx.reading, 'CP') !== undefined;
  const twins = both && ctx.ch['STB~CP']?.verdict === 'holds';
  const paperIn = both && !twins && ctx.ch['STB=CP+OSTB']?.verdict === 'holds';
  const out: DoubleCount[] = [];
  for (const r of routes) {
    if (r.strict === null && r.lenient === null) continue;
    const net: Parts = new Map();
    for (const part of r.parts) {
      const held: Parts = new Map();
      for (const [t, n] of ctx.expand(part.t).parts) {
        if (n <= 0) continue;
        held.set(twins && t === 'CP' ? 'STB' : t, 1);
        if (paperIn && t === 'STB') held.set('CP', 1);
      }
      addParts(net, held, part.sign);
    }
    const facts: string[] = [];
    for (const [t, n] of net) {
      const amount = termAmount(t, ctx);
      if (n <= 1 || amount === undefined || amount === 0) continue;
      const fact = t.startsWith('Lease')
        ? null
        : ctx.reading.get(TAG[t as Short]);
      const accn = fact ? ` [${fact.accn}]` : '';
      facts.push(`${t} ${mm(amount)} x${n}${accn}`);
    }
    if (facts.length === 0) continue;
    const total = r.strict === null ? 'read as 0' : 'built';
    out.push({ reading, route: r.id, total, facts });
  }
  return out;
}

function doubleText(d: readonly DoubleCount[]): string {
  return d
    .map((x) => {
      const as = x.total === 'read as 0' ? ', read as 0' : '';
      return `${x.route} (${x.reading}${as}): ${x.facts.join(', ')}`;
    })
    .join('; ');
}

/** An end where routes add both STB and CP, STB above a non-zero CP, and no check shows the paper inside or beside STB (ruling R44). */
interface PaperOpen {
  reading: ReadingName;
  stb: number;
  cp: number;
  /** "CP vs STB unchecked", or how STB differs from CP + OSTB. */
  mark: string;
  /** The routes (built or read as 0) that add both, each with its total and the total with CP read as inside STB. */
  routes: string[];
}

function paperOpen(
  routes: readonly RouteOut[],
  ctx: Ctx,
  reading: ReadingName,
): PaperOpen[] {
  const stb = valueOf(ctx.reading, 'STB');
  const cp = valueOf(ctx.reading, 'CP');
  if (stb === undefined || cp === undefined) return [];
  const paper = paperInStb(ctx, stb, cp);
  if (paper.inside) return [];
  const list = routes.flatMap((r) => {
    const total = r.strict ?? r.lenient;
    if (r.paper === null || total === null) return [];
    const as = r.strict === null ? ' read as 0' : '';
    return [`${r.id}${as} ${mm(total)}, ${mm(total - r.paper)} with CP inside`];
  });
  if (list.length === 0) return [];
  return [{ reading, stb, cp, mark: paper.mark, routes: list }];
}

const PAPER_HEAD =
  'CP MAY BE COUNTED TWICE (added beside a larger STB; no check shows it inside or beside)';

function paperText(p: readonly PaperOpen[]): string {
  return p
    .map(
      (x) =>
        `${x.reading}: STB ${mm(x.stb)}, CP ${mm(x.cp)}, ${x.mark}; ${x.routes.join('; ')}`,
    )
    .join(' | ');
}

/**
 * The tagged lines whose makeup, followed down, holds a term more than once:
 * two checks that each fit within the tolerance but can't both be right
 * (DUK 2011-12-31: DCLO = LTD + lease + STB, and LTD = its parts + lease +
 * STB). `containExtra` still reads such a makeup, so a route resting on one
 * is listed with it.
 */
function repeatedTerms(ctx: Ctx, reading: ReadingName): RepeatedTerm[] {
  const out: RepeatedTerm[] = [];
  for (const line of Object.keys(DECOMPOSE) as Short[]) {
    if (valueOf(ctx.reading, line) === undefined) continue;
    const exp = ctx.expand(line);
    const twice = [...exp.parts].filter(([, n]) => n > 1);
    if (twice.length === 0) continue;
    out.push({
      reading,
      line,
      terms: twice.map(([t, n]) => `${t} x${n}`).join(', '),
      by: exp.by,
    });
  }
  return out;
}

function repeatText(r: readonly RepeatedTerm[]): string {
  return r
    .map(
      (x) =>
        `${x.line} (${x.reading}) holds ${x.terms}, by ${x.by.join(', then ')}`,
    )
    .join('; ');
}

/** Building routes grouped by total: a new group when a total differs from the group's first at the tolerance. */
function groupTotals(
  routes: readonly RouteOut[],
  tol: Tol,
): { ids: string[]; total: number }[] {
  const built = routes
    .filter((r) => r.strict !== null)
    .map((r) => ({ id: r.id, total: r.strict ?? 0 }))
    .sort((a, b) => a.total - b.total);
  const groups: { ids: string[]; total: number }[] = [];
  for (const r of built) {
    const g = groups.at(-1);
    if (g && !differs(g.total, r.total, tol)) g.ids.push(r.id);
    else groups.push({ ids: [r.id], total: r.total });
  }
  return groups;
}

function groupsText(groups: { ids: string[]; total: number }[]): string {
  return groups.map((g) => `{${g.ids.join(' ')}} ${mm(g.total)}`).join(' vs ');
}

/** A current route's current part at an end: from the first of its pairings that builds. */
function currentOf(ev: EndOut, c: CurrentId): number | null {
  for (const n of NONCURRENT_IDS) {
    const r = ev.routes.find((x) => x.id === `${c}+${n}`);
    if (r?.current != null) return r.current;
  }
  return null;
}

// ── One filer: load ───────────────────────────────────────────────────────────

interface Loaded {
  filer: Filer;
  sub: SubmissionsProjection | null;
  sic: string | null;
  type: CompanyType;
  typeWhy: string;
  cf: {
    status: number;
    error: string | null;
    bytes: number;
    ms: number;
    ttfbMs: number;
    fromCache: boolean;
    fetchedAt: string;
  };
  facts: Facts | null;
}

async function loadFiler(
  f: Filer,
  sub: SubmissionsProjection | null,
): Promise<Loaded> {
  const got = await secJson(
    `/api/xbrl/companyfacts/CIK${f.cik}.json`,
    FACTS_TIMEOUT_MS,
  );
  const sic = sub?.sic ?? null;
  const fromSic = typeFromSic(sic);
  const type = f.typeOverride?.type ?? fromSic;
  const typeWhy = f.typeOverride
    ? `SIC ${sic ?? 'blank'} gives ${fromSic}; ${f.typeOverride.why}`
    : `SIC ${sic ?? 'blank'}`;
  return {
    filer: f,
    sub,
    sic,
    type,
    typeWhy,
    cf: {
      status: got.status,
      error: got.error,
      bytes: got.meta?.bytes ?? 0,
      ms: got.meta?.ms ?? 0,
      ttfbMs: got.meta?.ttfbMs ?? 0,
      fromCache: got.meta?.fromCache ?? false,
      fetchedAt: got.meta?.fetchedAt ?? '',
    },
    facts: got.body ? extractFacts(got.body) : null,
  };
}

// ── One filer: analyze ────────────────────────────────────────────────────────

interface EndOut {
  end: string;
  fy: boolean;
  recent: boolean;
  own: Filing | null;
  lease: LeaseFig;
  checks: Record<string, CheckOut>;
  checksTight: Record<string, CheckOut>;
  routes: RouteOut[];
  /** route id -> strict total at the 1M tolerance */
  routesTight: Record<string, number | null>;
  /** The own filing's reading: route id -> strict total (FT); null with no own filing. */
  ownRoutes: Record<string, number | null> | null;
  ownLease: LeaseFig | null;
  ownConflicts: string[];
  /** Accessions the last-filed reading's route and check-only tags come from. */
  accns: string[];
  /** At a mixed end, the route and check-only tags read from another filing than the end's own. */
  mixTags: string[];
  /** Route and check-only tags whose last-filed and own values differ (or one is absent). */
  readingDiffs: { tag: string; last: number | null; own: number | null }[];
  /** Route-tag facts the last-filed reading takes from a filing made before the end itself. */
  early: { tag: string; value: number; form: string; filed: string }[];
  gaps: { tag: string; value: number; category: string }[];
  /** Every type-allowed route reads 0 or can't build. */
  noDebt: boolean;
  /** Routes, built or read as 0, that count a fact more than once, in each of the three readings. */
  doubles: DoubleCount[];
  /** Lines whose makeup holds a term more than once, in each of the three readings. */
  repeats: RepeatedTerm[];
  /** Routes adding both STB and CP where no check shows the paper inside or beside STB, in each of the three readings. */
  paperOpen: PaperOpen[];
}

interface TagInv {
  tag: string;
  short: Short | null;
  readByRoute: boolean;
  ends: number;
  forms: string[];
  first: string;
  last: string;
  gaps: string[];
  yearEndOnly: boolean;
  nonZero: number;
}

interface Analysis {
  loaded: Loaded;
  facts: Facts;
  ends: Ends;
  allowed: string[];
  routeTags: Set<string>;
  inventory: TagInv[];
  switches: {
    end: string;
    kind: 'FY' | 'Q';
    added: string[];
    removed: string[];
  }[];
  /** Tag -> how often it is added at a year-end and dropped at the next quarter. */
  fyPairs: Map<string, number>;
  yearEndOnly: Map<Short, { nonZero: number; fyCount: number }>;
  evals: EndOut[];
}

function routeTagsFor(type: CompanyType): Set<string> {
  return new Set(
    SHORTS.filter(
      (s) => !CHECK_ONLY.has(s) && (type === 'reit' || !REIT_ONLY.has(s)),
    ).map((s) => TAG[s]),
  );
}

function inventoryOf(
  facts: Facts,
  ends: Ends,
  routeTags: Set<string>,
): TagInv[] {
  const examined = ends.examined;
  const fy = new Set(ends.fyEnds);
  const out: TagInv[] = [];
  const tags = new Set([
    ...facts.patternTags,
    ...SHORTS.map((s) => TAG[s]).filter((t) => facts.last.has(t)),
  ]);
  for (const tag of tags) {
    const byEnd = facts.last.get(tag);
    if (!byEnd) continue;
    const present = examined.filter((e) => byEnd.has(e.end)).map((e) => e.end);
    const first = present[0];
    const last = present.at(-1);
    if (first === undefined || last === undefined) continue;
    const gaps = examined
      .filter((e) => e.end > first && e.end < last && !byEnd.has(e.end))
      .map((e) => e.end);
    const forms = new Set<string>();
    const inWindow = new Set(present);
    for (const r of facts.rows.get(tag) ?? []) {
      if (inWindow.has(r.end)) forms.add(r.form);
    }
    const quartersAfter = examined.some(
      (e) => !e.fy && e.recent && e.end > first,
    );
    out.push({
      tag,
      short: SHORT_OF.get(tag) ?? null,
      readByRoute: routeTags.has(tag),
      ends: present.length,
      forms: [...forms].sort((a, b) => a.localeCompare(b)),
      first,
      last,
      gaps,
      yearEndOnly: quartersAfter && present.every((e) => fy.has(e)),
      nonZero: present.filter((e) => (byEnd.get(e)?.value ?? 0) !== 0).length,
    });
  }
  return out.sort(
    (a, b) =>
      Number(b.readByRoute) - Number(a.readByRoute) ||
      b.ends - a.ends ||
      a.tag.localeCompare(b.tag),
  );
}

function switchesOf(
  facts: Facts,
  ends: Ends,
  inventory: TagInv[],
): { switches: Analysis['switches']; fyPairs: Map<string, number> } {
  const ignore = new Set(
    inventory.filter((t) => t.yearEndOnly).map((t) => t.tag),
  );
  // The debt lines: the route tags but the lease ones (those change with the
  // forms), and every pattern tag that looks like a debt line, read or not.
  const lines = new Set<string>(CORE_SHORTS.map((s) => TAG[s]));
  for (const tag of facts.patternTags) {
    if (gapCategory(tag) === 'possible debt line') lines.add(tag);
  }
  // Each end against the end before (plan Task 6c Step 1).
  const raw: (Analysis['switches'][number] & { i: number })[] = [];
  let before: Set<string> | null = null;
  for (const [i, e] of ends.examined.entries()) {
    const now = new Set<string>(
      [...lines]
        .filter((tag) => facts.last.get(tag)?.has(e.end) && !ignore.has(tag))
        .map(shortName),
    );
    if (before) {
      const prior = before;
      const added = [...now].filter((s) => !prior.has(s));
      const removed = [...prior].filter((s) => !now.has(s));
      if (added.length > 0 || removed.length > 0) {
        raw.push({ i, end: e.end, kind: e.fy ? 'FY' : 'Q', added, removed });
      }
    }
    before = now;
  }
  // A tag added at a year-end and dropped at the next quarter is a 10-K
  // tagging a line the 10-Qs don't: counted per tag, not printed as two switches.
  const fyPairs = new Map<string, number>();
  for (const sw of raw) {
    if (sw.kind !== 'FY') continue;
    const next = raw.find((x) => x.i === sw.i + 1 && x.kind === 'Q');
    if (!next) continue;
    for (const s of [...sw.added]) {
      if (!next.removed.includes(s)) continue;
      sw.added = sw.added.filter((x) => x !== s);
      next.removed = next.removed.filter((x) => x !== s);
      bump(fyPairs, s);
    }
  }
  const switches = raw
    .filter((x) => x.added.length > 0 || x.removed.length > 0)
    .map(({ end, kind, added, removed }) => ({ end, kind, added, removed }));
  return { switches, fyPairs };
}

type MemoKey = 'last-filing' | 'last-tight' | 'own';
type FyMemo = Map<string, { out: CheckOut; end: string; present: Set<Term> }>;

/** The checks at one end, a quarter taking the year-end before's verdict where it can't check one itself. */
function runChecks(
  memo: FyMemo,
  end: string,
  fy: boolean,
  reading: Reading,
  lease: LeaseFig,
  tol: Tol,
): Record<string, CheckOut> {
  const out: Record<string, CheckOut> = {};
  for (const def of CHECKS) {
    let c = evalCheck(def, reading, lease, tol);
    const terms: Term[] = [def.lhs, ...def.candidates.flat(), ...def.optional];
    const present = new Set(
      terms.filter((t) => termValue(t, reading, lease) !== undefined),
    );
    const prior = memo.get(def.id);
    if (
      c.verdict === 'unchecked' &&
      !fy &&
      prior &&
      prior.out.verdict !== 'unchecked' &&
      dayCount(prior.end, end) <= CARRY_DAYS &&
      [...prior.present].some((t) => !present.has(t))
    ) {
      c = { ...prior.out, yearEnd: prior.end };
    }
    if (fy) memo.set(def.id, { out: c, end, present });
    out[def.id] = c;
  }
  return out;
}

function analyze(loaded: Loaded): Analysis | null {
  const facts = loaded.facts;
  if (!facts) return null;
  const ends = endsOf(facts);
  const allowed = allowedRoutes(loaded.type);
  const routeTags = routeTagsFor(loaded.type);
  // What a reading reads: the route tags and the check-only ones, since a
  // check on those moves totals too (R44's STB = CP + OSTB at KO and JPM).
  const readTags = new Set([
    ...routeTags,
    ...[...CHECK_ONLY].map((s) => TAG[s]),
  ]);
  const inventory = inventoryOf(facts, ends, routeTags);
  const yearEndOnly = new Map<Short, { nonZero: number; fyCount: number }>();
  for (const s of ['STB', 'CP'] as const) {
    if (!inventory.find((t) => t.tag === TAG[s])?.yearEndOnly) continue;
    const byEnd = facts.last.get(TAG[s]);
    const fyWith = ends.fyEnds.filter((e) => byEnd?.has(e));
    yearEndOnly.set(s, {
      nonZero: fyWith.filter((e) => (byEnd?.get(e)?.value ?? 0) !== 0).length,
      fyCount: fyWith.length,
    });
  }
  const { switches, fyPairs } = switchesOf(facts, ends, inventory);
  const idx = leaseIndex(facts);
  const memo: Record<MemoKey, FyMemo> = {
    'last-filing': new Map(),
    'last-tight': new Map(),
    own: new Map(),
  };
  const ctxOf = (
    e: EndInfo,
    reading: Reading,
    lease: LeaseFig,
    ch: Record<string, CheckOut>,
    tol: Tol,
  ): Ctx => {
    const leaseIn = containLeases(ch);
    return {
      fy: e.fy,
      reading,
      lease,
      ch,
      leaseIn,
      expand: makeExpander(ch, lease, leaseIn),
      tol,
      yearEndOnly,
    };
  };
  const evals: EndOut[] = [];
  for (const e of ends.examined) {
    const reading = lastReading(facts, e.end);
    const lease = leaseFigure(facts, idx, e.end, null);
    const checks = runChecks(
      memo['last-filing'],
      e.end,
      e.fy,
      reading,
      lease,
      'filing',
    );
    const checksTight = runChecks(
      memo['last-tight'],
      e.end,
      e.fy,
      reading,
      lease,
      'tight',
    );
    const ctx = ctxOf(e, reading, lease, checks, 'filing');
    const routes = buildRoutes(ctx, allowed);
    const doubles = doubleCounts(routes, ctx, 'last-filed FT');
    const repeats = repeatedTerms(ctx, 'last-filed FT');
    const papers = paperOpen(routes, ctx, 'last-filed FT');
    const routesTight: Record<string, number | null> = {};
    const ctxTight = ctxOf(e, reading, lease, checksTight, 'tight');
    const tight = buildRoutes(ctxTight, allowed);
    for (const r of tight) routesTight[r.id] = r.strict;
    doubles.push(...doubleCounts(tight, ctxTight, 'last-filed 1M'));
    repeats.push(...repeatedTerms(ctxTight, 'last-filed 1M'));
    papers.push(...paperOpen(tight, ctxTight, 'last-filed 1M'));
    let ownRoutes: Record<string, number | null> | null = null;
    let ownLease: LeaseFig | null = null;
    let ownConflicts: string[] = [];
    const readingDiffs: EndOut['readingDiffs'] = [];
    if (e.own) {
      const own = ownReading(facts, e.end, e.own);
      ownConflicts = own.conflicts;
      ownLease = leaseFigure(facts, idx, e.end, own.reading);
      const ownChecks = runChecks(
        memo.own,
        e.end,
        e.fy,
        own.reading,
        ownLease,
        'filing',
      );
      ownRoutes = {};
      const ctxOwn = ctxOf(e, own.reading, ownLease, ownChecks, 'filing');
      const ownBuilt = buildRoutes(ctxOwn, allowed);
      for (const r of ownBuilt) ownRoutes[r.id] = r.strict;
      doubles.push(...doubleCounts(ownBuilt, ctxOwn, 'own filing'));
      repeats.push(...repeatedTerms(ctxOwn, 'own filing'));
      papers.push(...paperOpen(ownBuilt, ctxOwn, 'own filing'));
      for (const tag of readTags) {
        const a = reading.get(tag)?.value ?? null;
        const b = own.reading.get(tag)?.value ?? null;
        if (a !== b) readingDiffs.push({ tag, last: a, own: b });
      }
    }
    const readFacts = [...reading.entries()].filter(([tag]) =>
      readTags.has(tag),
    );
    const accns = [...new Set(readFacts.map(([, f]) => f.accn))].sort((a, b) =>
      a.localeCompare(b),
    );
    // The tags read from another filing than the end's own (with no own
    // filing, than the one most of them come from).
    const byAccn = new Map<string, number>();
    for (const [, f] of readFacts) bump(byAccn, f.accn);
    const mainAccn =
      e.own?.accn ??
      [...byAccn.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ??
      '';
    const mixTags =
      accns.length > 1
        ? readFacts
            .filter(([, f]) => f.accn !== mainAccn)
            .map(([tag]) => readName(tag))
        : [];
    const early: EndOut['early'] = [];
    for (const [tag, f] of reading) {
      if (!routeTags.has(tag) || f.filed >= e.end) continue;
      early.push({ tag, value: f.value, form: f.form, filed: f.filed });
    }
    const gaps: EndOut['gaps'] = [];
    for (const tag of facts.patternTags) {
      const f = reading.get(tag);
      if (routeTags.has(tag) || !f || f.value === 0) continue;
      gaps.push({ tag, value: f.value, category: gapCategory(tag) });
    }
    evals.push({
      end: e.end,
      fy: e.fy,
      recent: e.recent,
      own: e.own,
      lease,
      checks,
      checksTight,
      routes,
      routesTight,
      ownRoutes,
      ownLease,
      ownConflicts,
      accns,
      mixTags,
      readingDiffs,
      early,
      gaps,
      noDebt: routes.every((r) => r.strict === null || r.strict === 0),
      doubles,
      repeats,
      paperOpen: papers,
    });
  }
  return {
    loaded,
    facts,
    ends,
    allowed,
    routeTags,
    inventory,
    switches,
    fyPairs,
    yearEndOnly,
    evals,
  };
}

// ── Task 6b's saved FMP bodies (no request) ───────────────────────────────────

interface FmpBs {
  date: string;
  cik: string;
  st: number | null;
  lt: number | null;
  /** FMP's capitalLeaseObligations, its current and non-current parts, and totalDebt. */
  leases: number | null;
  leasesCur: number | null;
  leasesNon: number | null;
  totalDebt: number | null;
}

interface FmpIs {
  date: string;
  cik: string;
  interestExpense: number | null;
}

function readFmpArray(file: string): Row[] | string {
  if (!existsSync(file)) return 'not saved';
  const text = readFileSync(file, 'utf8');
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.filter(isRecord) : 'not an array';
  } catch {
    return `not JSON: ${text.slice(0, 40).replaceAll('\n', ' ')}...`;
  }
}

function fmpBalanceSheets(symbol: string): FmpBs[] | string {
  const got = readFmpArray(
    join(
      FMP_DIR,
      `balance-sheet-statement__limit-5__period-quarter__symbol-${symbol}.body`,
    ),
  );
  if (typeof got === 'string') return got;
  return got.map((r) => ({
    date: asString(r.date),
    cik: asString(r.cik),
    st: numOrNull(r.shortTermDebt),
    lt: numOrNull(r.longTermDebt),
    leases: numOrNull(r.capitalLeaseObligations),
    leasesCur: numOrNull(r.capitalLeaseObligationsCurrent),
    leasesNon: numOrNull(r.capitalLeaseObligationsNonCurrent),
    totalDebt: numOrNull(r.totalDebt),
  }));
}

/** EDGAR's operating-lease liability at an end: the total tag, else current + non-current. */
function operatingLeaseAt(facts: Facts, end: string): number | null {
  const at = (tag: string): number | undefined =>
    facts.last.get(tag)?.get(end)?.value;
  const total = at('OperatingLeaseLiability');
  if (total !== undefined) return total;
  const cur = at(OLL_CURRENT);
  const non = at('OperatingLeaseLiabilityNoncurrent');
  if (cur === undefined && non === undefined) return null;
  return (cur ?? 0) + (non ?? 0);
}

/** Which EDGAR lease figure FMP's capitalLeaseObligations matches within FT. */
function fmpLeaseReading(
  fmpLeases: number | null,
  finance: number | null,
  operating: number | null,
): string {
  if (fmpLeases === null) return 'FMP gives no capitalLeaseObligations';
  const f = finance ?? 0;
  const o = operating ?? 0;
  const near = (x: number): boolean => !differs(fmpLeases, x, 'filing');
  if (fmpLeases === 0 && f === 0 && o === 0) return 'all zero';
  if (near(f + o) && o !== 0 && f !== 0)
    return 'FMP leases = finance + operating';
  if (near(o) && o !== 0) return 'FMP leases = operating';
  if (near(f) && f !== 0) return 'FMP leases = finance';
  return `FMP leases match neither (${signedMm(fmpLeases - f - o)} against finance + operating)`;
}

function fmpIncomeStatements(symbol: string): FmpIs[] {
  if (!existsSync(FMP_DIR)) return [];
  const suffix = `__period-quarter__symbol-${symbol}.body`;
  const byDate = new Map<string, FmpIs>();
  for (const name of readdirSync(FMP_DIR)) {
    if (!name.startsWith('income-statement__limit-') || !name.endsWith(suffix))
      continue;
    const got = readFmpArray(join(FMP_DIR, name));
    if (typeof got === 'string') continue;
    for (const r of got) {
      const date = asString(r.date);
      byDate.set(date, {
        date,
        cik: asString(r.cik),
        interestExpense: numOrNull(r.interestExpense),
      });
    }
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function nearestEnd(ends: readonly string[], date: string): string | null {
  let best: string | null = null;
  for (const end of ends) {
    const gap = Math.abs(dayCount(date, end));
    if (gap > MATCH_DAYS) continue;
    if (best === null || gap < Math.abs(dayCount(date, best))) best = end;
  }
  return best;
}

// ── Printing one filer ────────────────────────────────────────────────────────

function shortName(tag: string): string {
  return SHORT_OF.get(tag) ?? tag;
}

/** A read tag's short name, the check-only ones (OSTB) included, as the tags line prints them. */
function readName(tag: string): string {
  return (
    SHORT_OF.get(tag) ?? [...CHECK_ONLY].find((s) => TAG[s] === tag) ?? tag
  );
}

function formText(
  row:
    { reportDate: string | null; filingDate: string; form: string } | undefined,
): string {
  if (!row) return 'none';
  return `${row.reportDate ?? '?'} (${row.form}, filed ${row.filingDate})`;
}

function printFiler(a: Analysis, detailEnds: number): void {
  const { loaded, facts, ends } = a;
  const f = loaded.filer;
  log(
    `\n=== ${f.label}: ${facts.entityName} (CIK ${f.cik}; ${loaded.typeWhy}; type ${loaded.type}; group ${f.group}) ===`,
  );
  const cached = loaded.cf.fromCache ? ', from the disk cache' : '';
  log(
    `   companyfacts HTTP ${loaded.cf.status}, ${mb(loaded.cf.bytes)} decoded, ${loaded.cf.ms} ms on its first fetch (${loaded.cf.fetchedAt}${cached}); ${facts.usGaapTags} us-gaap tags, ${facts.patternTags.length} in the pattern with periodic USD balances (${facts.patternOther} more without)`,
  );
  const sub = loaded.sub;
  if (sub) {
    const k = formText(sub.latestByForm['10-K']);
    const q = formText(sub.latestByForm['10-Q']);
    log(`   submissions: latest 10-K ${k}; latest 10-Q ${q}`);
  }
  const ownCount = ends.examined.filter((e) => e.own).length;
  const older = ends.examined.filter((e) => !e.recent).length;
  log(
    `   balance sheets: ${ends.all.length} Assets ends, ${ends.all[0] ?? 'none'} to ${ends.all.at(-1) ?? 'none'}; ${ends.fyEnds.length} fiscal year-ends; examined ${ends.examined.length} (the newest ${Math.min(QUARTERS, ends.all.length)} and ${older} older year-ends); ${ownCount} have their own filing under this CIK`,
  );
  log(`   routes this type may use: ${a.allowed.join(' ')}`);
  log(
    '   -- inventory (examined ends with a fact; forms; first..last; gaps): the route tags, then the pattern tags no route reads that look like debt lines; the rest by kind (all in inventory.json)',
  );
  const others = new Map<string, number>();
  for (const t of a.inventory) {
    const cat = gapCategory(t.tag);
    if (!t.readByRoute && (t.nonZero === 0 || cat !== 'possible debt line')) {
      bump(others, t.nonZero === 0 ? 'zeros only' : cat);
      continue;
    }
    const name = t.short ? `${t.short} ${t.tag}` : t.tag;
    const notRead = t.readByRoute ? '' : ` [not read: ${cat}]`;
    const ye = t.yearEndOnly ? ' YEAR-END ONLY' : '';
    const gaps = listEnds(t.gaps, 6);
    log(
      `      ${name}${notRead}: ${t.ends}/${ends.examined.length} (${t.nonZero} non-zero); ${t.forms.join(',')}; ${t.first}..${t.last}; gaps ${gaps}${ye}`,
    );
  }
  log(`      also filed, not read: ${counts(others)}`);
  log(
    '   -- tag switches (the debt lines: the route tags but the leases, and every pattern tag that looks like a debt line; each end against the end before; tags filed at year-ends only left out):',
  );
  if (a.fyPairs.size > 0) {
    log(
      `      added at a year-end and dropped at the next quarter (a 10-K line the 10-Qs don't tag; not listed below): ${counts(a.fyPairs)}`,
    );
  }
  if (a.switches.length === 0) log('      none');
  for (const s of a.switches) {
    const bits = [
      ...s.added.map((x) => `+${x}`),
      ...s.removed.map((x) => `-${x}`),
    ];
    log(`      ${s.kind} ${s.end}: ${bits.join(' ')}`);
  }
  for (const [s, ye] of a.yearEndOnly) {
    log(
      `   -- ${s} is filed at fiscal year-ends only: non-zero at ${ye.nonZero} of the ${ye.fyCount} year-ends that tag it`,
    );
  }
  log(`   -- the newest ${detailEnds} ends:`);
  for (const ev of a.evals.slice(-detailEnds).reverse()) printEnd(a, ev);
}

function nestingLines(ev: EndOut): { lines: string[]; unchecked: number } {
  const lines: string[] = [];
  let unchecked = 0;
  for (const def of CHECKS) {
    const lo = ev.checks[def.id];
    const ti = ev.checksTight[def.id];
    if (!lo || !ti) continue;
    if (lo.verdict === 'unchecked' && ti.verdict === 'unchecked') {
      unchecked += 1;
      continue;
    }
    const tight = checkText(def.id, ti);
    const loose = checkText(def.id, lo);
    lines.push(
      tight === loose ? `${loose} (1M and FT)` : `1M: ${tight} | FT: ${loose}`,
    );
  }
  return { lines, unchecked };
}

function routeLine(ev: EndOut, r: RouteOut): string {
  const marks = r.marks.length > 0 ? `  [${r.marks.join('; ')}]` : '';
  const t = ev.routesTight[r.id] ?? null;
  const tight = t === r.strict ? '' : `  (1M: ${mm(t)})`;
  const paper =
    r.paper !== null && r.strict !== null
      ? `  (CP inside STB: ${mm(r.strict - r.paper)})`
      : '';
  return `${r.id} = ${mm(r.strict)} = ${r.formula}${tight}${paper}${marks}`;
}

/** The routes that can't build but give a total with their missing addend read as 0, with what was missing. */
function asZeroOf(ev: EndOut): string {
  return ev.routes
    .filter((r) => r.strict === null && r.lenient !== null)
    .map((r) => `${r.id} ${mm(r.lenient)} (${r.why ?? '?'})`)
    .join('; ');
}

function printEnd(a: Analysis, ev: EndOut): void {
  const own = ev.own
    ? `own ${ev.own.form} ${ev.own.accn} filed ${ev.own.filed}`
    : 'no own filing under this CIK';
  log(`   ${ev.end} ${ev.fy ? 'FY' : 'Q '}  ${own}`);
  const reading = lastReading(a.facts, ev.end);
  const letters = new Map<string, string>();
  for (const accn of ev.accns) {
    letters.set(accn, String.fromCodePoint(65 + letters.size));
  }
  const tagBits: string[] = [];
  for (const s of SHORTS) {
    const fact = reading.get(TAG[s]);
    if (!fact || !(a.routeTags.has(TAG[s]) || CHECK_ONLY.has(s))) continue;
    tagBits.push(`${s} ${mm(fact.value)} [${letters.get(fact.accn) ?? '?'}]`);
  }
  log(`      tags: ${tagBits.join('  ') || 'none'}`);
  const legend = [...letters.entries()].map(([accn, l]) => {
    const fact = [...reading.values()].find((x) => x.accn === accn);
    return `${l} ${accn} ${fact?.form ?? '?'} ${fact?.filed ?? '?'}`;
  });
  if (legend.length > 0) log(`      accns: ${legend.join('; ')}`);
  log(`      lease (Task 13b): ${ev.lease.text}`);
  const nest = nestingLines(ev);
  log(
    `      nesting: ${nest.lines.length} checked, ${nest.unchecked} can't be (a tag is missing)`,
  );
  for (const line of nest.lines) log(`         ${line}`);
  for (const r of ev.routes.filter((x) => x.strict !== null)) {
    log(`      ${routeLine(ev, r)}`);
  }
  const cant = ev.routes
    .filter((r) => r.strict === null)
    .map((r) => `${r.id} (${r.why ?? '?'})`);
  if (cant.length > 0) log(`      can't build: ${cant.join('; ')}`);
  const asZero = asZeroOf(ev);
  if (asZero !== '') log(`      a missing addend read as 0: ${asZero}`);
  const groups = groupTotals(ev.routes, 'filing');
  if (groups.length > 1) {
    log(`      ROUTES DISAGREE (FT): ${groupsText(groups)}`);
  }
  if (ev.doubles.length > 0) {
    log(`      A FACT COUNTED TWICE: ${doubleText(ev.doubles)}`);
  }
  if (ev.repeats.length > 0) {
    log(`      A MAKEUP HOLDS A TERM TWICE: ${repeatText(ev.repeats)}`);
  }
  if (ev.paperOpen.length > 0) {
    log(`      ${PAPER_HEAD}: ${paperText(ev.paperOpen)}`);
  }
  const ownRoutes = ev.ownRoutes;
  if (ownRoutes) {
    const changed = ev.routes
      .filter((r) => (ownRoutes[r.id] ?? null) !== r.strict)
      .map((r) => `${r.id} ${mm(r.strict)} vs own ${mm(ownRoutes[r.id])}`);
    const mixed = ev.accns.length > 1;
    if (mixed || ev.readingDiffs.length > 0 || changed.length > 0) {
      const diffs = ev.readingDiffs
        .map((d) => `${readName(d.tag)} ${mm(d.last)} vs own ${mm(d.own)}`)
        .join('; ');
      const flag = mixed ? 'MIXED ' : '';
      const other = mixed
        ? `; from another filing: ${ev.mixTags.join(' ') || 'none'}`
        : '';
      log(
        `      ${flag}READINGS: last-filed from ${ev.accns.length} filing(s)${other}; tags that differ from the own filing: ${diffs || 'none'}; route totals: ${changed.join('; ') || 'same'}`,
      );
    }
  } else {
    log('      no own filing: the last-filed reading only');
  }
  if (ev.early.length > 0) {
    const bits = ev.early.map(
      (x) => `${shortName(x.tag)} ${mm(x.value)} (${x.form} filed ${x.filed})`,
    );
    log(`      FILED BEFORE THE END ITSELF: ${bits.join('; ')}`);
  }
  const possible = ev.gaps
    .filter((g) => g.category === 'possible debt line')
    .map((g) => `${g.tag} ${mm(g.value)}`);
  if (possible.length > 0) {
    log(
      `      not read by any route (possible debt lines): ${possible.join('; ')}`,
    );
  }
}

// ── Per-filer summaries ───────────────────────────────────────────────────────

const analyses: Analysis[] = [];
const loadedAll: Loaded[] = [];
const zeroByLabel = new Map<string, unknown[]>();
const summary: Record<string, unknown> = {};

interface History {
  oldest: string | null;
  recentBuilt: number;
  recentCount: number;
  fyBuilt: number;
  fyCount: number;
  fy30Built: number;
  fy30Count: number;
  unbuiltRecent: string[];
  reasons: string;
  /** The fiscal year-ends it can't build, every one EDGAR has. */
  unbuiltFy: string[];
  fyReasons: string;
}

function historyOf(a: Analysis): Record<string, History> {
  const out: Record<string, History> = {};
  const recent = a.evals.filter((e) => e.recent);
  const fy = a.evals.filter((e) => e.fy);
  const fy30 = fy.slice(-ANNUAL_PERIODS);
  const builds = (e: EndOut, id: string): boolean =>
    e.routes.find((r) => r.id === id)?.strict != null;
  const whyOf = (ends: EndOut[], id: string): string =>
    tally(ends.map((e) => e.routes.find((r) => r.id === id)?.why ?? '?'));
  for (const id of a.allowed) {
    const unbuilt = recent.filter((e) => !builds(e, id));
    const unbuiltFy = fy.filter((e) => !builds(e, id));
    out[id] = {
      oldest: a.evals.find((e) => builds(e, id))?.end ?? null,
      recentBuilt: recent.length - unbuilt.length,
      recentCount: recent.length,
      fyBuilt: fy.length - unbuiltFy.length,
      fyCount: fy.length,
      fy30Built: fy30.filter((e) => builds(e, id)).length,
      fy30Count: fy30.length,
      unbuiltRecent: unbuilt.map((e) => e.end),
      reasons: whyOf(unbuilt, id),
      unbuiltFy: unbuiltFy.map((e) => e.end),
      fyReasons: whyOf(unbuiltFy, id),
    };
  }
  return out;
}

function printHistory(a: Analysis): void {
  log(`   -- history (${a.loaded.filer.label}):`);
  const h = historyOf(a);
  const never: string[] = [];
  for (const id of a.allowed) {
    const r = h[id];
    if (!r || r.oldest === null) {
      never.push(id);
      continue;
    }
    const why = r.unbuiltRecent.length > 0 ? ` (${r.reasons})` : '';
    const unbuilt = listEnds(r.unbuiltRecent, 6);
    const fyWhy = r.unbuiltFy.length > 0 ? ` (${r.fyReasons})` : '';
    log(
      `      ${id}: oldest ${r.oldest}; newest ${r.recentCount}: ${r.recentBuilt} built; fiscal year-ends ${r.fyBuilt} of ${r.fyCount} (newest ${r.fy30Count}: ${r.fy30Built}); unbuilt in the newest ${r.recentCount}: ${unbuilt}${why}; unbuilt fiscal year-ends: ${r.unbuiltFy.join(', ') || 'none'}${fyWhy}`,
    );
  }
  if (never.length > 0) log(`      never builds: ${never.join(' ')}`);
  const anyFy = a.evals
    .filter((e) => e.fy)
    .slice(-ANNUAL_PERIODS)
    .filter((e) => e.routes.some((r) => r.strict !== null));
  const fyCount = Math.min(ANNUAL_PERIODS, a.ends.fyEnds.length);
  log(
    `      the newest ${fyCount} fiscal year-ends: ${anyFy.length} built by some route (oldest ${anyFy[0]?.end ?? 'none'})`,
  );
}

function summarizeFiler(a: Analysis, all: boolean): void {
  const recent = a.evals.filter((e) => e.recent);
  const disagree = a.evals.filter(
    (e) => groupTotals(e.routes, 'filing').length > 1,
  );
  const tightChanges = recent.filter((e) =>
    e.routes.some((r) => (e.routesTight[r.id] ?? null) !== r.strict),
  );
  const mixed = recent.filter((e) => e.accns.length > 1);
  const ownDiffers = recent.filter((e) => {
    const own = e.ownRoutes;
    return (
      own !== null && e.routes.some((r) => (own[r.id] ?? null) !== r.strict)
    );
  });
  const noOwn = recent.filter((e) => e.own === null);
  const early = a.evals.filter((e) => e.early.length > 0);
  log(`   -- summary (${a.loaded.filer.label}):`);
  log(
    `      routes that build disagree beyond FT at ${disagree.length} of ${a.evals.length} examined ends: ${listEnds(
      disagree.map((e) => e.end),
      8,
    )}`,
  );
  for (const e of disagree) {
    log(`         ${e.end}: ${groupsText(groupTotals(e.routes, 'filing'))}`);
  }
  const doubled = a.evals.filter((e) => e.doubles.length > 0);
  log(
    `      a route (built or read as 0, in any of the three readings) counts a fact twice at ${doubled.length} of ${a.evals.length} examined ends: ${listEnds(
      doubled.map((e) => e.end),
      8,
    )}`,
  );
  for (const e of doubled) log(`         ${e.end}: ${doubleText(e.doubles)}`);
  const repeated = a.evals.filter((e) => e.repeats.length > 0);
  log(
    `      a line's makeup holds a term twice at ${repeated.length} of ${a.evals.length} examined ends: ${listEnds(
      repeated.map((e) => e.end),
      8,
    )}`,
  );
  for (const e of repeated) {
    log(`         ${e.end}: ${repeatText(e.repeats)}`);
  }
  const open = a.evals.filter((e) => e.paperOpen.length > 0);
  log(
    `      a route adds CP beside a larger STB that may hold it (no check shows it inside or beside) at ${open.length} of ${a.evals.length} examined ends: ${listEnds(
      open.map((e) => e.end),
      8,
    )}`,
  );
  for (const e of open) log(`         ${e.end}: ${paperText(e.paperOpen)}`);
  const mixedAll = a.evals.filter((e) => e.accns.length > 1);
  if (mixedAll.length > 0) {
    log(
      `      over all ${a.evals.length} examined ends the last-filed reading mixes filings at ${mixedAll.length}, ${mixedAll[0]?.end} to ${mixedAll.at(-1)?.end}; the tags read from another filing than the end's own: ${tally(mixedAll.flatMap((e) => e.mixTags))}`,
    );
  }
  log(
    `      the 1M tolerance changes a route total at ${tightChanges.length} of the newest ${recent.length}: ${listEnds(
      tightChanges.map((e) => e.end),
      8,
    )}`,
  );
  log(
    `      the last-filed reading mixes filings at ${mixed.length}; a route total differs from the own filing's at ${ownDiffers.length}: ${listEnds(
      ownDiffers.map((e) => e.end),
      8,
    )}; no own filing at ${noOwn.length}`,
  );
  if (early.length > 0) {
    log(
      `      a route tag's last-filed fact comes from a filing made before the end itself at ${early.length} of ${a.evals.length} examined ends: ${listEnds(
        early.map((e) => e.end),
        8,
      )}`,
    );
  }
  for (const e of all ? ownDiffers : ownDiffers.slice(-4)) {
    const own = e.ownRoutes ?? {};
    const changed = e.routes
      .filter((r) => (own[r.id] ?? null) !== r.strict)
      .slice(0, 4)
      .map((r) => `${r.id} ${mm(r.strict)} vs own ${mm(own[r.id])}`);
    const diffs = e.readingDiffs
      .slice(0, 6)
      .map((d) => `${readName(d.tag)} ${mm(d.last)}/${mm(d.own)}`);
    log(
      `         ${e.end}: ${changed.join('; ')} | tags last/own: ${diffs.join('; ')}`,
    );
  }
  const gapTags = new Map<string, { n: number; last: number; cat: string }>();
  for (const e of recent) {
    for (const g of e.gaps) {
      const cur = gapTags.get(g.tag) ?? { n: 0, last: 0, cat: g.category };
      cur.n += 1;
      cur.last = g.value;
      gapTags.set(g.tag, cur);
    }
  }
  const possible = [...gapTags.entries()]
    .filter(([, g]) => g.cat === 'possible debt line')
    .map(([t, g]) => `${t} (${g.n} ends, newest ${mm(g.last)})`);
  log(
    `      coverage gap: ${gapTags.size} non-zero pattern tags no route reads; possible debt lines: ${possible.join('; ') || 'none'}`,
  );
  const cats = new Map<string, number>();
  for (const [, g] of gapTags) bump(cats, g.cat);
  log(`         by kind: ${counts(cats)}`);
}

/** Zero against missing (plan Task 6c Step 1), at every examined end: the newest 48 and every fiscal year-end. */
function zeroAgainstMissing(a: Analysis): unknown[] {
  const out: unknown[] = [];
  const debtFacts: { tag: string; f: Fact }[] = [];
  for (const tag of a.routeTags) {
    for (const f of a.facts.last.get(tag)?.values() ?? []) {
      if (f.value !== 0) debtFacts.push({ tag, f });
    }
  }
  const fmpIs = fmpIncomeStatements(a.loaded.filer.ticker);
  for (const e of a.evals.filter((x) => x.noDebt)) {
    const near = debtFacts
      .map((x) => ({ ...x, d: dayCount(e.end, x.f.end) }))
      .filter((x) => Math.abs(x.d) <= CARRY_DAYS)
      .sort((x, y) => Math.abs(x.d) - Math.abs(y.d))[0];
    const assets = a.facts.last.get(ASSETS)?.get(e.end);
    const interest: string[] = [];
    for (const tag of INTEREST_TAGS) {
      const byDays = new Map<number, DurFact>();
      for (const r of a.facts.durations.get(tag) ?? []) {
        if (Math.abs(dayCount(r.end, e.end)) > MATCH_DAYS) continue;
        const cur = byDays.get(r.days);
        if (!cur || r.filed >= cur.filed) byDays.set(r.days, r);
      }
      for (const [days, r] of [...byDays.entries()].sort(
        (x, y) => x[0] - y[0],
      )) {
        interest.push(`${tag} ${days}d ${mm(r.value)}`);
      }
    }
    const fmp = fmpIs.find(
      (r) => Math.abs(dayCount(r.date, e.end)) <= MATCH_DAYS,
    );
    const nearText = near
      ? `${shortName(near.tag)} ${mm(near.f.value)} at ${near.f.end} (${near.d} days)`
      : 'none within 380 days either side';
    const asZero = asZeroOf(e);
    const rec = {
      end: e.end,
      fy: e.fy,
      recent: e.recent,
      routes: e.routes.map((r) => [r.id, r.strict]),
      readAsZero: e.routes
        .filter((r) => r.strict === null && r.lenient !== null)
        .map((r) => [r.id, r.lenient, r.why]),
      nearestDebtFact: nearText,
      assets: assets?.value ?? null,
      edgarInterest: interest,
      fmpInterestExpense: fmp ? fmp.interestExpense : 'not saved',
    };
    out.push(rec);
    const fmpText = fmp ? mm(fmp.interestExpense) : 'not saved';
    const kind = e.recent ? '' : ', an older year-end';
    log(
      `      ${e.end} ${e.fy ? 'FY' : 'Q'}${kind}: every route 0 or can't build; read as 0: ${asZero || 'none builds'}; nearest debt fact ${nearText}; Assets ${assets ? mm(assets.value) : 'none'}; EDGAR interest ${interest.join(', ') || 'none'}; FMP interestExpense ${fmpText}`,
    );
  }
  return out;
}

// ── Cross-filer sections ──────────────────────────────────────────────────────

function stopTable(): unknown[] {
  log(
    "\n=== THE STOP: built balance sheets among each company's newest 16 (plan Task 6c Step 3) ===",
  );
  log(
    "   built = at least one route the type may use builds the end with every addend present (the lease carry allowed, nothing read as 0; under zero-combined, a side's lease 0 only where its combined line equals its plain line, ruling R43). disagree = routes that build differ beyond FT. STOP = built x 2 < ends.",
  );
  const byCompany = new Map<string, Analysis[]>();
  for (const a of analyses) {
    const list = byCompany.get(a.loaded.filer.company) ?? [];
    list.push(a);
    byCompany.set(a.loaded.filer.company, list);
  }
  const rows: unknown[] = [];
  for (const [company, list] of byCompany) {
    const ends = [...new Set(list.flatMap((a) => a.ends.all))].sort((a, b) =>
      a.localeCompare(b),
    );
    const collapsed: string[] = [];
    for (const end of ends) {
      const prev = collapsed.at(-1);
      if (prev !== undefined && dayCount(prev, end) < 20) {
        collapsed[collapsed.length - 1] = end;
      } else collapsed.push(end);
    }
    const newest = collapsed.slice(-STOP_QUARTERS);
    const unbuilt: string[] = [];
    const disagreeEnds: string[] = [];
    for (const end of newest) {
      const evs = list
        .map((a) => a.evals.find((e) => Math.abs(dayCount(e.end, end)) < 20))
        .filter((e): e is EndOut => e !== undefined);
      if (!evs.some((e) => e.routes.some((r) => r.strict !== null))) {
        unbuilt.push(end);
      }
      if (evs.some((e) => groupTotals(e.routes, 'filing').length > 1)) {
        disagreeEnds.push(end);
      }
    }
    const built = newest.length - unbuilt.length;
    const stop = built * 2 < newest.length;
    const labels = list.map((a) => a.loaded.filer.label).join('+');
    const first = list[0];
    const row = {
      company,
      labels,
      group: first?.loaded.filer.group ?? '',
      type: first?.loaded.type ?? 'general',
      ends: newest.length,
      built,
      unbuilt,
      disagree: disagreeEnds.length,
      disagreeEnds,
      stop,
    };
    rows.push(row);
    const flag = stop ? 'STOP ' : '     ';
    log(
      `   ${flag}${labels} (${row.type}, ${row.group}): ${built} of ${newest.length} built; unbuilt ${listEnds(unbuilt, 6)}; disagree at ${disagreeEnds.length} (${listEnds(disagreeEnds, 6)})`,
    );
  }
  return rows;
}

function fmpLine(rec: FmpBs, ev: EndOut, fmpTotal: number): string {
  const groups = new Map<string, string[]>();
  for (const r of ev.routes) {
    if (r.strict === null) continue;
    let tag = signedMm(r.strict - fmpTotal);
    if (!differs(r.strict, fmpTotal, 'tight')) tag = '=1M';
    else if (!differs(r.strict, fmpTotal, 'filing')) tag = '=FT';
    const key = `${mm(r.strict)} (${tag})`;
    groups.set(key, [...(groups.get(key) ?? []), r.id]);
  }
  const routes = [...groups.entries()]
    .map(([k, ids]) => `${ids.join(' ')} ${k}`)
    .join(' | ');
  const cur = CURRENT_IDS.map((c) => {
    const v = currentOf(ev, c);
    return v === null ? '' : `${c} ${mm(v)}`;
  })
    .filter(Boolean)
    .join(', ');
  return `FMP ${mm(rec.st)} + ${mm(rec.lt)} = ${mm(fmpTotal)} | ${routes || 'no route builds'} | current: ${cur || 'none'} vs FMP ${mm(rec.st)}`;
}

function fmpComparison(): unknown[] {
  log(
    "\n=== AGAINST FMP: each route against FMP shortTermDebt + longTermDebt (Task 6b's saved free-key bodies) ===",
  );
  const out: unknown[] = [];
  const named = analyses.filter(
    (a) =>
      !a.loaded.filer.group.startsWith('tag:') &&
      a.loaded.filer.group !== 'random',
  );
  for (const symbol of [...new Set(named.map((a) => a.loaded.filer.ticker))]) {
    const bs = fmpBalanceSheets(symbol);
    if (typeof bs === 'string') {
      log(`   ${symbol}: no balance sheet (${bs})`);
      continue;
    }
    log(`   ${symbol}:`);
    const within1M = new Map<string, number>();
    const withinFT = new Map<string, number>();
    const current1M = new Map<string, number>();
    const currentFT = new Map<string, number>();
    const gapIsFinance = new Map<string, number>();
    const leaseReadings: string[] = [];
    let quarters = 0;
    for (const rec of bs) {
      const a =
        named.find(
          (x) =>
            x.loaded.filer.ticker === symbol && x.loaded.filer.cik === rec.cik,
        ) ?? named.find((x) => x.loaded.filer.ticker === symbol);
      if (!a) continue;
      const end = nearestEnd(
        a.evals.map((e) => e.end),
        rec.date,
      );
      const ev = a.evals.find((e) => e.end === end);
      const fmpTotal =
        rec.st === null && rec.lt === null
          ? null
          : (rec.st ?? 0) + (rec.lt ?? 0);
      if (!ev || fmpTotal === null) {
        log(
          `      ${rec.date} (CIK ${rec.cik}): FMP ${mm(rec.st)} + ${mm(rec.lt)}; EDGAR end ${end ?? 'none within 7 days'} under ${a.loaded.filer.label}`,
        );
        continue;
      }
      quarters += 1;
      for (const r of ev.routes) {
        if (r.strict === null) continue;
        if (!differs(r.strict, fmpTotal, 'tight')) bump(within1M, r.id);
        if (!differs(r.strict, fmpTotal, 'filing')) bump(withinFT, r.id);
      }
      for (const c of CURRENT_IDS) {
        const v = currentOf(ev, c);
        if (v === null || rec.st === null) continue;
        if (!differs(v, rec.st, 'tight')) bump(current1M, c);
        if (!differs(v, rec.st, 'filing')) bump(currentFT, c);
      }
      const finance = ev.lease.total;
      const operating = operatingLeaseAt(a.facts, ev.end);
      for (const r of ev.routes) {
        if (r.strict === null || !finance) continue;
        if (!differs(r.strict - fmpTotal, finance, 'filing')) {
          bump(gapIsFinance, r.id);
        }
      }
      const reading = fmpLeaseReading(rec.leases, finance, operating);
      leaseReadings.push(reading);
      const fmpSum =
        rec.totalDebt === null || rec.leases === null
          ? 'n/a'
          : signedMm(rec.totalDebt - fmpTotal - rec.leases);
      log(
        `      ${rec.date} -> ${ev.end} (${a.loaded.filer.label}): ${fmpLine(rec, ev, fmpTotal)}`,
      );
      log(
        `         leases: FMP capitalLeaseObligations ${mm(rec.leases)} (current ${mm(rec.leasesCur)}, non-current ${mm(rec.leasesNon)}); FMP totalDebt ${mm(rec.totalDebt)} (totalDebt − the sum − leases ${fmpSum}); EDGAR finance ${mm(finance)} (${ev.lease.state}), operating ${mm(operating)}: ${reading}`,
      );
      out.push({
        symbol,
        date: rec.date,
        end: ev.end,
        label: a.loaded.filer.label,
        fmp: {
          st: rec.st,
          lt: rec.lt,
          total: fmpTotal,
          leases: rec.leases,
          leasesCur: rec.leasesCur,
          leasesNon: rec.leasesNon,
          totalDebt: rec.totalDebt,
        },
        edgarLeases: { finance, financeState: ev.lease.state, operating },
        leaseReading: reading,
        routes: Object.fromEntries(ev.routes.map((r) => [r.id, r.strict])),
        current: Object.fromEntries(
          CURRENT_IDS.map((c) => [c, currentOf(ev, c)]),
        ),
      });
    }
    log(
      `      of ${quarters} quarters, routes within 1M of FMP's sum: ${counts(within1M)}`,
    );
    log(`      within FT: ${counts(withinFT)}`);
    log(
      `      current part against FMP's shortTermDebt: within 1M ${counts(current1M)}; within FT ${counts(currentFT)}`,
    );
    log(
      `      route − FMP's sum = EDGAR's finance lease (FT): ${counts(gapIsFinance)}; FMP's leases: ${tally(leaseReadings)}`,
    );
  }
  return out;
}

function operatingLeaseCheck(): unknown[] {
  log(
    "\n=== VZ's and DAL's current debt against FMP's: is FMP's excess the current operating lease? ===",
  );
  const out: unknown[] = [];
  for (const label of ['VZ', 'DAL']) {
    const a = analyses.find((x) => x.loaded.filer.label === label);
    if (!a) continue;
    const bs = fmpBalanceSheets(label);
    if (typeof bs === 'string') {
      log(`   ${label}: no FMP balance sheet (${bs})`);
      continue;
    }
    for (const rec of bs) {
      const date = rec.date;
      const end = nearestEnd(
        a.evals.map((e) => e.end),
        date,
      );
      const ev = a.evals.find((e) => e.end === end);
      if (!ev || rec.st === null) {
        log(
          `   ${label} ${date}: ${ev ? 'no FMP shortTermDebt' : 'no EDGAR end'}`,
        );
        continue;
      }
      const oll = a.facts.last.get(OLL_CURRENT)?.get(ev.end);
      const st = rec.st;
      const parts = CURRENT_IDS.map((c) => {
        const v = currentOf(ev, c);
        if (v === null) return `${c} n/a`;
        const excess = st - v;
        const left = oll
          ? `, ${signedMm(excess - oll.value)} once the operating lease is taken off`
          : '';
        return `${c} ${mm(v)}: FMP over by ${mm(excess)}${left}`;
      });
      const ollText = oll
        ? `${mm(oll.value)} (${oll.form} filed ${oll.filed})`
        : 'none';
      log(
        `   ${label} ${date}: FMP shortTermDebt ${mm(st)} (FMP capitalLeaseObligationsCurrent ${mm(rec.leasesCur)}); OperatingLeaseLiabilityCurrent ${ollText}; ${parts.join('; ')}`,
      );
      out.push({
        label,
        date,
        end: ev.end,
        fmpShortTermDebt: st,
        fmpLeasesCurrent: rec.leasesCur,
        operatingLeaseCurrent: oll?.value ?? null,
        current: Object.fromEntries(
          CURRENT_IDS.map((c) => [c, currentOf(ev, c)]),
        ),
      });
    }
  }
  return out;
}

function movesText(values: { end: string; v: number | null }[]): string {
  return values
    .map((x, i) => {
      const before = i > 0 ? values[i - 1]?.v : null;
      if (x.v === null || before == null || before === 0) {
        return `${x.end} ${mm(x.v)}`;
      }
      const pct = (((x.v - before) / Math.abs(before)) * 100).toFixed(1);
      return `${x.end} ${mm(x.v)} (${pct}%)`;
    })
    .join(', ');
}

function lagOf(): unknown[] {
  log(
    "\n=== THE LAG: FMP's newest period against EDGAR's newest balance sheet with debt tags ===",
  );
  const out: unknown[] = [];
  for (const a of analyses) {
    const f = a.loaded.filer;
    if (f.group === 'random' || f.group.startsWith('tag:')) continue;
    const debtEnd = [...a.evals]
      .reverse()
      .find((e) =>
        CORE_SHORTS.some((s) => a.facts.last.get(TAG[s])?.has(e.end)),
      );
    const bs = fmpBalanceSheets(f.ticker);
    const mine = (r: { cik: string }): boolean =>
      r.cik === f.cik || r.cik === '';
    const fmpDates = [
      ...(typeof bs === 'string' ? [] : bs.filter(mine).map((r) => r.date)),
      ...fmpIncomeStatements(f.ticker)
        .filter(mine)
        .map((r) => r.date),
    ].sort((x, y) => x.localeCompare(y));
    const fmpNewest = fmpDates.at(-1) ?? null;
    const lagDays =
      fmpNewest && debtEnd ? dayCount(debtEnd.end, fmpNewest) : null;
    const series = a.evals.filter((e) => e.recent).slice(-5);
    // The route that builds the most of these ends; DISPLAY_ORDER breaks a tie.
    const built = (rid: string): number =>
      series.filter((e) => e.routes.find((r) => r.id === rid)?.strict != null)
        .length;
    let id: string | undefined;
    for (const rid of DISPLAY_ORDER.filter((x) => a.allowed.includes(x))) {
      if (built(rid) > 0 && (id === undefined || built(rid) > built(id))) {
        id = rid;
      }
    }
    const values = series.map((e) => ({
      end: e.end,
      v: e.routes.find((r) => r.id === id)?.strict ?? null,
    }));
    const sub = a.loaded.sub;
    const newestFiled = [sub?.latestByForm['10-Q'], sub?.latestByForm['10-K']]
      .map((r) => r?.reportDate ?? '')
      .filter(Boolean)
      .sort((x, y) => x.localeCompare(y))
      .at(-1);
    const edgarNewest = a.ends.all.at(-1) ?? null;
    const behind =
      newestFiled && edgarNewest ? dayCount(edgarNewest, newestFiled) : null;
    const behindText = behind === null ? 'n/a' : `${behind} days behind it`;
    log(
      `   ${f.label}: FMP newest ${fmpNewest ?? 'not saved'}; EDGAR newest debt balance sheet ${debtEnd?.end ?? 'none'}; lag ${lagDays ?? 'n/a'} days; the newest periodic report in submissions covers ${newestFiled ?? 'n/a'} (companyfacts ${behindText}); ${id ?? 'no route'}: ${movesText(values)}`,
    );
    out.push({
      label: f.label,
      fmpNewest,
      edgarDebtNewest: debtEnd?.end ?? null,
      lagDays,
      newestFiled: newestFiled ?? null,
      companyfactsBehindDays: behind,
      route: id ?? null,
      values,
    });
  }
  return out;
}

function cikCoverage(): unknown[] {
  log(
    '\n=== XOM and BLK: which CIK carries the debt tags for which periods ===',
  );
  const out: unknown[] = [];
  for (const company of ['XOM', 'BLK']) {
    const list = analyses.filter((a) => a.loaded.filer.company === company);
    for (const a of list) {
      const withDebt = a.evals.filter((e) =>
        CORE_SHORTS.some((s) => a.facts.last.get(TAG[s])?.has(e.end)),
      );
      const ownCount = a.evals.filter((e) => e.own).length;
      log(
        `   ${a.loaded.filer.label} (CIK ${a.loaded.filer.cik}, ${a.facts.entityName}): Assets ends ${a.ends.all[0] ?? 'none'} to ${a.ends.all.at(-1) ?? 'none'}; debt tags at ${withDebt.length} of ${a.evals.length} examined ends, ${withDebt[0]?.end ?? 'none'} to ${withDebt.at(-1)?.end ?? 'none'}; own filings under this CIK at ${ownCount}`,
      );
      out.push({
        label: a.loaded.filer.label,
        cik: a.loaded.filer.cik,
        first: withDebt[0]?.end ?? null,
        last: withDebt.at(-1)?.end ?? null,
        ends: withDebt.map((e) => e.end),
        ownFilings: a.evals.filter((e) => e.own).map((e) => e.end),
      });
    }
    const [x, y] = list;
    if (!x || !y) continue;
    const shared = x.evals.filter((e) => y.evals.some((g) => g.end === e.end));
    log(
      `      ends both CIKs carry: ${listEnds(
        shared.map((e) => e.end),
        8,
      )}`,
    );
    for (const e of shared.slice(-6)) {
      const g = y.evals.find((h) => h.end === e.end);
      const id = DISPLAY_ORDER.filter((rid) => x.allowed.includes(rid)).find(
        (rid) =>
          e.routes.find((r) => r.id === rid)?.strict != null &&
          g?.routes.find((r) => r.id === rid)?.strict != null,
      );
      const v1 = e.routes.find((r) => r.id === id)?.strict ?? null;
      const v2 = g?.routes.find((r) => r.id === id)?.strict ?? null;
      log(
        `      ${e.end}: ${id ?? 'no route both build'} ${x.loaded.filer.label} ${mm(v1)} vs ${y.loaded.filer.label} ${mm(v2)}`,
      );
    }
  }
  return out;
}

/**
 * The tags each route reads, with the checks it reads: the request cost of
 * fetching them one by one. Per route part: the lines whose makeup decides
 * what it adds (each line's DECOMPOSE checks are read, and those of every
 * line they name, as `containExtra` and n3's take-offs follow them down), the
 * other tags it adds, and the lease checks it reads. The BESIDE checks only
 * show ShortTermBorrowings beside a line, which changes its mark, not its
 * total, so no route lists them: c1 lists neither DC~CMBC nor LTDC~CMBC
 * (LTDC~CMBC still comes in through LTDC's makeup, once CMBC=LTDC+FLLC names
 * LTDC, and adds no tag), and c3 lists neither LTD=LTDC+LTDN nor
 * DC~LTDC+STB+CP. n1 reads no check: the combined line holds the non-current
 * lease by its name. A route that adds ShortTermBorrowings and
 * CommercialPaper reads whether they are one figure and whether the first
 * holds the second (ruling R44), so it fetches OtherShortTermBorrowings, which
 * it never adds.
 */
const PAPER_CHECKS = ['STB~CP', 'STB=CP+OSTB'] as const;
const ROUTE_DEPS: Record<
  string,
  { lines: Short[]; tags: Short[]; checks: string[] }
> = {
  c1: { lines: ['CMBC'], tags: ['STB', 'CP'], checks: [...PAPER_CHECKS] },
  c2: { lines: ['DC'], tags: ['STB', 'CP'], checks: [...PAPER_CHECKS] },
  c3: {
    lines: ['LTDC'],
    tags: ['FLLC', 'STB', 'CP'],
    checks: ['CMBC=LTDC+FLLC', ...PAPER_CHECKS],
  },
  n1: { lines: [], tags: ['CMB'], checks: [] },
  n2: { lines: ['LTDN'], tags: ['FLLN'], checks: ['CMB=LTDN+FLLN'] },
  n3: {
    lines: ['LTD', 'LTDC'],
    tags: ['FLLC', 'FLLN', 'STB', 'CP'],
    checks: ['CMBC=LTDC+FLLC', 'CMB=LTDN+FLLN'],
  },
  t1: { lines: ['DCLO'], tags: ['STB', 'CP'], checks: [...PAPER_CHECKS] },
  t2: { lines: ['CMBT'], tags: ['STB', 'CP'], checks: [...PAPER_CHECKS] },
  t3: {
    lines: ['DLS'],
    tags: ['FLL', 'FLLC', 'FLLN', 'STB', 'CP'],
    checks: ['CMBC=LTDC+FLLC', 'CMB=LTDN+FLLN', ...PAPER_CHECKS],
  },
  t4: {
    lines: ['LTD'],
    tags: ['FLL', 'FLLC', 'FLLN', 'STB', 'CP'],
    checks: ['CMBC=LTDC+FLLC', 'CMB=LTDN+FLLN', ...PAPER_CHECKS],
  },
  t5: {
    lines: [],
    tags: ['NP', 'SD', 'UD', 'LOC', 'LP', 'CP', 'STB'],
    checks: ['STB=CP+OSTB'],
  },
};

function termShorts(t: Term): Short[] {
  if (t === 'LeaseC') return ['FLLC'];
  if (t === 'LeaseN') return ['FLLN'];
  if (t === 'LeaseT') return ['FLL', 'FLLC', 'FLLN'];
  return [t];
}

function checkTerms(id: string): Term[] {
  const def = CHECK_BY_ID.get(id);
  return def ? [def.lhs, ...def.candidates.flat(), ...def.optional] : [];
}

function routeTagSet(parts: readonly string[]): Set<Short> {
  const out = new Set<Short>();
  const checks = new Set<string>();
  const queue: Short[] = [];
  for (const part of parts) {
    const dep = ROUTE_DEPS[part];
    if (!dep) continue;
    for (const s of [...dep.lines, ...dep.tags]) out.add(s);
    for (const id of dep.checks) checks.add(id);
    queue.push(...dep.lines);
  }
  // Each line's makeup, followed down through the lines it names.
  const seen = new Set<Short>();
  for (let line = queue.shift(); line !== undefined; line = queue.shift()) {
    if (seen.has(line)) continue;
    seen.add(line);
    for (const id of DECOMPOSE[line] ?? []) {
      checks.add(id);
      for (const t of checkTerms(id)) {
        if (t in TAG) queue.push(t as Short);
      }
    }
  }
  for (const id of checks) {
    for (const t of checkTerms(id)) for (const s of termShorts(t)) out.add(s);
  }
  return out;
}

function requestCost(): unknown {
  const today = TODAY_SUBJECT_REQUESTS + PEERS * TODAY_PEER_REQUESTS;
  log(
    `\n=== REQUEST COST: one lookup, the subject and ${PEERS} peers (Task 23), at ${EDGAR_RATE} a second ===`,
  );
  log(
    `   today: ${TODAY_SUBJECT_REQUESTS} companyconcept requests for the subject and ${TODAY_PEER_REQUESTS} a peer: ${today} a lookup, ${(today / EDGAR_RATE).toFixed(1)} s`,
  );
  log(
    "   each order below fetches its route's tags, every tag its nesting checks read, the lease tags (the subject the six, a peer the three ASC 842 ones), Assets and AssetsCurrent; the subject also keeps the combined line it fetches today",
  );
  const subjectBase: Short[] = [
    'FLL',
    'FLLC',
    'FLLN',
    'CLO',
    'CLOC',
    'CLON',
    'CMB',
  ];
  const peerBase: Short[] = ['FLL', 'FLLC', 'FLLN'];
  const everyPart = [
    'c1',
    'c2',
    'c3',
    'n1',
    'n2',
    'n3',
    't1',
    't2',
    't3',
    't4',
  ];
  const orders: { id: string; parts: string[] }[] = [
    ...PAIR_IDS.map((id) => ({ id, parts: id.split('+') })),
    ...TOTAL_IDS.map((id) => ({ id, parts: [id] })),
    { id: 't5', parts: ['t5'] },
    { id: 'every pairing and t1-t4', parts: everyPart },
    { id: 'every route, t5 too', parts: Object.keys(ROUTE_DEPS) },
    {
      id: 't1-t4 (no classified balance sheet)',
      parts: ['t1', 't2', 't3', 't4'],
    },
  ];
  const rows: unknown[] = [];
  for (const o of orders) {
    const tags = [...routeTagSet(o.parts)].sort((a, b) => a.localeCompare(b));
    const subject = new Set([...tags, ...subjectBase]).size + 2;
    const peer = new Set([...tags, ...peerBase]).size + 2;
    const total = subject + PEERS * peer;
    rows.push({
      order: o.id,
      tags,
      subject,
      peer,
      total,
      seconds: total / EDGAR_RATE,
    });
    log(
      `   ${o.id}: ${tags.length} debt and lease tags (${tags.join(' ')}); subject ${subject}, peer ${peer}; ${total} a lookup, ${(total / EDGAR_RATE).toFixed(1)} s`,
    );
  }
  log(
    `   "no debt" read from EDGAR's interest tags adds ${INTEREST_TAGS.length} a company (${INTEREST_TAGS.join(', ')}); from FMP's interestExpense, none`,
  );
  const bodies = loadedAll.filter((l) => l.cf.status === 200 && l.cf.bytes > 0);
  const bytes = bodies.map((l) => l.cf.bytes);
  const ms = bodies.map((l) => l.cf.ms);
  log(
    `   companyfacts instead: one request a company, ${1 + PEERS} a lookup, ${((1 + PEERS) / EDGAR_RATE).toFixed(1)} s of slots, plus the transfer. Measured from this box, on each body's first fetch:`,
  );
  for (const [role, label] of [
    ['subject', 'WMT'],
    ['peer', 'TGT'],
    ['peer', 'COST'],
  ] as const) {
    const l = bodies.find((x) => x.filer.label === label);
    const text = l
      ? `${mb(l.cf.bytes)} decoded, ${l.cf.ms} ms (headers at ${l.cf.ttfbMs} ms)`
      : 'not loaded';
    log(`      ${role} ${label}: ${text}`);
  }
  log(
    `      all ${bodies.length} bodies: decoded median ${mb(median(bytes))}, 90th percentile ${mb(percentile(bytes, 0.9))}, largest ${mb(Math.max(...bytes, 0))}; time median ${Math.round(median(ms))} ms, 90th percentile ${Math.round(percentile(ms, 0.9))} ms, slowest ${Math.max(...ms, 0)} ms`,
  );
  log(
    `      a lookup at the median: ${mb((1 + PEERS) * median(bytes))} decoded; ${(((1 + PEERS) * median(ms)) / 1000).toFixed(1)} s if fetched one after another`,
  );
  return {
    today,
    orders: rows,
    companyfacts: {
      bodies: bodies.length,
      medianBytes: median(bytes),
      p90Bytes: percentile(bytes, 0.9),
      maxBytes: Math.max(...bytes, 0),
      medianMs: median(ms),
      p90Ms: percentile(ms, 0.9),
      measured: bodies
        .filter((l) => ['WMT', 'TGT', 'COST'].includes(l.filer.label))
        .map((l) => ({
          label: l.filer.label,
          bytes: l.cf.bytes,
          ms: l.cf.ms,
          ttfbMs: l.cf.ttfbMs,
        })),
    },
  };
}

/** Task 6a's companyconcept facts (lease-survey.json) against this run's companyfacts projection, for the same tags. */
function crossCheck6a(): unknown[] {
  log(
    "\n=== CROSS-CHECK: this run's companyfacts projection against Task 6a's companyconcept facts (lease-survey.json, 2026-12-20) ===",
  );
  if (!existsSync(SEC1A_SURVEY)) {
    log('   lease-survey.json not found');
    return [];
  }
  const parsed = asRecord(JSON.parse(readFileSync(SEC1A_SURVEY, 'utf8')));
  const out: unknown[] = [];
  for (const raw of asArray(parsed.filers)) {
    const f6a = asRecord(raw);
    const label = asString(f6a.label).replace(/^COMB-/, '');
    const a = analyses.find((x) => x.loaded.filer.label === label);
    if (!a) continue;
    let same = 0;
    let changed = 0;
    let only6a = 0;
    let onlyNow = 0;
    const examples: string[] = [];
    // `debt` maps a tag to { status, error, facts, units }; `leaseTags` maps a tag straight to its facts.
    const tags: [string, unknown[]][] = [
      ...Object.entries(asRecord(f6a.debt)).map(
        ([t, v]): [string, unknown[]] => [t, asArray(asRecord(v).facts)],
      ),
      ...Object.entries(asRecord(f6a.leaseTags)).map(
        ([t, v]): [string, unknown[]] => [t, asArray(v)],
      ),
    ];
    for (const [tag, list] of tags) {
      const now = a.facts.last.get(tag) ?? new Map<string, Fact>();
      const seen = new Set<string>();
      for (const x of list) {
        const r = asRecord(x);
        const end = asString(r.end);
        seen.add(end);
        const mine = now.get(end);
        if (!mine) {
          only6a += 1;
        } else if (mine.value === asNumber(r.value)) {
          same += 1;
        } else {
          changed += 1;
          if (examples.length < 4) {
            examples.push(
              `${shortName(tag)} ${end} ${mm(asNumber(r.value))} -> ${mm(mine.value)} (${mine.form} filed ${mine.filed})`,
            );
          }
        }
      }
      for (const end of now.keys()) if (!seen.has(end)) onlyNow += 1;
    }
    const eg = examples.length > 0 ? `; e.g. ${examples.join('; ')}` : '';
    log(
      `   ${label}: ${same} same, ${changed} changed by a later filing, ${only6a} only in 6a, ${onlyNow} only now${eg}`,
    );
    out.push({ label, same, changed, only6a, onlyNow, examples });
  }
  return out;
}

// ── The samples, from `frames` ────────────────────────────────────────────────

interface FrameRow {
  cik: string;
  entityName: string;
  end: string;
  val: number;
}

/** The calendar quarters to try, newest first, from today's (by the UTC date), with each one's last day. */
function framePeriods(count: number): { period: string; end: string }[] {
  const now = new Date();
  let year = now.getUTCFullYear();
  let q = Math.floor(now.getUTCMonth() / 3) + 1;
  const lastDay = ['03-31', '06-30', '09-30', '12-31'];
  const out: { period: string; end: string }[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push({ period: `CY${year}Q${q}I`, end: `${year}-${lastDay[q - 1]}` });
    q -= 1;
    if (q === 0) {
      q = 4;
      year -= 1;
    }
  }
  return out;
}

async function newestFrame(
  tag: string,
): Promise<{ period: string; rows: FrameRow[]; tried: string[] }> {
  const tried: string[] = [];
  const today = new Date().toISOString().slice(0, 10);
  for (const { period, end } of framePeriods(6)) {
    const age = dayCount(end, today);
    // A quarter still running has no frame worth a request. framePeriods starts
    // at today's quarter, which is still running on every day but its last
    // (after 00:00 UTC on 2027-01-01, CY2027Q1I).
    if (age < 0) {
      tried.push(
        `${period} not requested: it ends ${end}, after today (${today}, UTC)`,
      );
      continue;
    }
    const got = await secJson(
      `/api/xbrl/frames/us-gaap/${tag}/USD/${period}.json`,
      FRAMES_TIMEOUT_MS,
    );
    const data = asArray(got.body?.data).filter(isRecord);
    const err = got.error ? ` (${got.error})` : '';
    const settling = age < FRAME_SETTLE_DAYS;
    const skip = settling
      ? `, skipped: the quarter ended ${age} days ago, under ${FRAME_SETTLE_DAYS}`
      : '';
    tried.push(
      `${period} HTTP ${got.status || 'no answer'}${err}, ${data.length} filers${skip}`,
    );
    if (settling) continue;
    if (got.status === 200 && data.length > 0) {
      const rows = data.map((d) => ({
        cik: String(asNumber(d.cik)).padStart(10, '0'),
        entityName: asString(d.entityName),
        end: asString(d.end),
        val: asNumber(d.val),
      }));
      return { period, rows, tried };
    }
  }
  return { period: '', rows: [], tried };
}

const chosen = new Set<string>(BASE_FILERS.map((f) => f.cik));
const subByCik = new Map<string, SubmissionsProjection | null>();

async function submissionsOf(
  cik: string,
  label: string,
): Promise<SubmissionsProjection | null> {
  const known = subByCik.get(cik);
  if (known !== undefined) return known;
  const sub = await viaClient(`submissions ${label}`, () =>
    edgar.getSubmissionsProjection(cik),
  );
  subByCik.set(cik, sub);
  return sub;
}

function hasPeriodic(sub: SubmissionsProjection | null): boolean {
  return Boolean(sub?.latestByForm['10-K'] ?? sub?.latestByForm['10-Q']);
}

const FUND_NAME = /\b(?:fund|funds|etf|portfolio)\b/i;

function isFund(sub: SubmissionsProjection | null, name: string): boolean {
  const sic = sub?.sic ?? '';
  return sic === '6722' || sic === '6726' || FUND_NAME.test(name);
}

function sampleTicker(cik: string, sub: SubmissionsProjection | null): string {
  return tickerByCik.get(cik) ?? sub?.tickers[0] ?? `CIK${Number(cik)}`;
}

function uniqueByCik(rows: readonly FrameRow[]): FrameRow[] {
  return [...new Map(rows.map((r) => [r.cik, r])).values()].sort((a, b) =>
    a.cik.localeCompare(b.cik),
  );
}

async function pickTagDiverse(): Promise<{
  filers: Filer[];
  picks: unknown[];
}> {
  log('\n=== SAMPLE: tag-diverse (3 filers from each frame) ===');
  log(
    `   rule: the newest calendar quarter that ended at least ${FRAME_SETTLE_DAYS} days ago (the 10-Q deadline) whose instant frame answers with data; its filers sorted by CIK; positions 0, n and 2n with n = floor(count / ${TAG_DIVERSE_PER_TAG}); a filer already chosen, or with no 10-K or 10-Q in its submissions, steps to the next CIK`,
  );
  const filers: Filer[] = [];
  const picks: unknown[] = [];
  for (const { tag, short } of TAG_DIVERSE) {
    const frame = await newestFrame(tag);
    log(
      `   ${tag}: ${frame.period || 'no frame'}; tried ${frame.tried.join('; ')}`,
    );
    const rows = uniqueByCik(frame.rows);
    const step = Math.max(1, Math.floor(rows.length / TAG_DIVERSE_PER_TAG));
    for (let k = 0; k < TAG_DIVERSE_PER_TAG && k * step < rows.length; k += 1) {
      for (let i = k * step; i < rows.length; i += 1) {
        const r = rows[i];
        if (!r) break;
        const who = `${r.entityName} (CIK ${r.cik})`;
        if (chosen.has(r.cik)) {
          log(`      position ${i}: ${who} already chosen, next`);
          continue;
        }
        const sub = await submissionsOf(r.cik, r.entityName);
        if (!hasPeriodic(sub)) {
          log(
            `      position ${i}: ${who} has no 10-K or 10-Q in its submissions, next`,
          );
          continue;
        }
        chosen.add(r.cik);
        const ticker = sampleTicker(r.cik, sub);
        const f = filer(
          `${short}-${ticker}`,
          Number(r.cik),
          `tag:${tag}`,
          ticker,
        );
        filers.push(f);
        log(
          `      position ${i}: ${f.label} ${who}, SIC ${sub?.sic ?? 'blank'}; ${tag} ${mm(r.val)} at ${r.end}`,
        );
        picks.push({
          tag,
          period: frame.period,
          frameFilers: rows.length,
          position: i,
          cik: r.cik,
          name: r.entityName,
          sic: sub?.sic ?? null,
          val: r.val,
          end: r.end,
          label: f.label,
        });
        break;
      }
    }
  }
  return { filers, picks };
}

async function pickRandom(): Promise<{ filers: Filer[]; picks: unknown[] }> {
  log(
    `\n=== SAMPLE: random (${RANDOM_COUNT} filers from the Assets frame, seed ${RANDOM_SEED}) ===`,
  );
  const frame = await newestFrame(ASSETS);
  log(
    `   Assets: ${frame.period || 'no frame'}; tried ${frame.tried.join('; ')}`,
  );
  const rows = uniqueByCik(frame.rows);
  const rand = mulberry32(RANDOM_SEED);
  for (let i = rows.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const x = rows[i];
    const y = rows[j];
    if (x && y) {
      rows[i] = y;
      rows[j] = x;
    }
  }
  log(
    `   rule: the frame's ${rows.length} filers sorted by CIK, shuffled by mulberry32(${RANDOM_SEED}) (Fisher-Yates), walked in order; skipped: one already chosen, a fund (SIC 6722 or 6726, or "fund", "ETF" or "portfolio" in the name) and one with no 10-K or 10-Q in its submissions`,
  );
  const filers: Filer[] = [];
  const picks: unknown[] = [];
  let tries = 0;
  for (const r of rows) {
    if (filers.length >= RANDOM_COUNT || tries >= RANDOM_MAX_TRIES) break;
    tries += 1;
    const who = `${r.entityName} (CIK ${r.cik})`;
    if (chosen.has(r.cik)) {
      log(`      ${who}: already chosen`);
      continue;
    }
    if (isFund(null, r.entityName)) {
      log(`      ${who}: a fund by its name, skipped`);
      continue;
    }
    const sub = await submissionsOf(r.cik, r.entityName);
    if (isFund(sub, r.entityName)) {
      log(`      ${who}: a fund (SIC ${sub?.sic ?? 'blank'}), skipped`);
      continue;
    }
    if (!hasPeriodic(sub)) {
      log(`      ${who}: no 10-K or 10-Q in its submissions, skipped`);
      continue;
    }
    chosen.add(r.cik);
    const ticker = sampleTicker(r.cik, sub);
    const f = filer(`R-${ticker}`, Number(r.cik), 'random', ticker);
    filers.push(f);
    log(
      `      ${f.label}: ${who}, SIC ${sub?.sic ?? 'blank'}; Assets ${mm(r.val)} at ${r.end}`,
    );
    picks.push({
      cik: r.cik,
      name: r.entityName,
      sic: sub?.sic ?? null,
      assets: r.val,
      end: r.end,
      label: f.label,
    });
  }
  log(`   ${filers.length} picked in ${tries} tries`);
  return { filers, picks };
}

// ── Running one filer, and the files ──────────────────────────────────────────

async function runFiler(f: Filer, detailEnds: number): Promise<void> {
  const sub = await submissionsOf(f.cik, f.label);
  const loaded = await loadFiler(f, sub);
  loadedAll.push(loaded);
  if (!loaded.facts) {
    const err = loaded.cf.error ? ` (${loaded.cf.error})` : '';
    log(
      `\n=== ${f.label} (CIK ${f.cik}): companyfacts HTTP ${loaded.cf.status || 'no answer'}${err}; nothing to read ===`,
    );
    return;
  }
  const a = analyze(loaded);
  if (!a) return;
  analyses.push(a);
  printFiler(a, detailEnds);
  summarizeFiler(a, detailEnds === DETAIL_ENDS);
  printHistory(a);
  log(
    `   -- zero against missing (every examined end: the newest ${QUARTERS} and every fiscal year-end):`,
  );
  const z = zeroAgainstMissing(a);
  if (z.length === 0) {
    log('      none: some route builds a non-zero total at every one');
  }
  zeroByLabel.set(f.label, z);
}

/** Every pattern tag's fact at one end (the route tags among them), as [value, accession, form, filed]. */
function pickFacts(r: Reading, tags: Set<string>): Record<string, unknown> {
  return Object.fromEntries(
    [...r.entries()]
      .filter(([tag]) => tags.has(tag))
      .map(([tag, x]) => [tag, [x.value, x.accn, x.form, x.filed]]),
  );
}

function writeFiles(): void {
  const generatedAt = new Date().toISOString();
  const inventory = analyses.map((a) => {
    const tags = new Set([...a.facts.patternTags, ...a.routeTags]);
    return {
      label: a.loaded.filer.label,
      cik: a.loaded.filer.cik,
      name: a.facts.entityName,
      group: a.loaded.filer.group,
      sic: a.loaded.sic,
      type: a.loaded.type,
      typeWhy: a.loaded.typeWhy,
      companyfacts: a.loaded.cf,
      ends: a.ends.examined,
      allEnds: a.ends.all,
      fyEnds: a.ends.fyEnds,
      inventory: a.inventory,
      switches: a.switches,
      yearEndOnly: Object.fromEntries(a.yearEndOnly),
      facts: Object.fromEntries(
        a.ends.examined.map((e) => {
          const last = pickFacts(lastReading(a.facts, e.end), tags);
          const own = e.own
            ? pickFacts(ownReading(a.facts, e.end, e.own).reading, tags)
            : null;
          return [e.end, { last, own }];
        }),
      ),
    };
  });
  writeOut(
    'inventory.json',
    JSON.stringify({
      generatedAt,
      pattern: DEBT_PATTERN_PARTS,
      filers: inventory,
    }),
  );
  const routes = analyses.map((a) => ({
    label: a.loaded.filer.label,
    allowed: a.allowed,
    ends: a.evals.map((e) => ({
      ...e,
      checksTight: Object.fromEntries(
        Object.entries(e.checksTight).map(([k, c]) => [k, [c.verdict, c.diff]]),
      ),
    })),
  }));
  writeOut(
    'routes.json',
    JSON.stringify({
      generatedAt,
      filingTolerance: FILING_TOLERANCE,
      tightUsd: TIGHT_USD,
      filers: routes,
    }),
  );
  summary.history = Object.fromEntries(
    analyses.map((a) => [a.loaded.filer.label, historyOf(a)]),
  );
  summary.zeroAgainstMissing = Object.fromEntries(zeroByLabel);
  summary.doubleCounts = Object.fromEntries(
    analyses.map((a) => [
      a.loaded.filer.label,
      a.evals
        .filter((e) => e.doubles.length > 0)
        .map((e) => ({ end: e.end, doubles: e.doubles })),
    ]),
  );
  summary.repeatedTerms = Object.fromEntries(
    analyses.map((a) => [
      a.loaded.filer.label,
      a.evals
        .filter((e) => e.repeats.length > 0)
        .map((e) => ({ end: e.end, repeats: e.repeats })),
    ]),
  );
  summary.paperOpen = Object.fromEntries(
    analyses.map((a) => [
      a.loaded.filer.label,
      a.evals
        .filter((e) => e.paperOpen.length > 0)
        .map((e) => ({ end: e.end, paperOpen: e.paperOpen })),
    ]),
  );
  writeOut(
    'summary.json',
    JSON.stringify({ generatedAt, ...summary }, null, 1),
  );
  writeOut(
    'requests.json',
    JSON.stringify(
      reqs.map((r) => ({
        path: r.path,
        caller: r.caller,
        status: r.status,
        ms: r.ms,
        ttfbMs: r.ttfbMs,
        bytes: r.bytes,
        fromCache: r.fromCache,
      })),
    ),
  );
}

function requestSummary(): void {
  log('\n=== REQUESTS ===');
  const sent = reqs.filter((r) => !r.fromCache);
  const kinds = new Map<string, number>();
  for (const r of reqs) {
    const kind = r.path
      .split('/')
      .slice(0, 4)
      .join('/')
      .replace(/CIK\d+.*/, 'CIK*');
    const disk = r.fromCache ? ' (disk)' : '';
    bump(kinds, `${kind} HTTP ${r.status}${disk}`);
  }
  log(
    `   ${reqs.length} data.sec.gov requests: ${sent.length} sent to SEC, ${reqs.length - sent.length} served from the disk cache`,
  );
  for (const [k, n] of [...kinds.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    log(`      ${k}: ${n}`);
  }
  const ms = sent.map((r) => r.ms);
  if (ms.length > 0) {
    log(
      `   sent: ms median ${Math.round(median(ms))}, 95th percentile ${Math.round(percentile(ms, 0.95))}, slowest ${Math.max(...ms)}`,
    );
  }
  if (notKept > 0) {
    log(`   ${notKept} bodies held a redacted value and were not kept on disk`);
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────

const startedAt = Date.now();
log(
  `Stocks view Phase 1a probe, SEC debt (plan Task 6c): ${new Date().toISOString()}`,
);
log(`output dir: ${OUT_DIR}; raw cache: ${RAW_DIR}`);
log(
  'SEC_USER_AGENT: set (never printed); Redis variables and SENTRY_DSN deleted before the imports (ruling R9); limiter in its per-instance fallback (4 a second)',
);
log(`filters: ${only ? only.join(',') : 'none (the whole run)'}`);
log(
  `pattern: /${DEBT_PATTERN_PARTS.join('|')}/ over us-gaap tag names; USD instant facts of ${[...FACT_FORMS].join(', ')}`,
);
const tagList = SHORTS.map((s) => `${s} ${TAG[s]}`).join('; ');
log(`tags: ${tagList}`);
log(
  `tolerances: 1M (a gap above $1M differs) and FT, Task 13b's FILING_TOLERANCE (above ${FILING_TOLERANCE.pct * 100}% of the larger and above $${FILING_TOLERANCE.usd / 1e6}M); amounts in $ millions`,
);
log(
  "routes: c1 CMBC; c2 DC; c3 LTDC + current lease; n1 CMB; n2 LTDN + non-current lease; n3 LTD - LTDC + non-current lease, less the STB or CP that LTD holds beyond LTDC and, where LTD holds the leases, the current lease; each pairing c+n; t1 DCLO; t2 CMBT; t3 DLS + lease; t4 LTD + lease; t5 (REIT) NP, SD, UD, LOC, LP, CP. Every current and total route adds STB and CP where tagged and not inside its line, at any depth of the nesting. Read as 0, a pairing needs one of its two lines, and an n3 read as 0 that holds the current line (LTDC missing, LTD holding CMBC or DC) pairs only with a missing current line. Under the lease state zero-combined (no lease fact, a combined line filed), a side's lease is 0 only where its combined line equals its plain line (CMBC and LTDC, CMB and LTDN) at the reading's tolerance, at the end or by the year-end relation; else that side's lease is missing (ruling R43). Where STB and CP differ, CP is inside STB where STB = CP + OSTB holds and goes with it; else both are added, and where STB is above a non-zero CP the total with CP inside STB prints beside (ruling R44).",
);
log(
  "double-count check: in each reading (last-filed at FT, last-filed at 1M, the end's own filing), every route's addends, built or read as 0, written as what they hold by the checks that hold at the end; a fact counted more than once prints as A FACT COUNTED TWICE (a fact a take-off nets to 0 is not seen, nor a containment no check shows); STB holds the paper where STB = CP + OSTB holds; a line whose makeup holds one term twice prints as A MAKEUP HOLDS A TERM TWICE; CP added beside a larger STB that no check shows holds it or not prints apart as CP MAY BE COUNTED TWICE",
);
const leaseOk =
  edgar.LEASE_TAGS_ASC842.join() === [TAG.FLL, TAG.FLLC, TAG.FLLN].join() &&
  edgar.LEASE_TAGS_PRE842.join() === [TAG.CLO, TAG.CLOC, TAG.CLON].join();
log(
  `the lease tags match the client's LEASE_TAGS_ASC842 and LEASE_TAGS_PRE842: ${leaseOk ? 'yes' : 'NO'}`,
);

await section('TICKERS', () => {
  log(
    `Phase 0's company_tickers.json read from disk: ${loadTickers()} tickers`,
  );
});

const selected = (f: Filer): boolean =>
  only === undefined || only.includes(f.label);

for (const f of BASE_FILERS.filter(selected)) {
  await section(`FILER ${f.label}`, () => runFiler(f, DETAIL_ENDS));
}

if (only === undefined) {
  const samples: Filer[] = [];
  await section('TAG-DIVERSE SAMPLE', async () => {
    const got = await pickTagDiverse();
    samples.push(...got.filers);
    summary.tagDiverse = got.picks;
  });
  await section('RANDOM SAMPLE', async () => {
    const got = await pickRandom();
    samples.push(...got.filers);
    summary.random = got.picks;
  });
  for (const f of samples) {
    await section(`FILER ${f.label}`, () => runFiler(f, SAMPLE_DETAIL_ENDS));
  }
}

await section('STOP', () => {
  summary.stop = stopTable();
});
await section('DOUBLE COUNTS', () => {
  const hit = analyses.filter((a) => a.evals.some((e) => e.doubles.length > 0));
  const ends = hit.flatMap((a) => a.evals.filter((e) => e.doubles.length > 0));
  log(
    `\n=== DOUBLE COUNTS: a route (built or read as 0; last-filed at FT, last-filed at 1M or own filing) counting one fact twice, at ${ends.length} examined ends of ${hit.length} filers: ${hit.map((a) => a.loaded.filer.label).join(', ') || 'none'} (each listed in its filer's summary) ===`,
  );
  for (const a of hit) {
    for (const e of a.evals.filter((x) => x.doubles.length > 0)) {
      log(`   ${a.loaded.filer.label} ${e.end}: ${doubleText(e.doubles)}`);
    }
  }
  // Ruling R44: the ends the check can't see, apart.
  const open = analyses.filter((a) =>
    a.evals.some((e) => e.paperOpen.length > 0),
  );
  const openEnds = open.flatMap((a) =>
    a.evals.filter((e) => e.paperOpen.length > 0),
  );
  log(
    `   apart, ${PAPER_HEAD}, which the check can't see: at ${openEnds.length} examined ends of ${open.length} filers: ${open.map((a) => a.loaded.filer.label).join(', ') || 'none'}`,
  );
  for (const a of open) {
    for (const e of a.evals.filter((x) => x.paperOpen.length > 0)) {
      log(`   ${a.loaded.filer.label} ${e.end}: ${paperText(e.paperOpen)}`);
    }
  }
});
await section('REPEATED TERMS', () => {
  const hit = analyses.filter((a) => a.evals.some((e) => e.repeats.length > 0));
  const ends = hit.flatMap((a) => a.evals.filter((e) => e.repeats.length > 0));
  log(
    `\n=== REPEATED TERMS: a tagged line whose makeup, followed down, holds one term twice (two checks that can't both be right), at ${ends.length} examined ends of ${hit.length} filers ===`,
  );
  for (const a of hit) {
    for (const e of a.evals.filter((x) => x.repeats.length > 0)) {
      log(`   ${a.loaded.filer.label} ${e.end}: ${repeatText(e.repeats)}`);
    }
  }
});
await section('FMP', () => {
  summary.fmp = fmpComparison();
});
await section('OPERATING LEASES', () => {
  summary.operatingLeases = operatingLeaseCheck();
});
await section('LAG', () => {
  summary.lag = lagOf();
});
await section('CIKS', () => {
  summary.ciks = cikCoverage();
});
await section('COST', () => {
  summary.cost = requestCost();
});
await section('CROSS-CHECK', () => {
  summary.crossCheck6a = crossCheck6a();
});
await section('REQUESTS', requestSummary);
await section('FILES', writeFiles);

if (stopReason) exitCode = 2;
const sentCount = reqs.filter((r) => !r.fromCache).length;
log(
  `\nrun took ${Math.round((Date.now() - startedAt) / 1000)} s, ${reqs.length} data.sec.gov requests (${sentCount} sent)`,
);
writeFileSync(join(OUT_DIR, 'run.log'), redact(`${printed.join('\n')}\n`));
console.log(`\nrun log: ${join(OUT_DIR, 'run.log')}`);
process.exit(exitCode);
