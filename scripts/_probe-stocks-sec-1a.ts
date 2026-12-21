/**
 * Phase 1a probe for the Stocks view, SEC half (plan Task 6a): what live EDGAR
 * serves for the two things Tasks 13b and 13c will rely on, finance-lease
 * balances and point-in-time share counts, plus XOM's two CIKs. It makes no FMP
 * call. Results go in the design spec's "As found, Phase 1a: SEC" section.
 *
 * It calls the real client (`api/_lib/stocks/edgar-client.ts`:
 * `getSubmissionsProjection`, `getFinanceLeaseFacts`, `getSharesOutstandingFacts`)
 * and adds the requests the client has no function for, as raw `companyconcept`
 * and `frames` GETs on data.sec.gov. Every request, the client's and the raw
 * ones, takes a slot from `acquireEdgarSlot()` first and carries `User-Agent`
 * from SEC_USER_AGENT. `globalThis.fetch` is wrapped for data.sec.gov only, to
 * time every request, count its decoded bytes and scan every `companyconcept`
 * body for a `val` that is null or not a number.
 *
 * No write to production Redis (ruling R9). `.env.local` and `.env` are loaded,
 * then the four Redis variables are deleted BEFORE anything from api/ is
 * imported (static imports hoist, so the api/ modules are imported dynamically
 * below). The limiter then runs its per-instance fallback (4 a second) and the
 * client's caches fail soft (a warn, which LOG_LEVEL=error hides). SENTRY_DSN is
 * deleted too.
 *
 * SEC_USER_AGENT is the owner's name and email: it goes only into the request
 * header. It is never printed, logged or written: every printed line (run.log
 * included) and every derived file passes through redact(), which replaces its
 * value (and any email in it) by value. The one raw sample body, the request
 * log and the Phase 0 inputs are SEC's own text and never carry the header. With
 * it unset the script exits before any request. A 403 or 429 stops all further
 * requests for the run.
 *
 * Where it runs (ruling R23). The worktree has no `.env.local`, so run it from
 * the MAIN checkout's directory, pointing at the worktree's script:
 *   cd F:/dev/strike-calculator
 *   npx tsx .worktrees/stocks-p1/scripts/_probe-stocks-sec-1a.ts
 * Paths are relative to the working directory, not to this file: the output
 * goes to docs/tmp/stocks-research/probe-out/sec-1a/ (gitignored) and the
 * Phase 0 company_tickers.json is read from probe-out/edgar/raw/ in the same
 * tree. `--only=WMT,NVDA` runs just those labels (no combined-line search).
 *
 * Saved (relative to probe-out/sec-1a/):
 *   run.log                          the printed output
 *   lease-survey.json                per filer: lease, debt and Assets facts, dates, lag, gaps
 *   share-coverage.json              per filer: 12 quarters, count, diluted average, ratio, band
 *   xom.json                         the two submissions projections, trimmed
 *   combined-line-candidates.json    the frames search for LongTermDebtAndCapitalLeaseObligations
 *   requests.json                    every data.sec.gov request: path, status, ms, bytes
 *   sample-companyconcept-*.json     ONE raw companyconcept body, verbatim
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

import type {
  ConceptFact,
  FinanceLeaseFacts,
  SharesOutstandingFacts,
  SubmissionsProjection,
} from '../api/_lib/stocks/edgar-client.js';

config({ path: '.env.local' });
config({ path: '.env' });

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
const OUT_DIR = join(PROBE_OUT, only ? 'sec-1a-partial' : 'sec-1a');
const PHASE0_RAW = join(PROBE_OUT, 'edgar', 'raw');

const DATA = 'https://data.sec.gov';
const DAY_MS = 86_400_000;
/** Task 13b's LEASE_MATCH_DAYS and Task 13c's "within 7 days". */
const MATCH_DAYS = 7;
/** Task 13b's LEASE_FACT_CARRY_DAYS: the stop is a gap over it. */
const CARRY_DAYS = 380;
/** Task 13c's PIT_SHARES_BAND. */
const BAND_LO = 0.75;
const BAND_HI = 1.33;
const QUARTERS = 12;
const RAW_TIMEOUT_MS = 30_000;
const FRAMES_TIMEOUT_MS = 90_000;

const userAgent = (process.env.SEC_USER_AGENT ?? '').trim();
if (userAgent === '') {
  console.log(
    'SEC_USER_AGENT is not set in .env.local or .env (run this from F:/dev/strike-calculator, the main checkout; the worktree has no env file). No request was made.',
  );
  process.exit(1);
}
mkdirSync(OUT_DIR, { recursive: true });

// ── Output: every line is redacted, echoed and kept for run.log ───────────────

const SECRETS = [
  userAgent,
  ...userAgent.split(/\s+/).filter((part) => part.includes('@')),
].filter((value) => value.length >= 6);

function redact(text: string): string {
  let out = text;
  for (const value of SECRETS) out = out.split(value).join('[redacted]');
  return out;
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

function fmtNum(n: number): string {
  return Number.isFinite(n) ? n.toLocaleString('en-US') : 'NaN';
}

/** Dollars or shares in millions, one decimal: 6,761M. */
function fmtM(n: number): string {
  return `${(n / 1e6).toLocaleString('en-US', { maximumFractionDigits: 1 })}M`;
}

function fmtKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)}K`;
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

/** "3 x carried, 1 x missing …": how often each key occurs. */
function tally(keys: string[]): string {
  const counts = new Map<string, number>();
  for (const key of keys) bump(counts, key);
  return (
    [...counts.entries()].map(([k, n]) => `${n} x ${k}`).join(', ') || 'none'
  );
}

function pairs(map: Map<string, number>): string {
  return (
    [...map.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `${k}:${n}`)
      .join(' ') || 'none'
  );
}

function ratioText(r: number | null): string {
  return r === null ? 'n/a' : r.toFixed(3);
}

// ── The request layer: a fetch wrapper that times, sizes and scans ────────────

type ReqKind =
  'submissions' | 'submissions-page' | 'concept' | 'frames' | 'other';

interface ReqRecord {
  kind: ReqKind;
  path: string;
  cik: string;
  taxonomy: string;
  tag: string;
  /** Who made the request: the real client, or this script's raw helper. */
  caller: 'client' | 'raw';
  status: number;
  /** Until the headers arrived. */
  ttfbMs: number;
  /** Until the whole body had arrived (a copy of the body is read for this). */
  ms: number;
  /** Decoded body length. */
  bytes: number;
}

const reqs: ReqRecord[] = [];
const pending: Promise<void>[] = [];
let stopReason: string | null = null;
let currentCaller: ReqRecord['caller'] = 'client';

function classify(
  path: string,
): Pick<ReqRecord, 'kind' | 'cik' | 'taxonomy' | 'tag'> {
  const concept =
    /^\/api\/xbrl\/companyconcept\/CIK(\d+)\/([\w-]+)\/(\w+)\.json$/.exec(path);
  if (concept) {
    return {
      kind: 'concept',
      cik: concept[1] ?? '',
      taxonomy: concept[2] ?? '',
      tag: concept[3] ?? '',
    };
  }
  const sub = /^\/submissions\/CIK(\d+)(-submissions-\d+)?\.json$/.exec(path);
  if (sub) {
    return {
      kind: sub[2] ? 'submissions-page' : 'submissions',
      cik: sub[1] ?? '',
      taxonomy: '',
      tag: '',
    };
  }
  const kind = path.startsWith('/api/xbrl/frames/') ? 'frames' : 'other';
  return { kind, cik: '', taxonomy: '', tag: '' };
}

/** What the scan of every companyconcept body found. */
const scan = {
  bodies: 0,
  unparsable: 0,
  rows: 0,
  notObject: 0,
  topKeys: new Map<string, number>(),
  rowKeys: new Map<string, number>(),
  /** tag -> unit -> bodies */
  units: new Map<string, Map<string, number>>(),
  /** A val that is not a finite number, in a tag that should hold a number. */
  badNumeric: { n: 0, examples: [] as string[] },
  /** The same, in an enumeration tag (the ExtensibleList ones), where a string is expected. */
  badEnumeration: { n: 0, examples: [] as string[] },
  sample: null as string | null,
};

function inspectConceptBody(rec: ReqRecord, text: string): void {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    scan.unparsable += 1;
    return;
  }
  if (!isRecord(body)) {
    scan.unparsable += 1;
    return;
  }
  scan.bodies += 1;
  if (scan.sample === null) {
    // ONE raw body, verbatim: SEC's text, which never carries the User-Agent.
    scan.sample = `sample-companyconcept-${rec.cik}-${rec.tag}.json`;
    writeFileSync(join(OUT_DIR, scan.sample), text);
  }
  for (const key of Object.keys(body)) bump(scan.topKeys, key);
  const isEnumeration = rec.tag.endsWith('ExtensibleList');
  for (const [unit, rows] of Object.entries(asRecord(body.units))) {
    const perUnit = scan.units.get(rec.tag) ?? new Map<string, number>();
    bump(perUnit, unit);
    scan.units.set(rec.tag, perUnit);
    for (const raw of asArray(rows)) {
      scan.rows += 1;
      if (!isRecord(raw)) {
        scan.notObject += 1;
        continue;
      }
      for (const key of Object.keys(raw)) bump(scan.rowKeys, key);
      const val = raw.val;
      if (typeof val === 'number' && Number.isFinite(val)) continue;
      const bucket = isEnumeration ? scan.badEnumeration : scan.badNumeric;
      bucket.n += 1;
      if (bucket.examples.length < 10) {
        bucket.examples.push(
          `CIK ${rec.cik} ${rec.tag} ${unit} end=${asString(raw.end)} accn=${asString(raw.accn)} val=${JSON.stringify(val)}`,
        );
      }
    }
  }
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
  if (stopReason !== null) throw new Error(`stopped: ${stopReason}`);
  const path = url.slice(DATA.length);
  const started = performance.now();
  const res = await realFetch(input, init);
  const ttfbMs = performance.now() - started;
  const rec: ReqRecord = {
    ...classify(path),
    path,
    caller: currentCaller,
    status: res.status,
    ttfbMs,
    ms: ttfbMs,
    bytes: 0,
  };
  reqs.push(rec);
  if (res.status === 403 || res.status === 429) {
    stopReason = `HTTP ${res.status} from data.sec.gov (a 403 means the User-Agent was refused; a 429 means too many requests)`;
    log(`\nSTOPPED CALLING SEC: ${stopReason}`);
  }
  if (res.ok) {
    // A copy of the body: the caller reads the original as it always does.
    pending.push(
      res
        .clone()
        .text()
        .then(
          (text) => {
            rec.ms = performance.now() - started;
            rec.bytes = Buffer.byteLength(text);
            if (rec.kind === 'concept') inspectConceptBody(rec, text);
          },
          () => undefined,
        ),
    );
  }
  return res;
}) as typeof fetch;

/** Wait for every body copy to be read, so the records are complete. */
async function settle(): Promise<void> {
  await Promise.all(pending.splice(0));
}

interface RawGot {
  status: number;
  body: Row | null;
  error: string | null;
}

/** One raw GET of `path` on data.sec.gov, through the limiter. A 404 is a normal answer. */
async function rawGet(
  path: string,
  timeoutMs = RAW_TIMEOUT_MS,
): Promise<RawGot> {
  if (stopReason !== null) {
    return { status: 0, body: null, error: `stopped: ${stopReason}` };
  }
  await acquireEdgarSlot();
  currentCaller = 'raw';
  let res: Response;
  try {
    res = await fetch(`${DATA}${path}`, {
      headers: { 'User-Agent': userAgent, 'Accept-Encoding': 'gzip' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { status: 0, body: null, error: errorText(err) };
  }
  if (!res.ok) {
    res.body?.cancel().catch(() => undefined);
    return { status: res.status, body: null, error: null };
  }
  try {
    const parsed: unknown = JSON.parse(await res.text());
    return isRecord(parsed)
      ? { status: res.status, body: parsed, error: null }
      : { status: res.status, body: null, error: 'body is not a JSON object' };
  } catch (err) {
    return { status: res.status, body: null, error: errorText(err) };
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

// ── companyconcept rows and the client's projection, mirrored ─────────────────

interface RawRow {
  start: string;
  end: string;
  val: number;
  accn: string;
  fy: number;
  fp: string;
  form: string;
  filed: string;
}

interface Fact {
  end: string;
  value: number;
  form: string;
  filed: string;
  accn: string;
}

interface Concept {
  status: number;
  error: string | null;
  entityName: string;
  body: Row;
}

/** The forms the client keeps (edgar-client.ts `FACT_FORMS`). */
const FACT_FORMS: ReadonlySet<string> = new Set([
  '10-K',
  '10-K/A',
  '10-KT',
  '10-KT/A',
  '10-Q',
  '10-Q/A',
]);

async function rawConcept(
  cik: string,
  tag: string,
  taxonomy = 'us-gaap',
): Promise<Concept> {
  const got = await rawGet(
    `/api/xbrl/companyconcept/CIK${cik}/${taxonomy}/${tag}.json`,
  );
  return {
    status: got.status,
    error: got.error,
    entityName: asString(got.body?.entityName),
    body: got.body ?? {},
  };
}

/** The numeric rows of one unit; a row whose val is not a finite number is left out (the scan counts it). */
function rowsOf(concept: Concept, unit: string): RawRow[] {
  const out: RawRow[] = [];
  for (const raw of asArray(asRecord(concept.body.units)[unit])) {
    if (!isRecord(raw)) continue;
    const val = raw.val;
    if (typeof val !== 'number' || !Number.isFinite(val)) continue;
    out.push({
      start: asString(raw.start),
      end: asString(raw.end),
      val,
      accn: asString(raw.accn),
      fy: asNumber(raw.fy),
      fp: asString(raw.fp),
      form: asString(raw.form),
      filed: asString(raw.filed),
    });
  }
  return out;
}

/** The client's projection (`projectFacts`): instant facts of a periodic report, one per end, the one filed last. */
function projectInstants(rows: RawRow[]): Fact[] {
  const best = new Map<string, Fact>();
  for (const r of rows) {
    if (r.start !== '' || !FACT_FORMS.has(r.form)) continue;
    const current = best.get(r.end);
    if (current && r.filed < current.filed) continue;
    best.set(r.end, {
      end: r.end,
      value: r.val,
      form: r.form,
      filed: r.filed,
      accn: r.accn,
    });
  }
  return [...best.values()].sort((a, b) => a.end.localeCompare(b.end));
}

/** Every form that carries an instant fact for each end (not only the one filed last). */
function formsByEnd(rows: RawRow[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const r of rows) {
    if (r.start !== '' || !FACT_FORMS.has(r.form)) continue;
    const set = out.get(r.end) ?? new Set<string>();
    set.add(r.form);
    out.set(r.end, set);
  }
  return out;
}

/** The fact whose end is nearest `date`, within `within` days: the fact and its signed offset (end minus date). */
function nearest<T extends { end: string }>(
  items: readonly T[],
  date: string,
  within = MATCH_DAYS,
): { item: T; offset: number } | null {
  let best: { item: T; offset: number } | null = null;
  for (const item of items) {
    const offset = dayCount(date, item.end);
    if (Math.abs(offset) > within) continue;
    if (!best || Math.abs(offset) < Math.abs(best.offset)) {
      best = { item, offset };
    }
  }
  return best;
}

/** A duration fact ending within 7 days of `date`, `lo` to `hi` days long: the nearest end, then the one filed last. */
function pickDuration(
  rows: RawRow[],
  date: string,
  lo: number,
  hi: number,
): RawRow | null {
  let best: RawRow | null = null;
  let bestOffset = Number.POSITIVE_INFINITY;
  for (const r of rows) {
    if (r.start === '' || !FACT_FORMS.has(r.form)) continue;
    const days = dayCount(r.start, r.end);
    if (days < lo || days > hi) continue;
    const offset = Math.abs(dayCount(date, r.end));
    if (offset > MATCH_DAYS) continue;
    const better =
      offset < bestOffset ||
      (offset === bestOffset && best !== null && r.filed >= best.filed);
    if (better) {
      best = r;
      bestOffset = offset;
    }
  }
  return best;
}

/** The newest `count` balance-sheet ends; two ends under 20 days apart are one quarter (the later wins). */
function lastQuarterEnds(ends: string[], count: number): string[] {
  const kept: string[] = [];
  for (const end of [...new Set(ends)].sort()) {
    const last = kept.at(-1);
    if (last !== undefined && dayCount(last, end) < 20)
      kept[kept.length - 1] = end;
    else kept.push(end);
  }
  return kept.slice(-count);
}

// ── The filers ────────────────────────────────────────────────────────────────

interface Filer {
  label: string;
  ticker: string;
  /** Ten digits. */
  cik: string;
  /** In the lease survey (otherwise only the share-count coverage). */
  survey: boolean;
  /** Known to have more than one class of common stock (my own knowledge, not read from EDGAR). */
  multiClass: boolean;
}

function filer(
  label: string,
  ticker: string,
  cik: number,
  survey = true,
  multiClass = false,
): Filer {
  return {
    label,
    ticker,
    cik: String(cik).padStart(10, '0'),
    survey,
    multiClass,
  };
}

const BASE_FILERS: Filer[] = [
  filer('WMT', 'WMT', 104169),
  filer('AAPL', 'AAPL', 320193),
  filer('AMZN', 'AMZN', 1018724),
  filer('COST', 'COST', 909832),
  filer('KR', 'KR', 56873),
  filer('TGT', 'TGT', 27419),
  filer('HD', 'HD', 354950),
  filer('FDX', 'FDX', 1048911),
  filer('UPS', 'UPS', 1090727, true, true),
  filer('DAL', 'DAL', 27904),
  filer('UAL', 'UAL', 100517),
  filer('CVS', 'CVS', 64803),
  filer('KO', 'KO', 21344),
  filer('DUK', 'DUK', 1326160),
  filer('XOM-NEW', 'XOM', 2115436),
  filer('XOM-OLD', 'XOM', 34088),
  filer('GOOGL', 'GOOGL', 1652044, false, true),
  filer('META', 'META', 1326801, false, true),
  filer('BRK-B', 'BRK-B', 1067983, false, true),
  filer('NVDA', 'NVDA', 1045810, false),
];

/** Tickers among the combined-line candidates that I know have more than one class of common stock (my knowledge, not read from EDGAR). */
const MULTI_CLASS_TICKERS: ReadonlySet<string> = new Set([
  'CMCSA',
  'FOXA',
  'FOX',
  'NWSA',
  'NWS',
  'LEN',
  'MKC',
  'GOOG',
  'UA',
  'UAA',
]);

/** Splits inside the 12-quarter window that the share-count check knows of (plan: WMT 3-for-1, NVDA 10-for-1). */
const KNOWN_SPLITS: Record<string, { date: string; factor: number }[]> = {
  WMT: [{ date: '2024-02-26', factor: 3 }],
  NVDA: [{ date: '2024-06-10', factor: 10 }],
};

const LEASE_TAGS: readonly string[] = [
  ...edgar.LEASE_TAGS_ASC842,
  ...edgar.LEASE_TAGS_PRE842,
];
const DEBT_TAGS = [
  'LongTermDebtCurrent',
  'LongTermDebtNoncurrent',
  'LongTermDebt',
  'DebtCurrent',
  'ShortTermBorrowings',
  'CommercialPaper',
  'LongTermDebtAndCapitalLeaseObligations',
  'LongTermDebtAndCapitalLeaseObligationsCurrent',
] as const;
const EXTENSIBLE_TAGS = [
  'FinanceLeaseLiabilityCurrentStatementOfFinancialPositionExtensibleList',
  'FinanceLeaseLiabilityNoncurrentStatementOfFinancialPositionExtensibleList',
] as const;
const COMBINED_TAG = 'LongTermDebtAndCapitalLeaseObligations';
const DILUTED_TAG = 'WeightedAverageNumberOfDilutedSharesOutstanding';

// ── Phase 0's company_tickers.json, read from disk (no request) ──────────────

const tickerByCik = new Map<string, string>();
const cikByTicker = new Map<string, string>();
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
    if (ticker === '' || cik === 'NaN') continue;
    if (!tickerByCik.has(cik)) tickerByCik.set(cik, ticker);
    if (!cikByTicker.has(ticker)) cikByTicker.set(ticker, cik);
  }
  return cikByTicker.size;
}

// ── One filer's lease survey ──────────────────────────────────────────────────

interface TagResult {
  status: number;
  error: string | null;
  facts: Fact[];
  /** Unit keys the body carried. */
  units: string[];
}

interface GapStat {
  days: number;
  from: string;
  to: string;
}

interface SurveyRecord {
  label: string;
  ticker: string;
  cik: string;
  name: string;
  multiClass: boolean;
  submissions: {
    sic: string | null;
    stateOfIncorporation: string | null;
    firstFilingDate: string | null;
    windowMonths: number;
    latest10K: string | null;
    latest10Q: string | null;
    tickers: string[];
  } | null;
  leaseError: string | null;
  leaseTags: Record<string, Fact[]>;
  debt: Record<string, TagResult>;
  extensible: Record<string, TagResult & { values: string[] }>;
  assets: Fact[];
  assetFormsByEnd: Record<string, string[]>;
  /** The accession of the filing that first reported each Assets end. */
  assetAccnByEnd: Record<string, string>;
  dates: {
    latestFY: string | null;
    latestQuarter: string | null;
    lastFYBefore2019: string | null;
  };
  lag: {
    newestAssetsEnd: string | null;
    newestAssetsFiled: string | null;
    latest10QReportDate: string | null;
    latest10KReportDate: string | null;
    behind10QDays: number | null;
    /** Newest Assets end against the period of the newest 10-K or 10-Q, whichever was filed last (positive: EDGAR's facts trail it). */
    behindNewestPeriodicDays: number | null;
    latestPeriodicFiled: string | null;
    latestPeriodicAccession: string | null;
    latestPeriodicInFacts: boolean | null;
  };
  pattern: string;
  window3FY: { from: string | null; leaseEnds: number; assetEnds: number };
  gapWindow3FY: GapStat | null;
  gapSince2019: GapStat | null;
  gapAllHistory: GapStat | null;
  /** The largest carry any in-window balance sheet needs (a balance sheet with a lease fact within 7 days needs none). */
  carry: { days: number; assetEnd: string; leaseEnd: string } | null;
  /** Every in-window balance sheet whose newest earlier lease fact is over CARRY_DAYS back, or that has no earlier lease fact at all. */
  carryOver: CarryNeed[];
  formTally: Record<string, number>;
}

interface CarryNeed {
  assetEnd: string;
  /** The newest lease fact at or before the balance sheet; null when there is none. */
  leaseEnd: string | null;
  daysBack: number | null;
  /** The next lease fact after the balance sheet, and its distance. */
  nextLeaseEnd: string | null;
  daysAfter: number | null;
  /** What Task 13b's rule, as written, gives this balance sheet. */
  rule: string;
}

function tagResult(c: Concept, unit: string): TagResult {
  return {
    status: c.status,
    error: c.error,
    facts: projectInstants(rowsOf(c, unit)),
    units: Object.keys(asRecord(c.body.units)),
  };
}

function gapOf(ends: string[]): GapStat | null {
  let best: GapStat | null = null;
  for (let i = 1; i < ends.length; i += 1) {
    const from = ends[i - 1] ?? '';
    const to = ends[i] ?? '';
    const days = dayCount(from, to);
    if (!best || days > best.days) best = { days, from, to };
  }
  return best;
}

/**
 * What each balance sheet from `from` on needs from Task 13b's lease rule: a
 * balance sheet with a lease fact within LEASE_MATCH_DAYS (7) needs nothing;
 * any other looks back to the newest lease fact at or before it.
 */
function carryNeeds(
  leaseEnds: string[],
  assetEnds: string[],
  from: string,
): CarryNeed[] {
  const leaseItems = leaseEnds.map((end) => ({ end }));
  const needs: CarryNeed[] = [];
  for (const p of assetEnds) {
    if (p < from || nearest(leaseItems, p) !== null) continue;
    const prior = leaseEnds.filter((e) => e <= p).at(-1) ?? null;
    const next = leaseEnds.find((e) => e > p) ?? null;
    const daysBack = prior === null ? null : dayCount(prior, p);
    const daysAfter = next === null ? null : dayCount(p, next);
    const factAfter = daysAfter !== null && daysAfter <= CARRY_DAYS;
    needs.push({
      assetEnd: p,
      leaseEnd: prior,
      daysBack,
      nextLeaseEnd: next,
      daysAfter,
      rule:
        daysBack !== null && daysBack <= CARRY_DAYS
          ? 'carried'
          : factAfter
            ? `missing (the "anything else" row: no fact within ${CARRY_DAYS} days before, one within ${CARRY_DAYS} days after)`
            : `0 with the "no finance-lease liability within a year" note (no fact within ${CARRY_DAYS} days before or after)`,
    });
  }
  return needs;
}

/** The largest carry among the needs that have an earlier lease fact. */
function carryOf(
  needs: CarryNeed[],
): { days: number; assetEnd: string; leaseEnd: string } | null {
  let best: { days: number; assetEnd: string; leaseEnd: string } | null = null;
  for (const n of needs) {
    if (n.daysBack === null || n.leaseEnd === null) continue;
    if (!best || n.daysBack > best.days) {
      best = { days: n.daysBack, assetEnd: n.assetEnd, leaseEnd: n.leaseEnd };
    }
  }
  return best;
}

function valueText(facts: readonly Fact[], date: string): string | null {
  const hit = nearest(facts, date);
  if (!hit) return null;
  const off =
    hit.offset === 0 ? '' : ` ${hit.offset > 0 ? '+' : ''}${hit.offset}d`;
  return `${fmtM(hit.item.value)}[${hit.item.form} filed ${hit.item.filed}${off}]`;
}

function describeDate(
  rec: SurveyRecord,
  label: string,
  date: string | null,
): void {
  if (date === null) {
    log(`   ${label}: no such balance sheet`);
    return;
  }
  const tagFacts: [string, readonly Fact[]][] = [
    ...LEASE_TAGS.map((t): [string, readonly Fact[]] => [
      t,
      rec.leaseTags[t] ?? [],
    ]),
    ['Assets', rec.assets],
    ...DEBT_TAGS.map((t): [string, readonly Fact[]] => [
      t,
      rec.debt[t]?.facts ?? [],
    ]),
  ];
  const present: string[] = [];
  const absent: string[] = [];
  for (const [tag, facts] of tagFacts) {
    const text = valueText(facts, date);
    if (text) present.push(`${tag}=${text}`);
    else absent.push(tag);
  }
  log(`   ${label} ${date}: ${present.join('; ') || 'no tag has a fact'}`);
  log(
    `      no fact within ${MATCH_DAYS} days: ${absent.join(', ') || 'none'}`,
  );
}

function leaseRequestsText(cik: string): string[] {
  const wanted = new Set<string>([...LEASE_TAGS, 'Assets']);
  return reqs
    .filter(
      (r) =>
        r.kind === 'concept' &&
        r.cik === cik &&
        wanted.has(r.tag) &&
        r.caller === 'client',
    )
    .map(
      (r) =>
        `${r.tag} ${r.status} ${Math.round(r.ms)}ms (headers ${Math.round(r.ttfbMs)}ms) ${fmtKb(r.bytes)}`,
    );
}

const surveyRecords: SurveyRecord[] = [];
const projections = new Map<string, SubmissionsProjection>();

async function surveyFiler(f: Filer): Promise<SurveyRecord> {
  log(`\n=== ${f.label} (${f.ticker}, CIK ${f.cik}) ===`);
  const sub = await viaClient('submissions', () =>
    edgar.getSubmissionsProjection(f.cik),
  );
  if (sub) projections.set(f.label, sub);
  const lease: FinanceLeaseFacts | null = await viaClient(
    'lease facts (full)',
    () => edgar.getFinanceLeaseFacts(f.cik, 'full'),
  );
  await settle();
  const leaseRequests = leaseRequestsText(f.cik);

  currentCaller = 'raw';
  const assetsConcept = await rawConcept(f.cik, 'Assets');
  const assetRows = rowsOf(assetsConcept, 'USD');
  const assets = projectInstants(assetRows);
  const forms = formsByEnd(assetRows);
  const debt: Record<string, TagResult> = {};
  for (const tag of DEBT_TAGS) {
    debt[tag] = tagResult(await rawConcept(f.cik, tag), 'USD');
  }
  const extensible: SurveyRecord['extensible'] = {};
  for (const tag of EXTENSIBLE_TAGS) {
    const c = await rawConcept(f.cik, tag);
    const unitKeys = Object.keys(asRecord(c.body.units));
    const values = new Set<string>();
    for (const unit of unitKeys) {
      for (const raw of asArray(asRecord(c.body.units)[unit]).slice(-6)) {
        values.add(JSON.stringify(asRecord(raw).val));
      }
    }
    extensible[tag] = {
      status: c.status,
      error: c.error,
      facts: [],
      units: unitKeys,
      values: [...values],
    };
  }
  await settle();

  const name = sub?.name ?? assetsConcept.entityName;
  const leaseTags: Record<string, Fact[]> = {};
  if (lease) {
    for (const [tag, facts] of Object.entries(lease.byTag)) {
      leaseTags[tag] = facts.map((fact: ConceptFact) => ({
        ...fact,
        accn: '',
      }));
    }
    const mine = assets.map((a) => a.end).join(',');
    const theirs = lease.balanceSheetEnds.join(',');
    log(
      `   parity: the client's balanceSheetEnds (${lease.balanceSheetEnds.length}) ${mine === theirs ? 'equal' : 'DIFFER FROM'} this script's projection of its own Assets request (${assets.length})`,
    );
  }
  const record = buildSurveyRecord(
    f,
    name,
    sub,
    lease,
    leaseTags,
    debt,
    extensible,
    assets,
    forms,
    assetRows,
  );
  printSurvey(record, sub, assetsConcept, leaseRequests);
  surveyRecords.push(record);
  return record;
}

function fyAndQuarterEnds(forms: Map<string, Set<string>>): {
  fy: string[];
  quarter: string[];
} {
  const fy: string[] = [];
  const quarter: string[] = [];
  for (const [end, set] of [...forms.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    if ([...set].some((form) => form.startsWith('10-K'))) fy.push(end);
    else quarter.push(end);
  }
  return { fy, quarter };
}

function buildSurveyRecord(
  f: Filer,
  name: string,
  sub: SubmissionsProjection | null,
  lease: FinanceLeaseFacts | null,
  leaseTags: Record<string, Fact[]>,
  debt: Record<string, TagResult>,
  extensible: SurveyRecord['extensible'],
  assets: Fact[],
  forms: Map<string, Set<string>>,
  assetRows: RawRow[],
): SurveyRecord {
  const { fy, quarter } = fyAndQuarterEnds(forms);
  const latestFY = fy.at(-1) ?? null;
  const latestQuarter = quarter.at(-1) ?? null;
  const before2019 = fy.filter((e) => e < '2019-01-01').at(-1) ?? null;
  const newest = assets.at(-1) ?? null;
  const latest10K = sub?.latestByForm['10-K'] ?? null;
  const latest10Q = sub?.latestByForm['10-Q'] ?? null;
  const periodic = [latest10K, latest10Q]
    .filter((r): r is NonNullable<typeof r> => r !== null)
    .sort((a, b) => b.filingDate.localeCompare(a.filingDate))[0];
  const accns = new Set(assetRows.map((r) => r.accn));

  const leaseEnds = [
    ...new Set(
      Object.values(leaseTags).flatMap((facts) => facts.map((x) => x.end)),
    ),
  ].sort();
  const assetEnds = assets.map((a) => a.end);
  const fyIndex = latestFY === null ? -1 : fy.indexOf(latestFY);
  const windowFrom =
    fyIndex >= 0 ? (fy[Math.max(0, fyIndex - 3)] ?? null) : null;
  const inWindowLease = leaseEnds.filter(
    (e) => windowFrom !== null && e >= windowFrom,
  );
  const inWindowAssets = assetEnds.filter(
    (e) => windowFrom !== null && e >= windowFrom,
  );
  // No window (XOM's new CIK has no fiscal year yet): nothing to carry.
  const needs =
    windowFrom === null ? [] : carryNeeds(leaseEnds, assetEnds, windowFrom);

  const formTally: Record<string, number> = {};
  for (const fact of Object.values(leaseTags).flat()) {
    if (windowFrom !== null && fact.end >= windowFrom) {
      formTally[fact.form] = (formTally[fact.form] ?? 0) + 1;
    }
  }
  const fyAssets = new Set(fy);
  const matched = (end: string): boolean =>
    nearest(
      inWindowLease.map((e) => ({ end: e })),
      end,
    ) !== null;
  const atFy = inWindowAssets.filter(
    (e) => fyAssets.has(e) && matched(e),
  ).length;
  const atQuarter = inWindowAssets.filter(
    (e) => !fyAssets.has(e) && matched(e),
  ).length;
  const quarterAssets = inWindowAssets.filter((e) => !fyAssets.has(e)).length;
  const pattern = leasePattern(
    inWindowLease.length,
    atFy,
    atQuarter,
    quarterAssets,
  );

  return {
    label: f.label,
    ticker: f.ticker,
    cik: f.cik,
    name,
    multiClass: f.multiClass,
    submissions: sub
      ? {
          sic: sub.sic,
          stateOfIncorporation: sub.stateOfIncorporation,
          firstFilingDate: sub.firstFilingDate,
          windowMonths: sub.windowMonths,
          latest10K: latest10K
            ? `${latest10K.reportDate} filed ${latest10K.filingDate}`
            : null,
          latest10Q: latest10Q
            ? `${latest10Q.reportDate} filed ${latest10Q.filingDate}`
            : null,
          tickers: sub.tickers,
        }
      : null,
    leaseError: lease ? null : 'getFinanceLeaseFacts failed (see the log)',
    leaseTags,
    debt,
    extensible,
    assets,
    assetFormsByEnd: Object.fromEntries(
      [...forms.entries()].map(([end, set]) => [end, [...set].sort()]),
    ),
    assetAccnByEnd: Object.fromEntries(firstAccnByEnd(assetRows)),
    dates: { latestFY, latestQuarter, lastFYBefore2019: before2019 },
    lag: {
      newestAssetsEnd: newest?.end ?? null,
      newestAssetsFiled: newest?.filed ?? null,
      latest10QReportDate: latest10Q?.reportDate ?? null,
      latest10KReportDate: latest10K?.reportDate ?? null,
      behind10QDays:
        newest && latest10Q?.reportDate
          ? dayCount(newest.end, latest10Q.reportDate)
          : null,
      behindNewestPeriodicDays:
        newest && periodic?.reportDate
          ? dayCount(newest.end, periodic.reportDate)
          : null,
      latestPeriodicAccession: periodic?.accession ?? null,
      latestPeriodicFiled: periodic?.filingDate ?? null,
      latestPeriodicInFacts: periodic ? accns.has(periodic.accession) : null,
    },
    pattern,
    window3FY: {
      from: windowFrom,
      leaseEnds: inWindowLease.length,
      assetEnds: inWindowAssets.length,
    },
    gapWindow3FY: gapOf(inWindowLease),
    gapSince2019: gapOf(leaseEnds.filter((e) => e >= '2019-01-01')),
    gapAllHistory: gapOf(leaseEnds),
    carry: carryOf(needs),
    carryOver: needs.filter(
      (n) => n.daysBack === null || n.daysBack > CARRY_DAYS,
    ),
    formTally,
  };
}

function leasePattern(
  leaseEnds: number,
  atFy: number,
  atQuarter: number,
  quarterAssets: number,
): string {
  if (leaseEnds === 0) return 'no lease fact in the window';
  if (quarterAssets > 0 && atQuarter / quarterAssets >= 0.75) {
    return `every quarter and year-end (${atQuarter} of ${quarterAssets} quarter ends, ${atFy} year-ends)`;
  }
  if (atQuarter === 0)
    return `year-ends only (${atFy} year-ends; 0 of ${quarterAssets} quarter ends)`;
  return `some quarters (${atQuarter} of ${quarterAssets} quarter ends, ${atFy} year-ends)`;
}

function gapText(g: GapStat | null): string {
  return g
    ? `${g.days} d (${g.from} to ${g.to})`
    : 'n/a (fewer than two lease facts)';
}

function printSurvey(
  rec: SurveyRecord,
  sub: SubmissionsProjection | null,
  assetsConcept: Concept,
  leaseRequests: string[],
): void {
  if (rec.submissions) {
    const s = rec.submissions;
    log(
      `   submissions: "${rec.name}", SIC ${s.sic ?? 'none'}, state ${s.stateOfIncorporation ?? 'none'}, first filing ${s.firstFilingDate ?? 'none'}, window ${s.windowMonths} months, tickers ${s.tickers.join(',') || 'none'}; latest 10-K ${s.latest10K ?? 'none'}; latest 10-Q ${s.latest10Q ?? 'none'}`,
    );
  }
  const assetsError = assetsConcept.error ? ` (${assetsConcept.error})` : '';
  const assetsRange =
    rec.assets.length > 0
      ? `, ${rec.assets[0]?.end} to ${rec.assets.at(-1)?.end}`
      : '';
  log(
    `   Assets request: HTTP ${assetsConcept.status || 'no answer'}${assetsError}; ${rec.assets.length} balance-sheet ends${assetsRange}`,
  );
  const lag = rec.lag;
  const behind =
    lag.behind10QDays === null
      ? 'n/a'
      : `${lag.behind10QDays} days behind the 10-Q's period`;
  const behindNewest =
    lag.behindNewestPeriodicDays === null
      ? 'n/a'
      : `${lag.behindNewestPeriodicDays} days behind`;
  const inFacts = presence(lag.latestPeriodicInFacts, 'IN', 'NOT in');
  const noSubmissions = sub ? '' : ' (no submissions)';
  log(
    `   EDGAR lag: newest Assets end ${lag.newestAssetsEnd ?? 'none'} (filed ${lag.newestAssetsFiled ?? 'n/a'}); latest 10-Q reportDate ${lag.latest10QReportDate ?? 'none'}; latest 10-K reportDate ${lag.latest10KReportDate ?? 'none'}; against the 10-Q: ${behind}; against the newest periodic filing (filed ${lag.latestPeriodicFiled ?? 'n/a'}): ${behindNewest}; that filing ${lag.latestPeriodicAccession ?? 'n/a'} is ${inFacts} the Assets facts${noSubmissions}`,
  );
  log(
    `   the client's lease requests (${leaseRequests.length}): ${leaseRequests.join(' | ') || 'none'}`,
  );
  describeDate(rec, 'latest fiscal year', rec.dates.latestFY);
  describeDate(rec, 'latest quarter', rec.dates.latestQuarter);
  describeDate(rec, 'last fiscal year before 2019', rec.dates.lastFYBefore2019);
  for (const tag of EXTENSIBLE_TAGS) {
    const e = rec.extensible[tag];
    if (!e) continue;
    const error = e.error ? ` (${e.error})` : '';
    const served =
      e.status === 200
        ? `; units ${e.units.join(',')}; latest values ${e.values.join(', ')}`
        : '';
    log(`   ${tag}: HTTP ${e.status || 'no answer'}${error}${served}`);
  }
  log(
    `   lease facts, last three fiscal years (ends from ${rec.window3FY.from ?? 'n/a'}): ${rec.window3FY.leaseEnds} lease-fact ends against ${rec.window3FY.assetEnds} Assets ends; ${rec.pattern}; forms of the facts as projected (the filing that last carried each end): ${JSON.stringify(rec.formTally)}`,
  );
  log(
    `   longest gap between two lease facts: last three fiscal years ${gapText(rec.gapWindow3FY)}; since 2019 ${gapText(rec.gapSince2019)}; all history ${gapText(rec.gapAllHistory)}`,
  );
  const carry = rec.carry
    ? `${rec.carry.days} d (${rec.carry.assetEnd} from ${rec.carry.leaseEnd})`
    : 'n/a';
  log(
    `   largest carry the engine would need (a balance-sheet end in the window and the newest lease fact at or before it): ${carry}`,
  );
  if (rec.carryOver.length > 0) {
    const list = rec.carryOver
      .map((n) => {
        const back =
          n.leaseEnd === null
            ? 'no earlier lease fact'
            : `${n.daysBack} d from ${n.leaseEnd}`;
        const after =
          n.nextLeaseEnd === null
            ? 'none after'
            : `next ${n.nextLeaseEnd}, ${n.daysAfter} d after`;
        return `${n.assetEnd} (${back}; ${after}; rule: ${n.rule})`;
      })
      .join('; ');
    log(
      `   balance sheets in the window needing a carry over ${CARRY_DAYS} days, or with no earlier lease fact (${rec.carryOver.length} of ${rec.window3FY.assetEnds}): ${list}`,
    );
  }
}

/** `yes` or `no` for a boolean that may be unknown (null prints n/a). */
function presence(value: boolean | null, yes: string, no: string): string {
  if (value === null) return 'n/a';
  return value ? yes : no;
}

// ── Share-count coverage ──────────────────────────────────────────────────────

interface QuarterResult {
  end: string;
  isFyEnd: boolean;
  count: number | null;
  countEnd: string | null;
  countFiled: string | null;
  countForm: string | null;
  denominator: number | null;
  denominatorKind: '3-month' | 'fiscal year' | null;
  denominatorEnd: string | null;
  ratio: number | null;
  inBand: boolean | null;
  splitFactor: number;
  /** The same rule on the diluted average, by its own filed date. */
  denominatorSplitFactor: number;
  adjustedCount: number | null;
  adjustedRatio: number | null;
  adjustedInBand: boolean | null;
  /** Extra, not in the brief: the `dei` cover-page count of the filing that first reported this balance sheet. */
  coverCount: number | null;
  coverAsOf: string | null;
  coverOffsetDays: number | null;
  coverAdjustedRatio: number | null;
  coverInBand: boolean | null;
}

interface CoverageRecord {
  label: string;
  ticker: string;
  cik: string;
  name: string;
  multiClass: boolean;
  sharesStatus: string;
  /** The ends of every all-class fact the client returned, whatever their date. */
  factEnds: string[];
  /** The same tag asked raw, against what the client returned. */
  rawSharesStatus: string;
  quarterEnds: string[];
  quarters: QuarterResult[];
  withCount: number;
  inBand: number;
  inBandAfterRule: number;
  /** A count but no diluted average to set it against: Task 13c lets such a count stand, labeled unchecked. */
  unchecked: number;
  /** A count whose ratio falls outside the band after the split rule. */
  outOfBandAfterRule: number;
  /** Of the quarters examined: the year-end ones with a count, and the other quarter ends with one. */
  fyWithCount: number;
  fyTotal: number;
  otherWithCount: number;
  otherTotal: number;
  ratioMin: number | null;
  ratioMedian: number | null;
  ratioMax: number | null;
  coverStatus: string;
  coverWithCount: number;
  coverInBand: number;
  coverMedianOffsetDays: number | null;
  /** The shortest and longest per-quarter distance from the quarter end to the cover-page date. */
  coverMinOffsetDays: number | null;
  coverMaxOffsetDays: number | null;
}

const coverageRecords: CoverageRecord[] = [];

function inBand(r: number): boolean {
  return r >= BAND_LO && r <= BAND_HI;
}

function splitFactor(ticker: string, filed: string): number {
  let factor = 1;
  for (const s of KNOWN_SPLITS[ticker] ?? []) {
    if (s.date > filed) factor *= s.factor;
  }
  return factor;
}

function quarterResult(
  f: Filer,
  end: string,
  isFyEnd: boolean,
  shares: SharesOutstandingFacts | null,
  dilutedRows: RawRow[],
  coverRow: RawRow | null,
): QuarterResult {
  const hit = shares ? nearest(shares.facts, end) : null;
  const quarterly = pickDuration(dilutedRows, end, 80, 120);
  const annual = quarterly
    ? null
    : isFyEnd
      ? pickDuration(dilutedRows, end, 340, 380)
      : null;
  const denomRow = quarterly ?? annual;
  const count = hit?.item.value ?? null;
  const ratio = count !== null && denomRow ? count / denomRow.val : null;
  const factor = hit ? splitFactor(f.ticker, hit.item.filed) : 1;
  const adjustedCount = count === null ? null : count * factor;
  // The diluted average carries its own filed date: the last filing to carry an
  // old period can predate a split, so it gets the same rule as the count.
  const denomFactor = denomRow ? splitFactor(f.ticker, denomRow.filed) : 1;
  const denomAdjusted = denomRow ? denomRow.val * denomFactor : null;
  const adjustedRatio =
    adjustedCount !== null && denomAdjusted !== null
      ? adjustedCount / denomAdjusted
      : null;
  const coverRatio =
    coverRow && denomAdjusted !== null
      ? (coverRow.val * splitFactor(f.ticker, coverRow.filed)) / denomAdjusted
      : null;
  return {
    denominatorSplitFactor: denomFactor,
    coverCount: coverRow?.val ?? null,
    coverAsOf: coverRow?.end ?? null,
    coverOffsetDays: coverRow ? dayCount(end, coverRow.end) : null,
    coverAdjustedRatio: coverRatio,
    coverInBand: coverRatio === null ? null : inBand(coverRatio),
    end,
    isFyEnd,
    count,
    countEnd: hit?.item.end ?? null,
    countFiled: hit?.item.filed ?? null,
    countForm: hit?.item.form ?? null,
    denominator: denomRow?.val ?? null,
    denominatorKind: quarterly ? '3-month' : annual ? 'fiscal year' : null,
    denominatorEnd: denomRow?.end ?? null,
    ratio,
    inBand: ratio === null ? null : inBand(ratio),
    splitFactor: factor,
    adjustedCount,
    adjustedRatio,
    adjustedInBand: adjustedRatio === null ? null : inBand(adjustedRatio),
  };
}

function bandText(value: boolean | null): string {
  if (value === null) return '';
  return value ? 'in band' : 'OUT of band';
}

function coverText(q: QuarterResult): string {
  if (q.coverCount === null) return 'cover-page count: none for its filing';
  return `cover-page count ${fmtM(q.coverCount)} as of ${q.coverAsOf} (${q.coverOffsetDays} d after), ratio ${ratioText(q.coverAdjustedRatio)} ${bandText(q.coverInBand)}`;
}

function quarterLine(q: QuarterResult): string {
  const mark = q.isFyEnd ? ' FY' : '   ';
  const extra = `  [extra: ${coverText(q)}]`;
  if (q.count === null) {
    return `   ${q.end}${mark}  no EDGAR count within ${MATCH_DAYS} days${extra}`;
  }
  const kind = q.denominatorKind === 'fiscal year' ? 'FY' : '3mo';
  const denom =
    q.denominator === null
      ? 'no diluted average'
      : `${kind} avg ${fmtM(q.denominator)}`;
  const split =
    q.splitFactor === 1 && q.denominatorSplitFactor === 1
      ? ''
      : `; split rule x${q.splitFactor} on the count, x${q.denominatorSplitFactor} on the average -> ratio ${ratioText(q.adjustedRatio)} ${bandText(q.adjustedInBand)}`;
  const offset = q.countEnd === q.end ? '' : ` (fact end ${q.countEnd})`;
  return `   ${q.end}${mark}  count ${fmtM(q.count)}${offset} ${q.countForm} filed ${q.countFiled}; ${denom}; ratio ${ratioText(q.ratio)} ${bandText(q.inBand)}${split}${extra}`;
}

/** The accession of the filing that first reported each balance-sheet end. */
function firstAccnByEnd(rows: RawRow[]): Map<string, string> {
  const best = new Map<string, { filed: string; accn: string }>();
  for (const r of rows) {
    if (r.start !== '' || !FACT_FORMS.has(r.form)) continue;
    const current = best.get(r.end);
    if (!current || r.filed < current.filed) {
      best.set(r.end, { filed: r.filed, accn: r.accn });
    }
  }
  return new Map([...best].map(([end, v]) => [end, v.accn]));
}

async function coverageFiler(
  f: Filer,
  survey: SurveyRecord | null,
): Promise<CoverageRecord> {
  if (!survey) {
    log(`\n=== ${f.label} (${f.ticker}, CIK ${f.cik}): share counts only ===`);
  }
  let forms: Map<string, Set<string>>;
  let accnByEnd: Map<string, string>;
  let name: string;
  if (survey) {
    forms = new Map(
      Object.entries(survey.assetFormsByEnd).map(([end, list]) => [
        end,
        new Set(list),
      ]),
    );
    accnByEnd = new Map(Object.entries(survey.assetAccnByEnd));
    name = survey.name;
  } else {
    const concept = await rawConcept(f.cik, 'Assets');
    const assetRows = rowsOf(concept, 'USD');
    forms = formsByEnd(assetRows);
    accnByEnd = firstAccnByEnd(assetRows);
    name = concept.entityName;
    const error = concept.error ? ` (${concept.error})` : '';
    log(
      `   Assets request: HTTP ${concept.status || 'no answer'}${error}; ${projectInstants(assetRows).length} balance-sheet ends`,
    );
  }
  const shares = await viaClient('share counts', () =>
    edgar.getSharesOutstandingFacts(f.cik),
  );
  // Parity check on the headline finding: the same tag asked raw, so a count the
  // client's projection dropped would show here.
  const rawShares = await rawConcept(f.cik, edgar.SHARES_TAG);
  const diluted = await rawConcept(f.cik, DILUTED_TAG);
  // Extra, not in the brief: the dei cover-page count of each quarter's own
  // filing, the likely fallback if the balance-sheet counts are missing.
  const cover = await rawConcept(
    f.cik,
    'EntityCommonStockSharesOutstanding',
    'dei',
  );
  await settle();
  const dilutedRows = rowsOf(diluted, 'shares');
  const rawShareRows = rowsOf(rawShares, 'shares');
  const rawInstants = projectInstants(rawShareRows);
  const rawSharesStatus = `raw request HTTP ${rawShares.status || 'no answer'}, ${rawShareRows.length} rows, ${rawInstants.length} periodic instant facts (client returned ${shares?.facts.length ?? 'nothing'}), newest ${rawInstants.at(-1)?.end ?? 'none'}`;
  const coverByAccn = new Map<string, RawRow>();
  for (const row of rowsOf(cover, 'shares')) coverByAccn.set(row.accn, row);
  const ends = lastQuarterEnds([...forms.keys()], QUARTERS);
  const isFy = (end: string): boolean =>
    [...(forms.get(end) ?? [])].some((form) => form.startsWith('10-K'));
  const quarters = ends.map((end) =>
    quarterResult(
      f,
      end,
      isFy(end),
      shares,
      dilutedRows,
      coverByAccn.get(accnByEnd.get(end) ?? '') ?? null,
    ),
  );
  const withCount = quarters.filter((q) => q.count !== null);
  const ratios = withCount
    .map((q) => q.adjustedRatio)
    .filter((r): r is number => r !== null);
  const fyQuarters = quarters.filter((q) => q.isFyEnd);
  const otherQuarters = quarters.filter((q) => !q.isFyEnd);
  const withCover = quarters.filter((q) => q.coverCount !== null);
  const offsets = withCover
    .map((q) => q.coverOffsetDays)
    .filter((d): d is number => d !== null);
  const record: CoverageRecord = {
    label: f.label,
    ticker: f.ticker,
    cik: f.cik,
    name,
    multiClass: f.multiClass,
    sharesStatus: shares
      ? `${shares.facts.length} all-class facts`
      : 'getSharesOutstandingFacts failed',
    factEnds: shares?.facts.map((x) => x.end) ?? [],
    rawSharesStatus,
    quarterEnds: ends,
    quarters,
    withCount: withCount.length,
    inBand: quarters.filter((q) => q.inBand === true).length,
    inBandAfterRule: quarters.filter((q) => q.adjustedInBand === true).length,
    unchecked: quarters.filter(
      (q) => q.count !== null && q.adjustedRatio === null,
    ).length,
    outOfBandAfterRule: quarters.filter((q) => q.adjustedInBand === false)
      .length,
    fyWithCount: fyQuarters.filter((q) => q.count !== null).length,
    fyTotal: fyQuarters.length,
    otherWithCount: otherQuarters.filter((q) => q.count !== null).length,
    otherTotal: otherQuarters.length,
    ratioMin: ratios.length ? Math.min(...ratios) : null,
    ratioMedian: ratios.length ? median(ratios) : null,
    ratioMax: ratios.length ? Math.max(...ratios) : null,
    coverStatus: `HTTP ${cover.status || 'no answer'}, ${coverByAccn.size} cover facts`,
    coverWithCount: withCover.length,
    coverInBand: quarters.filter((q) => q.coverInBand === true).length,
    coverMedianOffsetDays: offsets.length ? median(offsets) : null,
    coverMinOffsetDays: offsets.length ? Math.min(...offsets) : null,
    coverMaxOffsetDays: offsets.length ? Math.max(...offsets) : null,
  };
  const factSpan = record.factEnds.length
    ? `${record.factEnds[0]} to ${record.factEnds.at(-1)}`
    : 'none';
  log(
    `-- share counts (${f.label}): CommonStockSharesOutstanding, ${record.sharesStatus} (ends ${factSpan}; ${record.rawSharesStatus}); diluted-average request HTTP ${diluted.status || 'no answer'} (${dilutedRows.length} rows); the ${ends.length} newest balance-sheet ends`,
  );
  for (const q of quarters) log(quarterLine(q));
  const ruleNote = KNOWN_SPLITS[f.ticker]
    ? ''
    : ' (no known split: same as filed)';
  const classNote = f.multiClass ? '; multi-class filer (my knowledge)' : '';
  log(
    `   ${f.label}: ${record.withCount} of ${ends.length} quarters have an EDGAR count (${record.fyWithCount} of ${record.fyTotal} year-ends, ${record.otherWithCount} of ${record.otherTotal} other quarter ends); ${record.inBand} in ${BAND_LO}-${BAND_HI}x as filed, ${record.inBandAfterRule} after the split rule${ruleNote}, ${record.outOfBandAfterRule} out of band after it, ${record.unchecked} unchecked (a count with no diluted average); adjusted ratio min/median/max ${ratioText(record.ratioMin)}/${ratioText(record.ratioMedian)}/${ratioText(record.ratioMax)}${classNote}`,
  );
  log(
    `   extra (not in the brief): the dei cover-page count (${record.coverStatus}) of each quarter's own filing: ${record.coverWithCount} of ${ends.length} quarters, ${record.coverInBand} in band, days after the quarter end: median ${record.coverMedianOffsetDays ?? 'n/a'}, shortest ${record.coverMinOffsetDays ?? 'n/a'}, longest ${record.coverMaxOffsetDays ?? 'n/a'}`,
  );
  coverageRecords.push(record);
  return record;
}

// ── NVDA around its 2024-06-10 split ─────────────────────────────────────────

async function runNvdaSplit(): Promise<void> {
  log(
    '\n=== NVDA around its 2024-06-10 split: Task 13c\'s "split after filed" rule ===',
  );
  const nvda = BASE_FILERS.find((f) => f.label === 'NVDA');
  if (!nvda) throw new Error('NVDA is not in the filer list');
  currentCaller = 'raw';
  const concept = await rawConcept(nvda.cik, edgar.SHARES_TAG);
  const diluted = await rawConcept(nvda.cik, DILUTED_TAG);
  await settle();
  const rows = rowsOf(concept, 'shares');
  const dilutedRows = rowsOf(diluted, 'shares');
  log(
    `   raw CommonStockSharesOutstanding request: HTTP ${concept.status || 'no answer'}, ${rows.length} rows (every filing that carries each end; the client keeps the one filed last, marked WINNER)`,
  );
  const winners = new Map(
    projectInstants(rows).map((fact) => [fact.end, fact.accn + fact.filed]),
  );
  const inRange = rows
    .filter(
      (r) => r.start === '' && r.end >= '2023-01-01' && r.end <= '2025-06-30',
    )
    .sort(
      (a, b) => a.end.localeCompare(b.end) || a.filed.localeCompare(b.filed),
    );
  for (const r of inRange) {
    const win = winners.get(r.end) === r.accn + r.filed ? ' WINNER' : '';
    log(
      `      end ${r.end}  ${fmtM(r.val)}  ${r.form}  filed ${r.filed}  fy ${r.fy} ${r.fp}  accn ${r.accn}${FACT_FORMS.has(r.form) ? '' : '  (form not kept by the client)'}${win}`,
    );
  }
  const split = KNOWN_SPLITS.NVDA?.[0];
  if (!split) throw new Error('NVDA has no split in KNOWN_SPLITS');
  const factorFor = (filed: string): number =>
    split.date > filed ? split.factor : 1;
  log(
    `   the rule (value x ${split.factor} when the fact was filed before ${split.date}) on the fact the client keeps for each year-end, against NVDA's own fiscal-year diluted average (the one filed last, so already restated):`,
  );
  const keptFacts = projectInstants(rows).filter(
    (fact) => fact.end >= '2022-01-01' && fact.end <= '2026-12-31',
  );
  for (const fact of keptFacts) {
    const factor = factorFor(fact.filed);
    const avg = pickDuration(dilutedRows, fact.end, 340, 380);
    const basis =
      factor === 1
        ? 'filed after the split, not multiplied'
        : 'filed before the split, multiplied';
    const adjusted = fact.value * factor;
    const avgFactor = avg ? factorFor(avg.filed) : 1;
    const avgText = avg
      ? `${fmtM(avg.val)} filed ${avg.filed} (x${avgFactor} by the same rule)`
      : 'n/a';
    const without = avg ? ratioText(fact.value / avg.val) : 'n/a';
    const withRule = avg ? ratioText(adjusted / (avg.val * avgFactor)) : 'n/a';
    log(
      `      ${fact.end} count ${fmtM(fact.value)} filed ${fact.filed}: ${basis} -> ${fmtM(adjusted)}; FY average ${avgText}; ratio without the rule ${without}, with it ${withRule}`,
    );
  }
  log(
    '   every row for each year-end with the rule applied (rows of one end should agree once the rule is applied):',
  );
  for (const fact of keptFacts) {
    const same = rows
      .filter((r) => r.start === '' && r.end === fact.end)
      .sort((a, b) => a.filed.localeCompare(b.filed))
      .map(
        (r) =>
          `${fmtM(r.val)} filed ${r.filed} x${factorFor(r.filed)} = ${fmtM(r.val * factorFor(r.filed))}`,
      );
    log(`      ${fact.end}: ${same.join(' | ')}`);
  }
  const dilutedRowsAround = dilutedRows
    .filter(
      (r) =>
        r.start !== '' &&
        r.end >= '2024-01-01' &&
        r.end <= '2024-10-31' &&
        dayCount(r.start, r.end) <= 120,
    )
    .sort(
      (a, b) => a.end.localeCompare(b.end) || a.filed.localeCompare(b.filed),
    );
  log(
    "   NVDA's own 3-month diluted average, every filing that carries each quarter (the later one is restated for the split):",
  );
  for (const r of dilutedRowsAround) {
    log(
      `      ${r.start} to ${r.end}  ${fmtM(r.val)}  ${r.form}  filed ${r.filed}`,
    );
  }
}

// ── The combined debt-and-finance-lease filers, found by `frames` ────────────

interface CandidateAttempt {
  cik: string;
  ticker: string;
  entityName: string;
  frameVal: number;
  frameEnd: string;
  accepted: boolean;
  reason: string;
}

async function findCombinedFilers(
  exclude: Set<string>,
  wanted: number,
): Promise<Filer[]> {
  log(
    '\n=== Filers with a combined debt-and-finance-lease line (LongTermDebtAndCapitalLeaseObligations in their latest 10-K) ===',
  );
  const attempts: CandidateAttempt[] = [];
  const found: Filer[] = [];
  let frame: RawGot | null = null;
  let framePeriod = '';
  for (const period of ['CY2025Q4I', 'CY2024Q4I']) {
    framePeriod = period;
    currentCaller = 'raw';
    frame = await rawGet(
      `/api/xbrl/frames/us-gaap/${COMBINED_TAG}/USD/${period}.json`,
      FRAMES_TIMEOUT_MS,
    );
    if (frame.status === 200) break;
    const error = frame.error ? ` (${frame.error})` : '';
    log(`   frames ${period}: HTTP ${frame.status || 'no answer'}${error}`);
  }
  await settle();
  const data = asArray(frame?.body?.data).filter(isRecord);
  const frameReq = reqs.find(
    (r) => r.kind === 'frames' && r.path.includes(framePeriod),
  );
  const timing = frameReq
    ? `; ${Math.round(frameReq.ms)} ms, ${fmtKb(frameReq.bytes)}`
    : '';
  const topKeys = Object.keys(frame?.body ?? {}).join(',') || 'none';
  const rowKeys = Object.keys(data[0] ?? {}).join(',') || 'none';
  log(
    `   frames ${framePeriod}: HTTP ${frame?.status ?? 'none'}; top-level keys ${topKeys}; ${data.length} filers${timing}; row keys ${rowKeys}`,
  );
  const candidates = data
    .map((d) => ({
      cik: String(asNumber(d.cik)).padStart(10, '0'),
      entityName: asString(d.entityName),
      val: asNumber(d.val),
      end: asString(d.end),
    }))
    .filter(
      (c) =>
        tickerByCik.has(c.cik) && !exclude.has(c.cik) && Number.isFinite(c.val),
    )
    .sort((a, b) => b.val - a.val);
  log(
    `   ${candidates.length} of them have a ticker in Phase 0's company_tickers.json and are not already surveyed; checking the largest first`,
  );
  for (const c of candidates) {
    if (found.length >= wanted || attempts.length >= 15) break;
    const ticker = tickerByCik.get(c.cik) ?? '';
    const attempt: CandidateAttempt = {
      cik: c.cik,
      ticker,
      entityName: c.entityName,
      frameVal: c.val,
      frameEnd: c.end,
      accepted: false,
      reason: '',
    };
    attempts.push(attempt);
    const concept = await rawConcept(c.cik, COMBINED_TAG);
    // Raw rows, not the client's projection: the projection keeps the row filed
    // last, so a year-end fact re-presented in a later 10-Q would show as a 10-Q.
    const tenK = rowsOf(concept, 'USD')
      .filter((row) => row.start === '' && row.form.startsWith('10-K'))
      .sort(
        (a, b) => a.end.localeCompare(b.end) || a.filed.localeCompare(b.filed),
      )
      .at(-1);
    // The newest 10-K fact: it must sit at the filer's latest 10-K's period end.
    const sub = tenK
      ? await viaClient(`submissions ${ticker}`, () =>
          edgar.getSubmissionsProjection(c.cik),
        )
      : null;
    const latest10K = sub?.latestByForm['10-K'];
    if (!tenK || !latest10K) {
      attempt.reason = tenK
        ? 'no 10-K in submissions'
        : 'no 10-K fact for the tag';
    } else if (tenK.end === latest10K.reportDate) {
      attempt.accepted = true;
      attempt.reason = `10-K fact at ${tenK.end} (the latest 10-K's period end), ${fmtM(tenK.val)}`;
      found.push(
        filer(
          `COMB-${ticker}`,
          ticker,
          Number(c.cik),
          true,
          MULTI_CLASS_TICKERS.has(ticker),
        ),
      );
    } else {
      attempt.reason = `newest 10-K fact ends ${tenK.end}, the latest 10-K's period end is ${latest10K.reportDate}`;
    }
    log(
      `   candidate ${ticker} (${c.entityName}, CIK ${c.cik}, frame value ${fmtM(c.val)}): ${attempt.accepted ? 'ACCEPTED' : 'skipped'}: ${attempt.reason}`,
    );
  }
  await settle();
  writeOut(
    'combined-line-candidates.json',
    JSON.stringify(
      { framePeriod, frameFilers: data.length, attempts },
      null,
      1,
    ),
  );
  log(
    `   found ${found.length} of ${wanted}: ${found.map((x) => x.ticker).join(', ') || 'none'}`,
  );
  return found;
}

// ── XOM, the SEC half ─────────────────────────────────────────────────────────

function describeXom(): void {
  log('\n=== XOM, the SEC half: submissions on both CIKs ===');
  const out: Record<string, unknown> = {};
  for (const label of ['XOM-NEW', 'XOM-OLD']) {
    const sub = projections.get(label);
    if (!sub) {
      log(`   ${label}: no submissions projection (see the log above)`);
      continue;
    }
    const byForm = new Map<string, number>();
    for (const row of sub.filings) bump(byForm, row.form);
    const successor = sub.filings.filter((r) => r.form.startsWith('8-K12'));
    const oldest = [...sub.filings]
      .sort((a, b) => a.filingDate.localeCompare(b.filingDate))
      .slice(0, 8);
    const latest = (['10-K', '10-Q'] as const).map((form) => {
      const row = sub.latestByForm[form];
      const when = row ? `${row.reportDate} filed ${row.filingDate}` : 'none';
      return `${form} ${when}`;
    });
    log(
      `   ${label} (CIK ${sub.cik}): "${sub.name}", state ${sub.stateOfIncorporation ?? 'none'}, SIC ${sub.sic ?? 'none'}, tickers ${sub.tickers.join(',') || 'none'}, exchanges ${sub.exchanges.join(',') || 'none'}; first filing ${sub.firstFilingDate ?? 'none'}; window ${sub.windowMonths} months; ${sub.filings.length} rows kept (${pairs(byForm)}); latest ${latest.join('; ')}`,
    );
    const successorText = successor
      .map((r) => `${r.form} filed ${r.filingDate} ${r.accession}`)
      .join('; ');
    log(
      `      8-K12 successor-issuer rows: ${successor.length === 0 ? 'NONE' : successorText}`,
    );
    const oldestText = oldest
      .map((r) => {
        const items = r.items.length > 0 ? ` items ${r.items.join('/')}` : '';
        return `${r.form} ${r.filingDate}${items}`;
      })
      .join('; ');
    log(`      oldest kept rows: ${oldestText}`);
    out[label] = {
      cik: sub.cik,
      name: sub.name,
      sic: sub.sic,
      stateOfIncorporation: sub.stateOfIncorporation,
      tickers: sub.tickers,
      exchanges: sub.exchanges,
      firstFilingDate: sub.firstFilingDate,
      windowMonths: sub.windowMonths,
      latestByForm: sub.latestByForm,
      formsKept: Object.fromEntries(byForm),
      successorRows: successor,
      oldestRows: oldest,
    };
  }
  writeOut('xom.json', JSON.stringify(out, null, 1));
}

// ── Summary, stops and files ──────────────────────────────────────────────────

function requestSummary(): void {
  log('\n=== Requests ===');
  const byStatus = new Map<string, number>();
  for (const r of reqs) bump(byStatus, String(r.status));
  log(
    `   data.sec.gov requests this run: ${reqs.length} (client ${reqs.filter((r) => r.caller === 'client').length}, raw ${reqs.filter((r) => r.caller === 'raw').length}); by status ${pairs(byStatus)}`,
  );
  for (const kind of [
    'submissions',
    'submissions-page',
    'concept',
    'frames',
  ] as const) {
    const of = reqs.filter((r) => r.kind === kind && r.bytes > 0);
    if (of.length === 0) continue;
    const ms = of.map((r) => r.ms);
    log(
      `   ${kind}: ${of.length} answered 200; ms median ${Math.round(median(ms))}, p95 ${Math.round(percentile(ms, 0.95))}, max ${Math.round(Math.max(...ms))}; bytes median ${fmtKb(median(of.map((r) => r.bytes)))}, max ${fmtKb(Math.max(...of.map((r) => r.bytes)))}, total ${(of.reduce((s, r) => s + r.bytes, 0) / 1048576).toFixed(1)} MB`,
    );
  }
  // The three ASC 842 lease tags, split by answer: a 404 has no body, so it
  // would pull the size median down.
  const leaseReqs = reqs.filter(
    (r) =>
      r.kind === 'concept' &&
      (edgar.LEASE_TAGS_ASC842 as readonly string[]).includes(r.tag),
  );
  const lease200 = leaseReqs.filter((r) => r.status === 200);
  const lease404 = leaseReqs.filter((r) => r.status === 404);
  const leaseMs = (list: ReqRecord[]): string =>
    list.length === 0 ? 'n/a' : `${Math.round(median(list.map((r) => r.ms)))}`;
  log(
    `   the ASC 842 lease tags: ${leaseReqs.length} requests; ${lease200.length} answered 200 (ms median ${leaseMs(lease200)}, max ${lease200.length === 0 ? 'n/a' : Math.round(Math.max(...lease200.map((r) => r.ms)))}; bytes median ${lease200.length === 0 ? 'n/a' : fmtKb(median(lease200.map((r) => r.bytes)))}); ${lease404.length} answered 404 (ms median ${leaseMs(lease404)})`,
  );
  const slowest = [...reqs].sort((a, b) => b.ms - a.ms).slice(0, 5);
  const slowestText = slowest
    .map((r) => {
      const tail = r.path.split('/').slice(-2).join('/');
      return `${tail} ${Math.round(r.ms)}ms`;
    })
    .join('; ');
  log(`   slowest 5: ${slowestText}`);
  log(`   stopped calling SEC: ${stopReason ?? 'no'}`);
}

function scanSummary(): void {
  log('\n=== Every companyconcept body, scanned ===');
  log(
    `   ${scan.bodies} bodies, ${fmtNum(scan.rows)} fact rows (${scan.unparsable} bodies not JSON, ${scan.notObject} rows not objects); top-level keys ${pairs(scan.topKeys)}; row keys ${pairs(scan.rowKeys)}`,
  );
  const examplesOf = (bucket: { n: number; examples: string[] }): string =>
    bucket.examples.length > 0 ? `; first: ${bucket.examples.join(' | ')}` : '';
  log(
    `   a val that is null or not a number, in a tag that should hold a number: ${scan.badNumeric.n}${examplesOf(scan.badNumeric)}`,
  );
  log(
    `   the same in an ExtensibleList tag (a string is expected there): ${scan.badEnumeration.n}${examplesOf(scan.badEnumeration)}`,
  );
  const odd: string[] = [];
  for (const [tag, units] of scan.units) {
    const isShares =
      tag === edgar.SHARES_TAG ||
      tag === DILUTED_TAG ||
      tag === 'EntityCommonStockSharesOutstanding';
    const expected = isShares ? 'shares' : 'USD';
    const keys = [...units.keys()];
    if (keys.length !== 1 || keys[0] !== expected) {
      odd.push(`${tag}: ${pairs(units)}`);
    }
  }
  log(
    `   tags whose units are not exactly one of USD (shares for the two share tags): ${odd.join('; ') || 'none'}`,
  );
  log(`   raw sample body saved verbatim: ${scan.sample ?? 'none'}`);
}

function leaseSummary(): void {
  log('\n=== Lease survey, one line a filer ===');
  for (const r of surveyRecords) {
    const fyDate = r.dates.latestFY;
    const hasAt = (date: string | null, tags: readonly string[]): string =>
      date === null
        ? 'n/a'
        : tags
            .filter((t) => nearest(r.leaseTags[t] ?? [], date) !== null)
            .join('+') || 'none';
    const behind =
      r.lag.behindNewestPeriodicDays === null
        ? 'n/a'
        : `${r.lag.behindNewestPeriodicDays} d behind`;
    const newest = presence(r.lag.latestPeriodicInFacts, 'in', 'NOT in');
    log(
      `   ${r.label.padEnd(10)} FY ${fyDate ?? 'n/a'}: ${hasAt(fyDate, LEASE_TAGS)}; pre-2019 FY ${r.dates.lastFYBefore2019 ?? 'n/a'}: ${hasAt(r.dates.lastFYBefore2019, LEASE_TAGS)}; ${r.pattern}; gap 3FY ${r.gapWindow3FY?.days ?? 'n/a'} d, since 2019 ${r.gapSince2019?.days ?? 'n/a'} d, all ${r.gapAllHistory?.days ?? 'n/a'} d; carry ${r.carry?.days ?? 'n/a'} d; EDGAR ${behind}, newest filing ${newest}`,
    );
  }
}

function coverageSummary(): void {
  log('\n=== Share-count coverage, one line a filer ===');
  for (const c of coverageRecords) {
    log(
      `   ${c.label.padEnd(10)} ${String(c.withCount).padStart(2)} of ${c.quarterEnds.length} quarters have a count; in band as filed ${c.inBand}, after the split rule ${c.inBandAfterRule}, out of band ${c.outOfBandAfterRule}, unchecked ${c.unchecked}; ratio min/median/max ${ratioText(c.ratioMin)}/${ratioText(c.ratioMedian)}/${ratioText(c.ratioMax)}${c.multiClass ? '; multi-class' : ''}; cover-page count (extra) ${c.coverWithCount}, in band ${c.coverInBand}, days after the quarter end min/median/max ${c.coverMinOffsetDays ?? 'n/a'}/${c.coverMedianOffsetDays ?? 'n/a'}/${c.coverMaxOffsetDays ?? 'n/a'}`,
    );
  }
}

function stopsAndFlags(): void {
  log('\n=== STOPS AND FLAGS ===');
  const stops: string[] = [];
  if (stopReason) stops.push(`SEC refused: ${stopReason}`);
  const wmt = reqs.filter(
    (r) =>
      r.kind === 'concept' && r.cik === '0000104169' && r.caller === 'client',
  );
  const pre842 = edgar.LEASE_TAGS_PRE842.map((tag) => {
    const r = wmt.find((x) => x.tag === tag);
    return { tag, status: r?.status ?? 0 };
  });
  const pre842Text = pre842
    .map((p) => `${p.tag} HTTP ${p.status || 'no request'}`)
    .join('; ');
  log(`   WMT pre-842 tags: ${pre842Text}`);
  if (pre842.every((p) => p.status === 404)) {
    stops.push(
      'WMT returned 404 on every pre-842 tag: the tag names in LEASE_TAGS_PRE842 are wrong',
    );
  }
  for (const c of coverageRecords) {
    if (c.multiClass || c.quarters.length === 0) continue;
    // Task 13c: a count with no diluted average to check it against stands
    // ("unchecked"), so it is usable; only a missing count or an out-of-band
    // ratio fails a quarter.
    const usable = c.inBandAfterRule + c.unchecked;
    if (usable * 2 < c.quarters.length) {
      stops.push(
        `${c.label} (single-class as far as I know): ${usable} of ${c.quarters.length} quarters usable (${c.withCount} have a count; ${c.inBandAfterRule} in the band after the split rule, ${c.outOfBandAfterRule} outside it, ${c.unchecked} unchecked)`,
      );
    }
  }
  for (const r of surveyRecords) {
    if (r.gapWindow3FY && r.gapWindow3FY.days > CARRY_DAYS) {
      stops.push(
        `${r.label}: lease-fact gap ${r.gapWindow3FY.days} days in the last three fiscal years (${r.gapWindow3FY.from} to ${r.gapWindow3FY.to}), over ${CARRY_DAYS}`,
      );
    }
    // The carry each in-window balance sheet needs (to its newest earlier
    // lease fact), which also counts a gap that straddles the window's start.
    const carried = r.carryOver.filter((n) => n.leaseEnd !== null);
    const never = r.carryOver.filter((n) => n.leaseEnd === null);
    if (carried.length > 0) {
      const days = carried.map((n) => n.daysBack ?? 0);
      const outcomes = tally(carried.map((n) => n.rule));
      const first = carried[0];
      stops.push(
        `${r.label}: ${carried.length} of ${r.window3FY.assetEnds} balance sheets in the last three fiscal years need a carry over ${CARRY_DAYS} days (${Math.min(...days)} to ${Math.max(...days)} days; the first, ${first?.assetEnd ?? 'n/a'}, from ${first?.leaseEnd ?? 'n/a'}); Task 13b's rule as written gives: ${outcomes}`,
      );
    }
    if (never.length > 0) {
      const outcomes = tally(never.map((n) => n.rule));
      stops.push(
        `${r.label}: ${never.length} of ${r.window3FY.assetEnds} balance sheets in the last three fiscal years have no lease fact at or before them (the filer has never tagged one); Task 13b's rule as written gives: ${outcomes}`,
      );
    }
  }
  log(`   STOPS (${stops.length}):`);
  for (const s of stops) log(`      STOP: ${s}`);
  if (stops.length === 0) log('      none');
  const flags: string[] = [];
  for (const r of surveyRecords) {
    for (const [label, g] of [
      ['since 2019', r.gapSince2019],
      ['all history', r.gapAllHistory],
    ] as const) {
      if (
        g &&
        g.days > CARRY_DAYS &&
        !(r.gapWindow3FY && r.gapWindow3FY.days > CARRY_DAYS)
      ) {
        flags.push(
          `${r.label}: lease-fact gap ${g.days} days ${label} (${g.from} to ${g.to}), which straddles or precedes the last three fiscal years`,
        );
      }
    }
    if (r.leaseError) flags.push(`${r.label}: ${r.leaseError}`);
  }
  for (const c of coverageRecords) {
    if (c.outOfBandAfterRule === 0) continue;
    const outs = c.quarters
      .filter((q) => q.adjustedInBand === false)
      .map((q) => `${q.end} ${ratioText(q.adjustedRatio)}`);
    flags.push(
      `${c.label}: ${c.outOfBandAfterRule} of ${c.quarters.length} quarters outside the band after the split rule (${outs.join(', ')})${c.multiClass ? '; multi-class, expected' : ''}`,
    );
  }
  if (scan.badNumeric.n > 0)
    flags.push(
      `${scan.badNumeric.n} fact rows have a null or non-numeric val (the client's Zod schema would reject such a body)`,
    );
  log(`   FLAGS (${flags.length}):`);
  for (const s of flags) log(`      ${s}`);
  if (flags.length === 0) log('      none');
}

function writeFiles(): void {
  writeOut(
    'lease-survey.json',
    JSON.stringify(
      { generatedAt: new Date().toISOString(), filers: surveyRecords },
      null,
      1,
    ),
  );
  writeOut(
    'share-coverage.json',
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        band: [BAND_LO, BAND_HI],
        knownSplits: KNOWN_SPLITS,
        filers: coverageRecords,
      },
      null,
      1,
    ),
  );
  writeOut(
    'requests.json',
    JSON.stringify(
      reqs.map((r) => ({
        path: r.path,
        caller: r.caller,
        status: r.status,
        ttfbMs: Math.round(r.ttfbMs),
        ms: Math.round(r.ms),
        bytes: r.bytes,
      })),
      null,
      0,
    ),
  );
}

// ── Main ──────────────────────────────────────────────────────────────────────

const startedAt = Date.now();
log(`Stocks view Phase 1a probe, SEC half: ${new Date().toISOString()}`);
log(`output dir: ${OUT_DIR}`);
log(
  `SEC_USER_AGENT: set (never printed); Redis variables deleted before the imports (ruling R9); limiter in its per-instance fallback (4 a second)`,
);
log(`filters: ${only ? only.join(',') : 'none (the whole run)'}`);

await section('TICKERS', () => {
  const n = loadTickers();
  log(`Phase 0's company_tickers.json read from disk: ${n} tickers`);
  for (const f of BASE_FILERS) {
    const onDisk = cikByTicker.get(f.ticker);
    if (f.label === 'XOM-OLD') {
      log(
        `   ${f.label}: CIK ${f.cik} (given: XOM's history, not in the file)`,
      );
    } else if (onDisk === f.cik) {
      log(`   ${f.label}: CIK ${f.cik} matches the file`);
    } else {
      log(
        `   ${f.label}: CIK ${f.cik} given; the file says ${onDisk ?? 'nothing'} (MISMATCH)`,
      );
    }
  }
});

const selected = (f: Filer): boolean =>
  only === undefined || only.includes(f.label);
const surveyList = BASE_FILERS.filter((f) => f.survey && selected(f));
const coverageOnly = BASE_FILERS.filter((f) => !f.survey && selected(f));

for (const f of surveyList) {
  await section(`SURVEY ${f.label}`, async () => {
    const record = await surveyFiler(f);
    await coverageFiler(f, record);
  });
}

if (only === undefined) {
  await section('COMBINED-LINE FILERS', async () => {
    const exclude = new Set(BASE_FILERS.map((f) => f.cik));
    const extra = await findCombinedFilers(exclude, 3);
    for (const f of extra) {
      await section(`SURVEY ${f.label}`, async () => {
        const record = await surveyFiler(f);
        await coverageFiler(f, record);
      });
    }
  });
}

for (const f of coverageOnly) {
  await section(`COVERAGE ${f.label}`, async () => {
    await coverageFiler(f, null);
  });
}

const nvdaFiler = BASE_FILERS.find((f) => f.label === 'NVDA');
if (nvdaFiler && selected(nvdaFiler)) {
  await section('NVDA SPLIT', runNvdaSplit);
}
if (only === undefined || only.some((l) => l.startsWith('XOM'))) {
  await section('XOM', describeXom);
}
await settle();
await section('LEASE SUMMARY', leaseSummary);
await section('COVERAGE SUMMARY', coverageSummary);
await section('SCAN', scanSummary);
await section('REQUESTS', requestSummary);
await section('STOPS', stopsAndFlags);
await section('FILES', writeFiles);

if (stopReason) exitCode = 2;
log(
  `\nrun took ${Math.round((Date.now() - startedAt) / 1000)} s, ${reqs.length} data.sec.gov requests`,
);
writeFileSync(join(OUT_DIR, 'run.log'), redact(`${printed.join('\n')}\n`));
console.log(`\nrun log: ${join(OUT_DIR, 'run.log')}`);
process.exit(exitCode);
