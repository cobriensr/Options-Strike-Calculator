/**
 * Phase 0 probe for the Stocks view: what SEC EDGAR returns for ten filers
 * before any product code is written, and the filing text the Claude readers
 * of Task 0.4 will read.
 *
 * Plain `fetch` to www.sec.gov, data.sec.gov and efts.sec.gov (the full-text
 * search that names the recent IPO) only. It imports nothing from api/ and
 * touches no database or store: its only writes are files under
 * docs/tmp/stocks-research/probe-out/edgar/ (gitignored).
 *
 * Requests. One at a time, 125 ms apart (8 a second, under SEC's 10), each with
 * `User-Agent` from SEC_USER_AGENT and `Accept-Encoding: gzip`. SEC_USER_AGENT
 * is the owner's name and email: it goes only into that header. It is never
 * printed, logged or written: every printed line (run.log included) and every
 * extracted or derived file passes through redact(), which replaces its value
 * (and any email in it) by value. raw/ and calls.log are verbatim: raw/ holds
 * the SEC response bodies, their meta and the request URLs, none of which carry
 * the header. With it unset the script exits before any request. A 403 or 429
 * stops all further requests for the run (a 403 means the User-Agent was
 * refused).
 *
 * Cache. Every response worth keeping (any 2xx, and a 4xx other than 403 and
 * 429) is saved under raw/ and a re-run reads that file instead of calling SEC.
 *   --refetch  call SEC for every request, ignoring the saved files
 *   --offline  never call SEC: analyse what is on disk
 *
 * Saved for Task 0.4 (paths are relative to probe-out/edgar/):
 *   {cik}/{accession}/{item}.txt        10-K items 1, 1A, 3, 7, 7A, 8, 9A as text
 *   {cik}/{accession}/prior-1A.txt      the prior year's Item 1A (AAPL, JPM, O)
 *   {cik}/{accession}/ex99.txt          an earnings release, EX-99.1 of an 8-K
 *   {cik}/{accession}/cda.txt           a proxy's Compensation Discussion and Analysis
 *   {cik}/lists.json                    the 24-month 8-K items and filing lists
 *   manifest.json                       every CIK mapped to those files by kind
 * The printed output is saved as run.log.
 *
 * Run from the repo root:
 *   npx tsx scripts/_probe-stocks-edgar.ts
 * Exit code: 0 clean, 1 a section aborted, 2 it stopped calling SEC (403 or 429).
 */
import { config } from 'dotenv';
import { createHash } from 'node:crypto';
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

const OUT_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'docs',
  'tmp',
  'stocks-research',
  'probe-out',
  'edgar',
);
const RAW_DIR = join(OUT_DIR, 'raw');
const CALLS_LOG = join(OUT_DIR, 'calls.log');

const REFETCH = process.argv.includes('--refetch');
const OFFLINE = process.argv.includes('--offline');

const WWW = 'https://www.sec.gov';
const DATA = 'https://data.sec.gov';
const EFTS = 'https://efts.sec.gov';
const REQUEST_SPACING_MS = 125;
const REQUEST_TIMEOUT_MS = 120_000;
const DAY_MS = 86_400_000;

const userAgent = process.env.SEC_USER_AGENT ?? '';
if (userAgent === '' && !OFFLINE) {
  console.log(
    'SEC_USER_AGENT is not set in .env.local or .env. SEC requires a User-Agent with a name and a contact address. Set it and run again. No request was made.',
  );
  process.exit(1);
}
mkdirSync(RAW_DIR, { recursive: true });

// ── Output: every line is redacted, echoed and kept for run.log ───────────────

function secretValues(): string[] {
  if (userAgent === '') return [];
  const emails = userAgent.split(/\s+/).filter((part) => part.includes('@'));
  return [userAgent, ...emails].filter((value) => value.length >= 6);
}
const SECRETS = secretValues();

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
const stringsOf = (v: unknown): string[] =>
  asArray(v).map((x) => (typeof x === 'string' ? x : ''));

/** An error's message plus its cause's: fetch fails with "fetch failed" and keeps the reason (a redirect, a refused connection) in `cause`. */
function errorText(err: unknown): string {
  let text = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error ? err.cause : undefined;
  if (cause instanceof Error && cause.message !== '') {
    text += `: ${cause.message}`;
  }
  return text.length > 300 ? `${text.slice(0, 300)}...` : text;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fmtNum(n: number): string {
  return Number.isFinite(n) ? n.toLocaleString('en-US') : 'NaN';
}

/** Printable ASCII only: filing text can carry characters the console mangles. */
function ascii(text: string, max = 80): string {
  const clean = text.replace(/[^\x20-\x7e]/g, '?').replace(/\s+/g, ' ');
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function tally(values: string[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const v of values) bump(counts, v);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

const pad10 = (cik: number): string => String(cik).padStart(10, '0');
const noDashes = (accession: string): string => accession.replaceAll('-', '');
const folderUrl = (cik: number, accession: string): string =>
  `${WWW}/Archives/edgar/data/${cik}/${noDashes(accession)}`;

function dayCount(start: string, end: string): number {
  return Math.round((Date.parse(end) - Date.parse(start)) / DAY_MS);
}

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);
}

function monthsAgo(months: number): string {
  const d = new Date();
  d.setUTCMonth(d.getUTCMonth() - months);
  return d.toISOString().slice(0, 10);
}

function writeOut(relativePath: string, content: string): string {
  const file = join(OUT_DIR, relativePath);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, redact(content));
  return relativePath;
}

// ── The request layer: one file per response, cache-first ─────────────────────

interface Meta {
  url: string;
  status: number;
  fetchedAt: string;
  contentType: string;
  contentEncoding: string;
  bytes: number;
}

interface Got {
  url: string;
  /** HTTP status; 0 when no answer came (network error, or no call made). */
  status: number;
  text: string;
  /** Byte length of the decoded body. */
  bytes: number;
  source: 'network' | 'disk' | 'none';
  contentType: string;
  contentEncoding: string;
  note: string;
}

const stats = {
  network: 0,
  disk: 0,
  byStatus: new Map<string, number>(),
  byHost: new Map<string, number>(),
  notOk: [] as string[],
};
/** Why the run stopped calling SEC (a 403 or a 429), else null. */
let stopReason: string | null = null;
let lastRequestAt = 0;

function emptyGot(url: string, source: Got['source'], note = ''): Got {
  return {
    url,
    status: 0,
    text: '',
    bytes: 0,
    source,
    contentType: '',
    contentEncoding: '',
    note,
  };
}

function cacheStem(url: string): string {
  const u = new URL(url);
  const last = (u.pathname.split('/').filter(Boolean).at(-1) ?? 'root')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 60);
  const hash = createHash('sha256').update(url).digest('hex').slice(0, 12);
  const host = u.hostname.split('.')[0] ?? 'host';
  return join(RAW_DIR, `${host}__${last}__${hash}`);
}

function readCached(stem: string, url: string): Got | null {
  const metaFile = `${stem}.meta.json`;
  const bodyFile = `${stem}.body`;
  if (!existsSync(metaFile) || !existsSync(bodyFile)) return null;
  try {
    const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as Meta;
    const text = readFileSync(bodyFile, 'utf8');
    return {
      url,
      status: meta.status,
      text,
      bytes: meta.bytes,
      source: 'disk',
      contentType: meta.contentType,
      contentEncoding: meta.contentEncoding,
      note: '',
    };
  } catch {
    return null;
  }
}

function saveCached(stem: string, got: Got): void {
  const meta: Meta = {
    url: got.url,
    status: got.status,
    fetchedAt: new Date().toISOString(),
    contentType: got.contentType,
    contentEncoding: got.contentEncoding,
    bytes: got.bytes,
  };
  writeFileSync(`${stem}.body`, got.text);
  writeFileSync(`${stem}.meta.json`, JSON.stringify(meta, null, 2));
}

async function requestOnce(url: string): Promise<Got> {
  const got = emptyGot(url, 'network');
  try {
    // redirect: 'error' so the User-Agent can never follow a redirect off an
    // SEC host; a redirect becomes a failed request with its reason in the note.
    const res = await fetch(url, {
      headers: {
        'User-Agent': userAgent,
        'Accept-Encoding': 'gzip',
        Accept: '*/*',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    // Set only once the body has arrived: a failure while reading it must not
    // leave a status of 200 beside an empty body, which would be cached.
    got.contentType = res.headers.get('content-type') ?? '';
    got.contentEncoding = res.headers.get('content-encoding') ?? '';
    got.text = text;
    got.bytes = Buffer.byteLength(text);
    got.status = res.status;
  } catch (err) {
    got.note = errorText(err);
  }
  return got;
}

/** One request, 125 ms after the last; a network error or a 5xx is tried once more. */
async function callNetwork(url: string): Promise<Got> {
  let got = emptyGot(url, 'network');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const wait = REQUEST_SPACING_MS - (Date.now() - lastRequestAt);
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    stats.network += 1;
    bump(stats.byHost, new URL(url).hostname);
    got = await requestOnce(url);
    bump(stats.byStatus, got.status === 0 ? 'no answer' : String(got.status));
    appendFileSync(
      CALLS_LOG,
      `${new Date().toISOString()} ${got.status} ${url}\n`,
    );
    if (got.status !== 0 && got.status < 500) break;
  }
  return got;
}

async function sec(url: string): Promise<Got> {
  const stem = cacheStem(url);
  if (!REFETCH) {
    const cached = readCached(stem, url);
    if (cached) {
      stats.disk += 1;
      return cached;
    }
  }
  if (OFFLINE) return emptyGot(url, 'none', 'offline and not on disk');
  if (stopReason !== null) {
    return emptyGot(url, 'none', `stopped earlier: ${stopReason}`);
  }
  const got = await callNetwork(url);
  if (got.status === 403 || got.status === 429) {
    stopReason = `HTTP ${got.status} from ${new URL(url).hostname} (a 403 means the User-Agent was refused; a 429 means too many requests)`;
    log(`\nSTOPPED CALLING SEC: ${stopReason}`);
  } else if (got.status > 0 && got.status < 500) {
    saveCached(stem, got);
  }
  if (got.status !== 200) {
    stats.notOk.push(`${got.status || 'no answer'} ${url} ${got.note}`.trim());
  }
  return got;
}

/** The text of a 200 answer; a failure is logged and gives null. */
async function getText(url: string, what: string): Promise<Got | null> {
  const got = await sec(url);
  if (got.status === 200) return got;
  const why =
    got.source === 'none'
      ? got.note
      : `HTTP ${got.status || 'no answer'} ${got.note}`;
  log(`   ${what}: NOT FETCHED (${why.trim()}) ${url}`);
  return null;
}

async function getJson(
  url: string,
  what: string,
): Promise<{ got: Got; body: Row } | null> {
  const got = await getText(url, what);
  if (!got) return null;
  try {
    const parsed: unknown = JSON.parse(got.text);
    if (isRecord(parsed)) return { got, body: parsed };
    log(`   ${what}: not a JSON object (${got.contentType})`);
  } catch {
    log(
      `   ${what}: not JSON (${got.contentType}, ${fmtNum(got.bytes)} bytes)`,
    );
  }
  return null;
}

// ── Sections: a throw in one cannot skip the others ───────────────────────────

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

// ── Filings and submissions ───────────────────────────────────────────────────

interface Filing {
  accession: string;
  filingDate: string;
  reportDate: string;
  acceptanceDateTime: string;
  form: string;
  items: string[];
  primaryDocument: string;
  primaryDocDescription: string;
  size: number;
  isInlineXBRL: boolean;
}

interface FileRef {
  name: string;
  filingCount: number;
  filingFrom: string;
  filingTo: string;
}

interface Submission {
  cik: number;
  name: string;
  sic: string;
  sicDescription: string;
  state: string;
  category: string;
  fiscalYearEnd: string;
  entityType: string;
  tickers: string[];
  exchanges: string[];
  bytes: number;
  recent: Filing[];
  files: FileRef[];
}

/** Rows of a columnar block (`filings.recent`, or the top level of an older page). */
function filingsFromColumns(cols: Row): Filing[] {
  const accession = stringsOf(cols.accessionNumber);
  const filingDate = stringsOf(cols.filingDate);
  const reportDate = stringsOf(cols.reportDate);
  const accepted = stringsOf(cols.acceptanceDateTime);
  const form = stringsOf(cols.form);
  const items = stringsOf(cols.items);
  const primary = stringsOf(cols.primaryDocument);
  const description = stringsOf(cols.primaryDocDescription);
  const size = asArray(cols.size);
  const inline = asArray(cols.isInlineXBRL);
  return accession.map((acc, i) => ({
    accession: acc,
    filingDate: filingDate[i] ?? '',
    reportDate: reportDate[i] ?? '',
    acceptanceDateTime: accepted[i] ?? '',
    form: form[i] ?? '',
    items: (items[i] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    primaryDocument: primary[i] ?? '',
    primaryDocDescription: description[i] ?? '',
    size: asNumber(size[i]),
    isInlineXBRL: inline[i] === 1,
  }));
}

async function loadSubmission(cik: number): Promise<Submission | null> {
  const found = await getJson(
    `${DATA}/submissions/CIK${pad10(cik)}.json`,
    `submissions CIK ${cik}`,
  );
  if (!found) return null;
  const { got, body } = found;
  const filings = asRecord(body.filings);
  return {
    cik,
    name: asString(body.name),
    sic: asString(body.sic),
    sicDescription: asString(body.sicDescription),
    state: asString(body.stateOfIncorporation),
    category: asString(body.category).replace(/<br\s*\/?>/gi, ' / '),
    fiscalYearEnd: asString(body.fiscalYearEnd),
    entityType: asString(body.entityType),
    tickers: stringsOf(body.tickers),
    exchanges: stringsOf(body.exchanges),
    bytes: got.bytes,
    recent: filingsFromColumns(asRecord(filings.recent)),
    files: asArray(filings.files)
      .filter(isRecord)
      .map((f) => ({
        name: asString(f.name),
        filingCount: asNumber(f.filingCount),
        filingFrom: asString(f.filingFrom),
        filingTo: asString(f.filingTo),
      })),
  };
}

/** Every filing of one form, newest first. */
function newestFirst(rows: Filing[], form: string): Filing[] {
  return rows
    .filter((f) => f.form === form)
    .sort(
      (a, b) =>
        b.filingDate.localeCompare(a.filingDate) ||
        b.acceptanceDateTime.localeCompare(a.acceptanceDateTime),
    );
}

function oldestRecentDate(sub: Submission): string {
  return (
    sub.recent
      .map((f) => f.filingDate)
      .filter(Boolean)
      .sort()[0] ?? 'none'
  );
}

interface WindowRows {
  rows: Filing[];
  pages: { name: string; bytes: number; rows: number }[];
  recentReaches: boolean;
}

/**
 * Every filing since `cutoff`: the recent block, plus the older pages of
 * `filings.files` when the recent block does not reach back that far.
 */
async function filingsSince(
  sub: Submission,
  cutoff: string,
): Promise<WindowRows> {
  const recentReaches = oldestRecentDate(sub) <= cutoff;
  const rows = [...sub.recent];
  const pages: WindowRows['pages'] = [];
  if (!recentReaches) {
    const ordered = [...sub.files].sort((a, b) =>
      b.filingTo.localeCompare(a.filingTo),
    );
    for (const file of ordered) {
      if (file.filingTo < cutoff) break;
      const found = await getJson(
        `${DATA}/submissions/${file.name}`,
        file.name,
      );
      if (!found) break;
      const pageRows = filingsFromColumns(found.body);
      rows.push(...pageRows);
      pages.push({
        name: file.name,
        bytes: found.got.bytes,
        rows: pageRows.length,
      });
    }
  }
  return {
    rows: rows.filter((f) => f.filingDate >= cutoff),
    pages,
    recentReaches,
  };
}

function describeSubmission(ticker: string, sub: Submission): void {
  log(`-- submissions (${ticker})`);
  log(
    `   JSON size: ${fmtNum(sub.bytes)} bytes decoded; name "${sub.name}", entityType ${sub.entityType}`,
  );
  log(
    `   recent: ${sub.recent.length} rows; oldest filingDate ${oldestRecentDate(sub)}; newest ${
      sub.recent
        .map((f) => f.filingDate)
        .sort()
        .at(-1) ?? 'none'
    }`,
  );
  log(`   filings.files: ${sub.files.length} older pages`);
  for (const f of sub.files) {
    log(
      `      ${f.name} filingCount=${f.filingCount} filingFrom=${f.filingFrom} filingTo=${f.filingTo}`,
    );
  }
  log(
    `   stateOfIncorporation=${sub.state || 'none'} sic=${sub.sic} (${sub.sicDescription}) category="${sub.category}" fiscalYearEnd=${sub.fiscalYearEnd}`,
  );
  log(
    `   tickers=${sub.tickers.join(',') || 'none'} exchanges=${sub.exchanges.join(',') || 'none'}`,
  );
  const forms = tally(sub.recent.map((f) => f.form))
    .slice(0, 10)
    .map(([form, n]) => `${form}:${n}`);
  log(`   top forms in recent: ${forms.join(' ')}`);
}

// ── HTML to text, and 10-K item extraction ────────────────────────────────────

const ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  ndash: '–',
  mdash: '—',
  bull: '•',
  hellip: '…',
  reg: '®',
  trade: '™',
  copy: '©',
  sect: '§',
  deg: '°',
  middot: '·',
  times: '×',
};

function decodeEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
    (whole: string, body: string) => {
      if (body.startsWith('#')) {
        const hex = body[1] === 'x' || body[1] === 'X';
        const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : ' ';
      }
      return ENTITIES[body.toLowerCase()] ?? whole;
    },
  );
}

/**
 * HTML to plain text, one line per block element. The hidden `ix:header` block
 * (pure XBRL metadata) goes first; table cells join with a space.
 */
function htmlToText(html: string): string {
  const text = html
    .replace(/<ix:header[\s\S]*?<\/ix:header>/gi, ' ')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|tr|li|h[1-6]|table|section|ul|ol|title)\s*>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(td|th)\s*>/gi, ' ')
    .replace(/<[^<>]*>/g, '');
  return decodeEntities(text)
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line !== '')
    .join('\n');
}

const ITEM_ORDER = [
  '1',
  '1A',
  '1B',
  '1C',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '7A',
  '8',
  '9',
  '9A',
  '9B',
  '9C',
  '10',
  '11',
  '12',
  '13',
  '14',
  '15',
  '16',
];
const WANTED_ITEMS = ['1', '1A', '3', '7', '7A', '8', '9A'] as const;
/** Below this many characters a section is probably "incorporated by reference" or a miss. */
const SHORT_BELOW: Record<string, number> = {
  '1': 3000,
  '1A': 5000,
  '3': 150,
  '7': 3000,
  '7A': 300,
  '8': 3000,
  '9A': 800,
};

const PART_PREFIX_RE = /^part\s+[ivx]+[\s.,:–—-]*/i;
const ITEM_RE = /^item\s*(\d{1,2}[a-c]?)\b/i;
const TITLE_LEAD_RE = /^[\s.:–—-]+/;
/** A line such as "Item 7 of this report..." is a cross-reference, not a heading. */
const CROSS_REFERENCE_WORDS = new Set([
  'of',
  'in',
  'to',
  'and',
  'or',
  'for',
  'under',
  'above',
  'below',
  'herein',
  'hereof',
  'contain',
  'contains',
  'include',
  'includes',
  'is',
  'are',
  'has',
  'have',
  'as',
  'this',
  'that',
  'which',
  'see',
]);

interface Heading {
  line: number;
  item: string;
  title: string;
}

/** "PART II. Item 7. Management's..." gives item "7" and the title after it. */
function parseHeading(line: string): { item: string; title: string } | null {
  const body = line.replace(PART_PREFIX_RE, '');
  const m = ITEM_RE.exec(body);
  if (!m) return null;
  const item = (m[1] ?? '').toUpperCase();
  const title = body.slice(m[0].length).replace(TITLE_LEAD_RE, '');
  const firstWord = (title.split(' ')[0] ?? '').toLowerCase();
  if (!ITEM_ORDER.includes(item) || CROSS_REFERENCE_WORDS.has(firstWord)) {
    return null;
  }
  return { item, title };
}

/** When "Item 7." stands alone on its line, its title is the next line. */
function findHeadings(lines: string[]): Heading[] {
  const out: Heading[] = [];
  lines.forEach((line, index) => {
    if (line.length > 600) return;
    const parsed = parseHeading(line);
    if (!parsed) return;
    let { title } = parsed;
    const next = lines[index + 1] ?? '';
    if (title === '' && next.length <= 120 && parseHeading(next) === null) {
      title = next;
    }
    out.push({ line: index, item: parsed.item, title });
  });
  return out;
}

/** What the title of each wanted item starts with; a line such as "Item 1. Financial Statements" (a 10-Q-style heading inside a note) is not Item 1. */
const EXPECTED_TITLE: Record<string, RegExp> = {
  '1': /^(?:the |description of |our )?(?:business|company|general|overview)/i,
  '1A': /^risk/i,
  '3': /^legal/i,
  '7': /^management/i,
  '7A': /^quantitative/i,
  '8': /^(?:consolidated |audited )?financial statements/i,
  '9A': /^controls/i,
};

function titleFits(item: string, title: string): boolean {
  const expected = EXPECTED_TITLE[item];
  return title === '' || expected === undefined || expected.test(title);
}

interface Section {
  item: string;
  chars: number;
  candidates: number;
  /** Candidates whose title fits the item (the longest of these wins). */
  fitting: number;
  runnerUp: number;
  title: string;
  text: string;
}

interface Extraction {
  textChars: number;
  headings: number;
  sections: Map<string, Section>;
  /** Items 7 and 8 found by the annual-report layout fallback, when the headings gave a stub. */
  fallback: Map<string, Section>;
}

function lineOffsets(lines: string[]): number[] {
  const offsets = [0];
  let total = 0;
  for (const line of lines) {
    total += line.length + 1;
    offsets.push(total);
  }
  return offsets;
}

const AUDITOR_REPORT_RE =
  /^report of independent registered public accounting firm\b/i;
const SUPPLEMENTARY_RE = /^supplementary information\b/i;

/**
 * A bank's 10-K can hold Items 7 and 8 as one-line pointers to an annual-report
 * layout that has no Item headings (JPM): an all-caps INTRODUCTION line starts the
 * MD&A, the auditor's report starts the statements and notes, and a
 * "Supplementary information" line ends them. This is a guess, so it only runs
 * when the headings gave a stub, and its sections are kept apart from the headings'.
 */
function annualReportLayout(lines: string[]): Map<string, Section> {
  const out = new Map<string, Section>();
  const intro = lines.indexOf('INTRODUCTION');
  if (intro < 0) return out;
  const report = lines.findIndex(
    (l, i) => i > intro && AUDITOR_REPORT_RE.test(l),
  );
  if (report < 0) return out;
  const supp = lines.findIndex(
    (l, i) => i > report && SUPPLEMENTARY_RE.test(l),
  );
  const end = supp < 0 ? lines.length : supp;
  const make = (item: string, from: number, to: number): Section => {
    const body = lines.slice(from, to);
    return {
      item,
      chars: body.join('\n').length,
      candidates: 1,
      fitting: 1,
      runnerUp: 0,
      title: body[0] ?? '',
      text: body.join('\n'),
    };
  };
  out.set('7', make('7', intro, report));
  out.set('8', make('8', report, end));
  return out;
}

const headerKey = (text: string): string =>
  text
    .toUpperCase()
    .replaceAll(/[^A-Z0-9 ]/g, '')
    .trim();

const PAGE_NUMBER_RE = /^\d{1,4}$/;
const ALL_CAPS_HEADER_RE = /^[A-Z][A-Z ,&'-]{6,58}[A-Z]$/;

/**
 * DUK prints the next item's title as a page header just above that item's
 * heading ("UNRESOLVED STAFF COMMENTS", then "ITEM 1B. UNRESOLVED STAFF
 * COMMENTS"), so the previous section would end on it. A last line that opens
 * the next heading's title is that header, not part of the section. The header
 * can also word the title differently ("INDEPENDENT ACCOUNTANTS" above "ITEM 9.
 * CHANGES IN AND DISAGREEMENTS WITH ACCOUNTANTS ..."): a short all-caps line
 * straight after a bare page number is a page header too.
 */
function isRunningHeader(
  line: string,
  previous: string,
  nextTitle: string,
): boolean {
  const key = headerKey(line);
  if (key.length >= 8 && headerKey(nextTitle).startsWith(key)) return true;
  return PAGE_NUMBER_RE.test(previous) && ALL_CAPS_HEADER_RE.test(line);
}

/**
 * For each wanted item, every heading line for it starts a candidate that runs to
 * the next heading of a later item. The table of contents gives short candidates
 * and the body gives a long one, so among the candidates whose title fits the
 * item the longest wins.
 */
function extractItems(text: string): Extraction {
  const lines = text.split('\n');
  const offsets = lineOffsets(lines);
  const headings = findHeadings(lines);
  const sections = new Map<string, Section>();
  for (const item of WANTED_ITEMS) {
    const rank = ITEM_ORDER.indexOf(item);
    const all = headings.filter((h) => h.item === item);
    const fits = all.filter((h) => titleFits(item, h.title));
    const starts = fits.length > 0 ? fits : all;
    const spans = starts.map((start) => {
      const next = headings.find(
        (h) => h.line > start.line && ITEM_ORDER.indexOf(h.item) > rank,
      );
      let endLine = next ? next.line : lines.length;
      if (
        next &&
        endLine - 2 > start.line &&
        isRunningHeader(
          lines[endLine - 1] ?? '',
          lines[endLine - 2] ?? '',
          next.title,
        )
      ) {
        endLine -= 1;
      }
      return {
        start,
        endLine,
        // The saved text is the lines joined by "\n": no newline after the last one.
        chars: Math.max(
          0,
          (offsets[endLine] ?? 0) - (offsets[start.line] ?? 0) - 1,
        ),
      };
    });
    spans.sort((a, b) => b.chars - a.chars);
    const best = spans[0];
    if (!best) continue;
    sections.set(item, {
      item,
      chars: best.chars,
      candidates: all.length,
      fitting: fits.length,
      runnerUp: spans[1]?.chars ?? 0,
      title: best.start.title,
      text: lines.slice(best.start.line, best.endLine).join('\n'),
    });
  }
  const stub = ['7', '8'].some(
    (i) => (sections.get(i)?.chars ?? 0) < (SHORT_BELOW[i] ?? 0),
  );
  return {
    textChars: text.length,
    headings: headings.length,
    sections,
    fallback: stub ? annualReportLayout(lines) : new Map(),
  };
}

// ── EDGAR pages: FilingSummary.xml and the filing index page ─────────────────

interface ReportEntry {
  file: string;
  category: string;
  shortName: string;
  longName: string;
}

/** The R-files, and how many `<Report>` entries have no file (an "All Reports" pseudo entry ends the list). */
function parseFilingSummary(xml: string): {
  reports: ReportEntry[];
  pseudo: number;
} {
  const reports: ReportEntry[] = [];
  let pseudo = 0;
  for (const m of xml.matchAll(/<Report\b[^>]*>([\s\S]*?)<\/Report>/g)) {
    const body = m[1] ?? '';
    const tag = (name: string): string =>
      decodeEntities(
        new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body)?.[1] ?? '',
      ).trim();
    const file = tag('HtmlFileName');
    if (file === '') {
      pseudo += 1;
      continue;
    }
    reports.push({
      file,
      category: tag('MenuCategory'),
      shortName: tag('ShortName'),
      longName: tag('LongName'),
    });
  }
  return { reports, pseudo };
}

interface IndexDoc {
  description: string;
  document: string;
  href: string;
  type: string;
}

interface IndexPage {
  accepted: string;
  docs: IndexDoc[];
}

function cellText(html: string): string {
  return decodeEntities(html.replace(/<[^<>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/** The first date-time after the word "Accepted" on the page, as written there. */
function acceptedTime(html: string): string {
  const at = html.indexOf('Accepted');
  if (at < 0) return '';
  const near = html.slice(at, at + 400);
  return /(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2})/.exec(near)?.[1] ?? '';
}

function parseIndexPage(html: string): IndexPage {
  const accepted = acceptedTime(html);
  const docs: IndexDoc[] = [];
  for (const row of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...(row[1] ?? '').matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)];
    if (cells.length < 4) continue;
    const cell = (i: number): string => cells[i]?.[1] ?? '';
    docs.push({
      description: cellText(cell(1)),
      document: cellText(cell(2)),
      href: /href="([^"]+)"/i.exec(cell(2))?.[1] ?? '',
      type: cellText(cell(3)),
    });
  }
  return { accepted, docs };
}

async function loadIndexPage(
  cik: number,
  accession: string,
): Promise<IndexPage | null> {
  const got = await getText(
    `${folderUrl(cik, accession)}/${accession}-index.htm`,
    `filing index ${accession}`,
  );
  return got ? parseIndexPage(got.text) : null;
}

/** An index-page link may be the inline-XBRL viewer's `/ix?doc=/Archives/...` form. */
function docUrl(href: string): string {
  const real = /[?&]doc=([^&]+)/.exec(href)?.[1];
  return `${WWW}${real ? decodeURIComponent(real) : href}`;
}

// ── companyfacts ─────────────────────────────────────────────────────────────

interface Fact {
  unit: string;
  start: string;
  end: string;
  val: number;
  accn: string;
  fy: number;
  fp: string;
  form: string;
  filed: string;
}

/** Every fact of one tag, or null when the filer never used the tag. */
function factList(facts: Row, taxonomy: string, tag: string): Fact[] | null {
  const node = asRecord(asRecord(asRecord(facts.facts)[taxonomy])[tag]);
  if (Object.keys(node).length === 0) return null;
  const out: Fact[] = [];
  for (const [unit, rows] of Object.entries(asRecord(node.units))) {
    for (const r of asArray(rows)) {
      if (!isRecord(r)) continue;
      out.push({
        unit,
        start: asString(r.start),
        end: asString(r.end),
        val: asNumber(r.val),
        accn: asString(r.accn),
        fy: asNumber(r.fy),
        fp: asString(r.fp),
        form: asString(r.form),
        filed: asString(r.filed),
      });
    }
  }
  return out;
}

function tagNames(facts: Row, taxonomy: string): string[] {
  return Object.keys(asRecord(asRecord(facts.facts)[taxonomy]));
}

/** The newest-filed fact of each (start, end) pair. */
function dedupe(list: Fact[]): Fact[] {
  const best = new Map<string, Fact>();
  for (const f of list) {
    const key = `${f.start}|${f.end}|${f.unit}`;
    const old = best.get(key);
    if (!old || f.filed > old.filed) best.set(key, f);
  }
  return [...best.values()];
}

function newestFiled(list: Fact[]): Fact | undefined {
  return [...list].sort((a, b) => b.filed.localeCompare(a.filed))[0];
}

const PARITY = [
  {
    field: 'revenue',
    flow: true,
    tags: [
      'RevenueFromContractWithCustomerExcludingAssessedTax',
      'Revenues',
      'RevenueFromContractWithCustomerIncludingAssessedTax',
      'SalesRevenueNet',
      'RevenuesNetOfInterestExpense',
    ],
  },
  { field: 'netIncome', flow: true, tags: ['NetIncomeLoss'] },
  {
    field: 'operatingCashFlow',
    flow: true,
    tags: ['NetCashProvidedByUsedInOperatingActivities'],
  },
  { field: 'totalAssets', flow: false, tags: ['Assets'] },
  { field: 'totalLiabilities', flow: false, tags: ['Liabilities'] },
  {
    field: 'dilutedShares',
    flow: true,
    tags: ['WeightedAverageNumberOfDilutedSharesOutstanding'],
  },
] as const;

function quarterText(list: Fact[], flow: boolean, qEnd: string): string {
  const inQuarter = dedupe(
    list.filter((f) => f.end === qEnd && f.form.startsWith('10-Q')),
  );
  if (inQuarter.length === 0) return `no 10-Q fact at ${qEnd}`;
  const parts = inQuarter
    .sort((a, b) => dayCount(a.start, a.end) - dayCount(b.start, b.end))
    .map((f) =>
      flow ? `${dayCount(f.start, f.end)}d=${fmtNum(f.val)}` : fmtNum(f.val),
    );
  return `10-Q ${qEnd}: ${parts.join(' ')}`;
}

function describeTag(
  list: Fact[] | null,
  flow: boolean,
  fyEnd: string,
  qEnd: string,
): { text: string; annualHit: boolean } {
  if (!list) return { text: 'absent from us-gaap', annualHit: false };
  const fy = newestFiled(
    list.filter(
      (f) =>
        f.end === fyEnd &&
        f.form.startsWith('10-K') &&
        (!flow || dayCount(f.start, f.end) >= 340),
    ),
  );
  const lastEnd =
    list
      .map((f) => f.end)
      .sort()
      .at(-1) ?? 'none';
  const parts = [
    fy
      ? `FY ${fy.end} = ${fmtNum(fy.val)} ${fy.unit} (fy ${fy.fy} ${fy.fp} ${fy.form}, filed ${fy.filed})`
      : `present, but no 10-K fact at ${fyEnd} (its latest end is ${lastEnd})`,
  ];
  if (qEnd) parts.push(quarterText(list, flow, qEnd));
  return { text: parts.join('; '), annualHit: Boolean(fy) };
}

// ── The filers ────────────────────────────────────────────────────────────────

interface FilerDef {
  ticker: string;
  /** Null: looked up in company_tickers.json. */
  cik: number | null;
  annualForm: '10-K' | '40-F';
  /** AAPL, JPM and O also give the readers' other inputs. */
  readers: boolean;
  /** FERG: only the submissions facts and the first filing. */
  submissionsOnly?: boolean;
}

const FILERS: FilerDef[] = [
  { ticker: 'AAPL', cik: 320193, annualForm: '10-K', readers: true },
  { ticker: 'JPM', cik: 19617, annualForm: '10-K', readers: true },
  { ticker: 'PGR', cik: 80661, annualForm: '10-K', readers: false },
  { ticker: 'O', cik: 726728, annualForm: '10-K', readers: true },
  { ticker: 'DUK', cik: null, annualForm: '10-K', readers: false },
  { ticker: 'XOM', cik: null, annualForm: '10-K', readers: false },
  // company_tickers.json now maps XOM to a new holding company (a run-1 finding):
  // this is the CIK the 10-K history sits under, checked by name when it prints.
  { ticker: 'XOM-OLD', cik: 34088, annualForm: '10-K', readers: false },
  { ticker: 'CRM', cik: null, annualForm: '10-K', readers: false },
  { ticker: 'WMT', cik: null, annualForm: '10-K', readers: false },
  { ticker: 'TD', cik: null, annualForm: '40-F', readers: false },
];
const FERG: FilerDef = {
  ticker: 'FERG',
  cik: null,
  annualForm: '10-K',
  readers: false,
  submissionsOnly: true,
};

interface ManifestEntry {
  ticker: string;
  name: string;
  cik: number;
  annual: {
    form: string;
    accession: string;
    filingDate: string;
    reportDate: string;
    primaryDocument: string;
  } | null;
  /** Item number to the saved file. */
  item: Record<string, string>;
  itemChars: Record<string, number>;
  /** How each item was found: its Item heading, or the annual-report layout fallback. */
  itemMethod: Record<string, string>;
  'prior-1A': { path: string; accession: string; reportDate: string } | null;
  ex99: {
    accession: string;
    filingDate: string;
    document: string;
    path: string;
    chars: number;
  }[];
  cda: { path: string; accession: string; filingDate: string } | null;
  lists: string | null;
}

interface FilerState {
  def: FilerDef;
  cik: number;
  sub: Submission | null;
  annual: Filing | null;
  facts: Row | null;
  manifest: ManifestEntry;
}

const states = new Map<string, FilerState>();
/** companyfacts stays in memory only for the filers a later section reads again. */
const KEEP_FACTS = new Set(['AAPL', 'JPM', 'WMT']);

function newState(def: FilerDef, cik: number): FilerState {
  return {
    def,
    cik,
    sub: null,
    annual: null,
    facts: null,
    manifest: {
      ticker: def.ticker,
      name: '',
      cik,
      annual: null,
      item: {},
      itemChars: {},
      itemMethod: {},
      'prior-1A': null,
      ex99: [],
      cda: null,
      lists: null,
    },
  };
}

// ── company_tickers.json ─────────────────────────────────────────────────────

interface TickerEntry {
  cik: number;
  title: string;
}
const tickerMap = new Map<string, TickerEntry>();

async function runTickers(): Promise<void> {
  log('\n=== company_tickers.json: ticker form and CIK lookups ===');
  const found = await getJson(
    `${WWW}/files/company_tickers.json`,
    'company_tickers.json',
  );
  if (!found) throw new Error('company_tickers.json could not be fetched');
  for (const raw of Object.values(found.body)) {
    const r = asRecord(raw);
    const ticker = asString(r.ticker).toUpperCase();
    if (ticker) {
      tickerMap.set(ticker, {
        cik: asNumber(r.cik_str),
        title: asString(r.title),
      });
    }
  }
  log(
    `   ${tickerMap.size} entries; ${fmtNum(found.got.bytes)} bytes decoded; the file's top level is an object keyed "0", "1", ...`,
  );
  const withChar = (ch: string): string[] =>
    [...tickerMap.keys()].filter((t) => t.includes(ch));
  for (const ch of ['-', '.', '/']) {
    const hits = withChar(ch);
    const examples =
      hits.length > 0 ? `, e.g. ${hits.slice(0, 6).join(' ')}` : '';
    log(`   tickers containing "${ch}": ${hits.length}${examples}`);
  }
  for (const wanted of ['BRK-B', 'BF-B']) {
    const e = tickerMap.get(wanted);
    const shown = e ? `cik_str=${e.cik} title="${e.title}"` : 'NOT in the file';
    log(`   ${wanted}: ${shown}`);
  }
  const related = [...tickerMap.entries()]
    .filter(([t]) => /^(BRK|BF)(\b|[^A-Z])/i.test(t))
    .map(([t, e]) => `${t}(cik ${e.cik}, "${e.title}")`);
  log(`   every entry starting BRK or BF: ${related.join('; ') || 'none'}`);
  for (const alt of ['BRK.B', 'BRKB', 'BF.B', 'BFB', 'BRK/B']) {
    if (tickerMap.has(alt)) log(`   alternate form present: ${alt}`);
  }
  for (const def of [...FILERS, FERG]) {
    const e = tickerMap.get(def.ticker);
    if (!e) {
      log(`   ${def.ticker}: NOT in company_tickers.json`);
      continue;
    }
    if (def.cik === null) {
      def.cik = e.cik;
      log(`   ${def.ticker}: looked up CIK ${e.cik} ("${e.title}")`);
    } else {
      log(
        `   ${def.ticker}: given CIK ${def.cik}; the file says ${e.cik} (${e.cik === def.cik ? 'match' : 'MISMATCH'}), "${e.title}"`,
      );
    }
  }
}

// ── The IPO company ──────────────────────────────────────────────────────────

interface IpoCandidate {
  cik: number;
  name: string;
  firstS1: string;
}

const IPO_CANDIDATE_CAP = 14;
const IPO_PAGES = 3;

async function ipoCandidates(
  start: string,
  end: string,
): Promise<IpoCandidate[]> {
  const byCik = new Map<number, IpoCandidate>();
  let excluded = 0;
  for (let page = 0; page < IPO_PAGES; page += 1) {
    const url = `${EFTS}/LATEST/search-index?q=%22initial%20public%20offering%22&forms=S-1&startdt=${start}&enddt=${end}&from=${page * 100}`;
    const found = await getJson(url, `EFTS S-1 search page ${page}`);
    if (!found) break;
    const hits = asRecord(found.body.hits);
    const total = asNumber(asRecord(hits.total).value);
    const list = asArray(hits.hits).filter(isRecord);
    if (page === 0) {
      log(
        `   EFTS: ${fmtNum(total)} S-1 hits ${start}..${end}; page size ${list.length}`,
      );
    }
    for (const hit of list) {
      const src = asRecord(hit._source);
      const cik = Number.parseInt(stringsOf(src.ciks)[0] ?? '', 10);
      const name = (stringsOf(src.display_names)[0] ?? '').replace(/\s+/g, ' ');
      const date = asString(src.file_date);
      const blankCheck = stringsOf(src.sics).includes('6770');
      if (!Number.isFinite(cik) || blankCheck || /acquisition/i.test(name)) {
        excluded += 1;
        continue;
      }
      const old = byCik.get(cik);
      if (!old || date < old.firstS1)
        byCik.set(cik, { cik, name, firstS1: date });
    }
    if (list.length < 100) break;
  }
  log(
    `   ${byCik.size} distinct operating-company S-1 filers (${excluded} hits skipped as blank-check or "acquisition" names)`,
  );
  return [...byCik.values()].sort((a, b) => a.firstS1.localeCompare(b.firstS1));
}

async function runIpo(): Promise<FilerDef | null> {
  log('\n=== The recent IPO: an S-1 in the last 12 months, and a 10-K ===');
  const start = isoDaysAgo(365);
  const end = new Date().toISOString().slice(0, 10);
  const candidates = await ipoCandidates(start, end);
  let best: { def: FilerDef; name: string; size: number } | null = null;
  for (const c of candidates.slice(0, IPO_CANDIDATE_CAP)) {
    const sub = await loadSubmission(c.cik);
    if (!sub) continue;
    const s1 = newestFirst(sub.recent, 'S-1').find(
      (f) => f.filingDate >= start,
    );
    const prospectus = sub.recent.find(
      (f) =>
        /^424B[1-4]$/.test(f.form) && f.filingDate >= (s1?.filingDate ?? start),
    );
    const tenK = newestFirst(sub.recent, '10-K')[0];
    const ok = Boolean(s1 && prospectus && tenK);
    const prospectusText = prospectus
      ? `${prospectus.form} ${prospectus.filingDate}`
      : 'no 424B prospectus';
    const tenKText = tenK
      ? `${tenK.filingDate} (${fmtNum(tenK.size)} bytes)`
      : 'none';
    log(
      `   candidate ${c.name} (CIK ${c.cik}): S-1 ${s1?.filingDate ?? 'none'}, ${prospectusText}, 10-K ${tenKText}${ok ? ' <- usable' : ''}`,
    );
    if (ok && tenK && (!best || tenK.size > best.size)) {
      best = {
        def: {
          ticker: sub.tickers[0] ?? `CIK${c.cik}`,
          cik: c.cik,
          annualForm: '10-K',
          readers: false,
        },
        name: sub.name || c.name,
        size: tenK.size,
      };
    }
  }
  if (!best) {
    log('   no usable IPO candidate among the first ' + IPO_CANDIDATE_CAP);
    return null;
  }
  log(
    `IPO COMPANY: ${best.name} (ticker ${best.def.ticker}, CIK ${best.def.cik}); the usable candidate with the largest 10-K`,
  );
  return best.def;
}

// ── Per-filer steps ──────────────────────────────────────────────────────────

/** Annual-report forms that a plain `form === '10-K'` filter leaves out. */
const ANNUAL_VARIANT_FORMS = ['10-KT', '10-K/A', '10-KT/A'];

/**
 * A transition report (10-KT) follows a change of fiscal year end, and an
 * amendment (10-K/A) can replace the original: either can be newer than the
 * latest plain 10-K, which then is not the latest annual report.
 */
function logAnnualVariants(sub: Submission, latest: Filing | undefined): void {
  const found = ANNUAL_VARIANT_FORMS.map((form) => ({
    form,
    rows: newestFirst(sub.recent, form),
  })).filter((v) => v.rows.length > 0);
  if (found.length === 0) {
    log(
      `   other annual-type forms in recent (${ANNUAL_VARIANT_FORMS.join(', ')}): none`,
    );
    return;
  }
  for (const { form, rows } of found) {
    const newest = rows[0];
    if (!newest) continue;
    const newer = !latest || newest.filingDate > latest.filingDate;
    log(
      `   ${form}: ${rows.length} in recent; newest ${newest.accession} filed ${newest.filingDate} for period ${newest.reportDate}${newer ? '  <- NEWER than the latest annual form above: a plain 10-K filter would be stale' : ''}`,
    );
  }
}

async function stepSubmissions(state: FilerState): Promise<void> {
  const sub = await loadSubmission(state.cik);
  if (!sub) throw new Error('submissions not fetched');
  state.sub = sub;
  state.manifest.name = sub.name;
  describeSubmission(state.def.ticker, sub);
  const form = state.def.annualForm;
  const annuals = newestFirst(sub.recent, form);
  const tenKs = newestFirst(sub.recent, '10-K');
  const fortyFs = newestFirst(sub.recent, '40-F');
  const latest = annuals[0];
  const latestText = latest
    ? `${latest.accession} filed ${latest.filingDate} for period ${latest.reportDate}, primary ${latest.primaryDocument}, inline XBRL ${latest.isInlineXBRL}, ${fmtNum(latest.size)} bytes`
    : 'NONE in recent';
  log(`   latest ${form}: ${latestText}`);
  const noTenK = tenKs.length === 0 ? ' (no 10-K)' : '';
  log(
    `   10-K rows in recent: ${tenKs.length}; 40-F rows in recent: ${fortyFs.length}${noTenK}`,
  );
  logAnnualVariants(sub, latest);
  state.annual = latest ?? null;
  const a = state.annual;
  if (a) {
    state.manifest.annual = {
      form: a.form,
      accession: a.accession,
      filingDate: a.filingDate,
      reportDate: a.reportDate,
      primaryDocument: a.primaryDocument,
    };
  }
}

async function stepFilingSummary(state: FilerState): Promise<void> {
  const a = state.annual;
  if (!a) return;
  const url = `${folderUrl(state.cik, a.accession)}/FilingSummary.xml`;
  const got = await getText(
    url,
    `FilingSummary.xml (${a.form} ${a.accession})`,
  );
  if (!got) {
    log(
      `-- FilingSummary.xml (${a.form} ${a.accession}): none (no R-file list)`,
    );
    return;
  }
  const { reports, pseudo } = parseFilingSummary(got.text);
  const byCategory = tally(reports.map((r) => r.category || 'none'))
    .map(([c, n]) => `${c}:${n}`)
    .join(' ');
  log(`-- FilingSummary.xml (${a.form} ${a.accession})`);
  log(
    `   ${reports.length} R-files (${fmtNum(got.bytes)} bytes; ${pseudo} extra "All Reports" entry with no file, not counted); by MenuCategory: ${byCategory}`,
  );
  const first = reports[0]?.file ?? 'none';
  const last = reports.at(-1)?.file ?? 'none';
  log(`   R-file range: ${first} .. ${last}`);
  for (const r of reports.filter((x) =>
    /^(Cover|Statements)$/i.test(x.category),
  )) {
    log(`      ${r.file} [${r.category}] ${ascii(r.shortName, 90)}`);
  }
  const notes = reports.filter((x) => /^Notes$/i.test(x.category));
  log(
    `   first 6 of ${notes.length} Notes: ${notes
      .slice(0, 6)
      .map((r) => `${r.file} ${ascii(r.shortName, 40)}`)
      .join(' | ')}`,
  );
  writeOut(
    `${state.cik}/${a.accession}/filingsummary.json`,
    JSON.stringify(reports, null, 1),
  );
}

/** The 10-K or 40-F primary document, as text; null when it cannot be fetched. */
async function annualText(
  cik: number,
  filing: Filing,
): Promise<{ text: string; htmlBytes: number } | null> {
  const got = await getText(
    `${folderUrl(cik, filing.accession)}/${filing.primaryDocument}`,
    `${filing.form} primary document ${filing.accession}`,
  );
  if (!got) return null;
  return { text: htmlToText(got.text), htmlBytes: got.bytes };
}

function describeExtraction(ex: Extraction): string[] {
  return WANTED_ITEMS.map((item) => {
    const s = ex.sections.get(item);
    if (!s) return `${item}=not found`;
    const short = s.chars < (SHORT_BELOW[item] ?? 0) ? ' SHORT' : '';
    return `${item}=${fmtNum(s.chars)}${short}`;
  });
}

/** What the folder holds when an item came back short: an Exhibit 13 annual report, for one. */
async function explainShort(cik: number, filing: Filing): Promise<void> {
  const found = await getJson(
    `${folderUrl(cik, filing.accession)}/index.json`,
    `folder index.json ${filing.accession}`,
  );
  if (!found) return;
  const items = asArray(asRecord(asRecord(found.body.directory)).item)
    .filter(isRecord)
    .map((i) => ({
      name: asString(i.name),
      size: Number.parseInt(asString(i.size), 10),
    }));
  const ex13 = items.filter((i) =>
    /(^|[^a-z])(ex|exhibit)[-_]?13/i.test(i.name),
  );
  const biggest = [...items]
    .filter((i) => /\.htm$/i.test(i.name))
    .sort((a, b) => (b.size || 0) - (a.size || 0))
    .slice(0, 4)
    .map((i) => `${i.name} (${fmtNum(i.size)})`);
  const ex13Names = ex13.map((i) => i.name + ' (' + fmtNum(i.size) + ')');
  log(
    `   folder has ${items.length} files; names that look like Exhibit 13: ${ex13Names.join(', ') || 'none'}; biggest .htm: ${biggest.join(', ')}`,
  );
  const page = await loadIndexPage(cik, filing.accession);
  const typed = (page?.docs ?? [])
    .filter((d) => /^(10-K|EX-13|EX-99)/i.test(d.type))
    .map(
      (d) => d.type + ' ' + d.document + ' (' + ascii(d.description, 40) + ')',
    );
  log(
    `   index-page documents typed 10-K, EX-13 or EX-99: ${typed.join('; ') || 'none'}`,
  );
}

async function stepItems(state: FilerState): Promise<void> {
  const a = state.annual;
  if (!a) return;
  if (state.def.annualForm !== '10-K') {
    log(
      `-- items: no 10-K (the filer's annual report is a ${a.form}); item extraction not attempted`,
    );
    return;
  }
  const doc = await annualText(state.cik, a);
  if (!doc) return;
  const ex = extractItems(doc.text);
  log(`-- 10-K items from the primary document (${a.accession})`);
  log(
    `   primary document ${fmtNum(doc.htmlBytes)} bytes of HTML, ${fmtNum(ex.textChars)} characters of text, ${ex.headings} item-heading lines`,
  );
  log(`   characters per item: ${describeExtraction(ex).join('  ')}`);
  let anyShort = false;
  for (const item of WANTED_ITEMS) {
    const s = ex.sections.get(item);
    if (!s) {
      anyShort = true;
      continue;
    }
    if (s.chars < (SHORT_BELOW[item] ?? 0)) anyShort = true;
    const rel = writeOut(`${state.cik}/${a.accession}/${item}.txt`, s.text);
    state.manifest.item[item] = rel;
    state.manifest.itemChars[item] = s.chars;
    state.manifest.itemMethod[item] = 'item heading';
    log(
      `      ${item}: ${s.candidates} heading candidates (${s.fitting} with a fitting title), longest ${fmtNum(s.chars)}, next ${fmtNum(s.runnerUp)}; heading text "${ascii(s.title, 50)}"`,
    );
  }
  for (const [item, s] of ex.fallback) {
    const rel = writeOut(
      `${state.cik}/${a.accession}/${item}.fallback.txt`,
      s.text,
    );
    log(
      `      ${item} annual-report layout fallback: ${fmtNum(s.chars)} characters, first line "${ascii(s.title, 50)}"; saved as ${rel}`,
    );
    if ((ex.sections.get(item)?.chars ?? 0) < (SHORT_BELOW[item] ?? 0)) {
      state.manifest.item[item] = rel;
      state.manifest.itemChars[item] = s.chars;
      state.manifest.itemMethod[item] =
        'annual-report layout fallback (the Item heading is a pointer)';
    }
  }
  if (anyShort) await explainShort(state.cik, a);
}

async function stepFacts(state: FilerState): Promise<void> {
  const url = `${DATA}/api/xbrl/companyfacts/CIK${pad10(state.cik)}.json`;
  const found = await getJson(url, `companyfacts ${state.def.ticker}`);
  if (!found) return;
  const { body } = found;
  const taxonomies = Object.entries(asRecord(body.facts))
    .map(([name, tags]) => `${name}(${Object.keys(asRecord(tags)).length})`)
    .join(' ');
  log(`-- companyfacts (${state.def.ticker})`);
  log(
    `   ${fmtNum(found.got.bytes)} bytes decoded; taxonomies and tag counts: ${taxonomies}`,
  );
  if (KEEP_FACTS.has(state.def.ticker)) state.facts = body;
  printCoverage(body, state);
  if (state.def.annualForm !== '10-K') {
    log(
      '   parity tags: not checked (no 10-K; a 40-F filer reports in IFRS or US GAAP as it chooses)',
    );
    return;
  }
  if (!state.annual) {
    log('   parity tags: not checked (this CIK has no 10-K in submissions)');
    return;
  }
  printParity(body, state);
}

/** Every accession number and the newest filing date among the facts. */
function factAccessions(facts: Row): { accns: Set<string>; newest: string } {
  const accns = new Set<string>();
  let newest = '';
  for (const tags of Object.values(asRecord(facts.facts))) {
    for (const node of Object.values(asRecord(tags))) {
      for (const rows of Object.values(asRecord(asRecord(node).units))) {
        for (const r of asArray(rows)) {
          const row = asRecord(r);
          const accn = asString(row.accn);
          if (accn) accns.add(accn);
          const filed = asString(row.filed);
          if (filed > newest) newest = filed;
        }
      }
    }
  }
  return { accns, newest };
}

/** Does companyfacts carry the filer's latest filings? (edgar.md section 3.8 says it can silently lack them.) */
function printCoverage(facts: Row, state: FilerState): void {
  const { accns, newest } = factAccessions(facts);
  const sub = state.sub;
  const checks: string[] = [];
  const annual = state.annual;
  if (annual) {
    const inFacts = accns.has(annual.accession) ? 'in' : 'NOT in';
    checks.push(
      `${annual.form} ${annual.accession} (filed ${annual.filingDate}) ${inFacts}`,
    );
  }
  for (const q of sub ? newestFirst(sub.recent, '10-Q').slice(0, 2) : []) {
    const inFacts = accns.has(q.accession) ? 'in' : 'NOT in';
    checks.push(`10-Q ${q.accession} (filed ${q.filingDate}) ${inFacts}`);
  }
  log(
    `   companyfacts coverage: ${accns.size} distinct accessions; newest filed date among its facts ${newest}; ${checks.join('; ')}`,
  );
}

function printParity(facts: Row, state: FilerState): void {
  const fyEnd = state.annual?.reportDate ?? '';
  const latestQ = state.sub
    ? newestFirst(state.sub.recent, '10-Q')[0]
    : undefined;
  const qEnd = latestQ && latestQ.reportDate > fyEnd ? latestQ.reportDate : '';
  const quarterNote = qEnd
    ? ' and the latest 10-Q period end ' + qEnd
    : ' (no 10-Q is newer than the 10-K)';
  log(`   parity tags at the latest 10-K period end ${fyEnd}${quarterNote}`);
  for (const spec of PARITY) {
    let winner = '';
    for (const tag of spec.tags) {
      const line = describeTag(
        factList(facts, 'us-gaap', tag),
        spec.flow,
        fyEnd,
        qEnd,
      );
      if (!winner && line.annualHit) winner = tag;
      log(`      ${spec.field} / ${tag}: ${line.text}`);
    }
    if (spec.tags.length > 1) {
      log(
        `      ${spec.field}: first tag with a 10-K fact = ${winner || 'NONE'}`,
      );
    }
  }
}

async function runFiler(def: FilerDef): Promise<void> {
  if (def.cik === null) {
    log(`\n=== ${def.ticker}: no CIK (not in company_tickers.json) ===`);
    exitCode = 1;
    return;
  }
  log(`\n=== ${def.ticker} (CIK ${def.cik}) ===`);
  const state = newState(def, def.cik);
  states.set(def.ticker, state);
  await section(`${def.ticker} SUBMISSIONS`, () => stepSubmissions(state));
  if (def.submissionsOnly) return;
  await section(`${def.ticker} FILING SUMMARY`, () => stepFilingSummary(state));
  await section(`${def.ticker} ITEMS`, () => stepItems(state));
  await section(`${def.ticker} COMPANYFACTS`, () => stepFacts(state));
}

// ── The readers' other inputs: AAPL, JPM, O ──────────────────────────────────

const CDA_START = /^compensation discussion (?:and|&) analysis\b/i;
// An end heading must be the whole line (an optional "| running header" apart):
// a wrapped cross-reference such as "Compensation Table-2025, 2024, and 2023."
// starts a line the same way a heading does, and ended AAPL's section a quarter
// early. The Compensation Committee Report is inside the section, not its end.
const CDA_END =
  /^(?:(?:executive )?compensation tables?|pay versus performance|ceo pay ratio|director compensation)(?: \| .{0,40})?$/i;

interface Cda {
  chars: number;
  startTitle: string;
  endTitle: string;
  text: string;
}

function extractCda(text: string): { cda: Cda | null; starts: number } {
  const lines = text.split('\n');
  const starts: number[] = [];
  const ends: number[] = [];
  lines.forEach((line, i) => {
    if (line.length <= 120 && CDA_START.test(line)) starts.push(i);
    if (line.length <= 90 && CDA_END.test(line)) ends.push(i);
  });
  let best: Cda | null = null;
  for (const s of starts) {
    const e = ends.find((x) => x > s);
    const endLine = e ?? Math.min(lines.length, s + 4000);
    const body = lines.slice(s, endLine).join('\n');
    if (!best || body.length > best.chars) {
      best = {
        chars: body.length,
        startTitle: lines[s] ?? '',
        endTitle:
          e === undefined ? '(no end heading; capped)' : (lines[e] ?? ''),
        text: body,
      };
    }
  }
  return { cda: best, starts: starts.length };
}

async function stepPrior1A(state: FilerState): Promise<void> {
  const sub = state.sub;
  const latest = state.annual;
  if (!sub || !latest) return;
  // JPM's recent block holds only the last 12 months, so the prior 10-K is on an older page.
  const window = await filingsSince(sub, monthsAgo(24));
  const prior = newestFirst(window.rows, '10-K')[1];
  if (!prior) {
    log(
      '-- prior-year Item 1A: no second 10-K in the last 24 months of filings',
    );
    return;
  }
  const doc = await annualText(state.cik, prior);
  if (!doc) return;
  const s = extractItems(doc.text).sections.get('1A');
  const found = s
    ? fmtNum(s.chars) + ' characters' + (s.chars < 5000 ? ' SHORT' : '')
    : 'not found';
  log(
    `-- prior-year Item 1A (10-K ${prior.accession}, period ${prior.reportDate}): ${found}`,
  );
  if (!s) return;
  const path = writeOut(
    `${state.cik}/${latest.accession}/prior-1A.txt`,
    s.text,
  );
  state.manifest['prior-1A'] = {
    path,
    accession: prior.accession,
    reportDate: prior.reportDate,
  };
}

async function stepEx99(state: FilerState): Promise<void> {
  const sub = state.sub;
  if (!sub) return;
  const eightKs = newestFirst(sub.recent, '8-K')
    .filter((f) => f.items.includes('2.02'))
    .slice(0, 4);
  log(`-- EX-99.1 of the latest ${eightKs.length} 8-Ks carrying Item 2.02`);
  for (const f of eightKs) {
    const page = await loadIndexPage(state.cik, f.accession);
    const doc =
      page?.docs.find((d) => d.type === 'EX-99.1') ??
      page?.docs.find((d) => d.type.startsWith('EX-99'));
    if (!page || !doc || !doc.href) {
      log(
        `   8-K ${f.accession} (${f.filingDate}): no EX-99.1 on the index page (${page ? page.docs.map((d) => d.type).join(',') : 'no page'})`,
      );
      continue;
    }
    const got = await getText(docUrl(doc.href), `exhibit ${doc.document}`);
    if (!got) continue;
    const text = htmlToText(got.text);
    const path = writeOut(`${state.cik}/${f.accession}/ex99.txt`, text);
    state.manifest.ex99.push({
      accession: f.accession,
      filingDate: f.filingDate,
      document: doc.document,
      path,
      chars: text.length,
    });
    log(
      `   8-K ${f.accession} filed ${f.filingDate} items ${f.items.join(',')}: ${doc.type} ${doc.document} -> ${fmtNum(text.length)} characters`,
    );
  }
}

async function stepCda(state: FilerState): Promise<void> {
  const sub = state.sub;
  const proxy = sub ? newestFirst(sub.recent, 'DEF 14A')[0] : undefined;
  if (!proxy) {
    log('-- DEF 14A: none in recent');
    return;
  }
  const got = await getText(
    `${folderUrl(state.cik, proxy.accession)}/${proxy.primaryDocument}`,
    `DEF 14A ${proxy.accession}`,
  );
  if (!got) return;
  const text = htmlToText(got.text);
  const { cda, starts } = extractCda(text);
  log(
    `-- DEF 14A ${proxy.accession} filed ${proxy.filingDate} (${fmtNum(got.bytes)} bytes of HTML, ${fmtNum(text.length)} characters): ${starts} "Compensation Discussion and Analysis" heading lines`,
  );
  if (!cda) {
    log('   CD&A section: not found');
    return;
  }
  log(
    `   CD&A section: ${fmtNum(cda.chars)} characters, from "${ascii(cda.startTitle, 60)}" to "${ascii(cda.endTitle, 60)}"`,
  );
  const path = writeOut(`${state.cik}/${proxy.accession}/cda.txt`, cda.text);
  state.manifest.cda = {
    path,
    accession: proxy.accession,
    filingDate: proxy.filingDate,
  };
}

const GOVERNANCE_ITEMS = [
  '1.03',
  '2.04',
  '2.05',
  '2.06',
  '3.01',
  '3.02',
  '4.01',
  '4.02',
  '5.02',
];
const LIST_FORMS = ['S-3', 'S-3ASR', '424B5', 'UPLOAD', 'CORRESP'] as const;

interface PagingResult {
  ticker: string;
  pages: number;
  rowsInWindow: number;
  recentReaches: boolean;
  oldestRecent: string;
}
const pagingResults: PagingResult[] = [];

async function stepLists(state: FilerState): Promise<void> {
  const sub = state.sub;
  if (!sub) return;
  const cutoff = monthsAgo(24);
  const window = await filingsSince(sub, cutoff);
  pagingResults.push({
    ticker: state.def.ticker,
    pages: window.pages.length,
    rowsInWindow: window.rows.length,
    recentReaches: window.recentReaches,
    oldestRecent: oldestRecentDate(sub),
  });
  log(`-- 24-month lists since ${cutoff} (${state.def.ticker})`);
  const coverage = window.recentReaches
    ? 'it covers the whole window'
    : 'it does NOT cover the window, so older pages were read';
  const pageList = window.pages
    .map((p) => `[${p.name}: ${fmtNum(p.rows)} rows, ${fmtNum(p.bytes)} bytes]`)
    .join(' ');
  log(
    `   recent block reaches back to ${oldestRecentDate(sub)}: ${coverage}; older pages fetched: ${window.pages.length} ${pageList}; ${fmtNum(window.rows.length)} filings in the window`,
  );
  const eightKs = window.rows.filter((f) => /^8-K(\/A)?$/.test(f.form));
  const itemCounts = new Map(tally(eightKs.flatMap((f) => f.items)));
  const governance = [...GOVERNANCE_ITEMS, '2.02']
    .map((code) => code + ':' + (itemCounts.get(code) ?? 0))
    .join(' ');
  log(
    `   8-K filings in the window: ${eightKs.length}; 8-K item counts (governance items, then 2.02): ${governance}`,
  );
  const lists: Record<string, unknown> = {
    cutoff,
    generatedAt: new Date().toISOString(),
    eightK: eightKs.map((f) => ({
      accession: f.accession,
      filingDate: f.filingDate,
      form: f.form,
      items: f.items,
    })),
  };
  const counts: string[] = [];
  for (const form of LIST_FORMS) {
    const rows = window.rows.filter((f) => f.form === form);
    counts.push(`${form}:${rows.length}`);
    lists[form] = rows.map((f) => ({
      accession: f.accession,
      filingDate: f.filingDate,
      primaryDocument: f.primaryDocument,
      description: f.primaryDocDescription,
    }));
  }
  log(`   list counts in the window: ${counts.join(' ')}`);
  state.manifest.lists = writeOut(
    `${state.cik}/lists.json`,
    JSON.stringify(lists, null, 1),
  );
}

async function runReaders(state: FilerState): Promise<void> {
  log(`\n=== Readers' other inputs: ${state.def.ticker} ===`);
  await section(`${state.def.ticker} PRIOR 1A`, () => stepPrior1A(state));
  await section(`${state.def.ticker} EX-99.1`, () => stepEx99(state));
  await section(`${state.def.ticker} CD&A`, () => stepCda(state));
  await section(`${state.def.ticker} LISTS`, () => stepLists(state));
}

// ── Time zone, leases, tax paid, first filing ────────────────────────────────

/** The wall-clock time of an instant in New York, as YYYY-MM-DD HH:MM:SS. */
function newYorkWall(ms: number): string {
  return new Date(ms).toLocaleString('sv-SE', {
    timeZone: 'America/New_York',
    hour12: false,
  });
}

async function runTimeZone(): Promise<void> {
  log(
    '\n=== Time zone: acceptanceDateTime beside the index page\'s "Accepted" (AAPL) ===',
  );
  const state = states.get('AAPL');
  const sub = state?.sub;
  if (!state || !sub) throw new Error('AAPL submissions are missing');
  const picks = [
    ...newestFirst(sub.recent, '10-K').slice(0, 2),
    ...newestFirst(sub.recent, '10-Q').slice(0, 3),
    ...newestFirst(sub.recent, '8-K')
      .filter((f) => f.items.includes('2.02'))
      .slice(0, 4),
  ];
  let etMatches = 0;
  let utcMatches = 0;
  let compared = 0;
  for (const f of picks) {
    const page = await loadIndexPage(state.cik, f.accession);
    if (!page?.accepted) {
      log(
        `   ${f.form} ${f.filingDate} ${f.accession}: no "Accepted" time found on the index page`,
      );
      continue;
    }
    const zMs = Date.parse(f.acceptanceDateTime);
    const wallMs = Date.parse(`${page.accepted.replace(' ', 'T')}Z`);
    const diff = (zMs - wallMs) / 3_600_000;
    const asNy = newYorkWall(zMs);
    const isEt = asNy === page.accepted;
    const isSame = diff === 0;
    compared += 1;
    if (isEt) etMatches += 1;
    if (isSame) utcMatches += 1;
    log(
      `   ${f.form} filed ${f.filingDate}: acceptanceDateTime=${f.acceptanceDateTime}; index Accepted="${page.accepted}"; Z minus index = ${diff.toFixed(2)} h; the Z instant in New York = ${asNy} (${isEt ? 'equals the index time' : 'differs'})`,
    );
  }
  log(
    `   verdict: ${compared} compared; the index time equals acceptanceDateTime read as UTC and shown in New York in ${etMatches}; the two clock readings are identical in ${utcMatches}`,
  );
  if (compared > 0) {
    log(
      etMatches === compared
        ? '   so acceptanceDateTime is true UTC and the index page shows New York time (EST winter, EDT summer)'
        : utcMatches === compared
          ? '   so the index page and acceptanceDateTime show the same clock reading: if the index page is New York time, acceptanceDateTime is New York time stamped with a Z'
          : '   mixed: neither reading fits every row; read the rows above',
    );
  }
}

const LEASE_TAGS = [
  'FinanceLeaseLiability',
  'FinanceLeaseLiabilityCurrent',
  'FinanceLeaseLiabilityNoncurrent',
  'OperatingLeaseLiability',
  'OperatingLeaseLiabilityCurrent',
  'OperatingLeaseLiabilityNoncurrent',
] as const;
/**
 * FMP's latest annual period end, from probe-out/fmp (balance-sheet-statement,
 * annual). These dates and the FMP figures printed below were copied from the
 * Task 0.1 run on 2026-12-17 (FMP Basic plan), not read at run time: a later FMP
 * re-run (the Ultimate plan, say) may show other numbers than the ones printed here.
 */
const FMP_ANNUAL_END: Record<string, string> = {
  AAPL: '2026-09-26',
  WMT: '2026-01-31',
};

function runLeases(): void {
  log(
    '\n=== Leases from companyfacts (AAPL, WMT) for the B4 comparison with FMP capitalLeaseObligations* ===',
  );
  log(
    '   FMP (Task 0.1 run of 2026-12-17, Basic plan; copied by hand, not read now) latest annual: AAPL 2026-09-26 FY2026 capitalLeaseObligationsCurrent 0 and NonCurrent 0; WMT 2026-01-31 FY2026 current 2,487,000,000 and non-current 19,846,000,000',
  );
  for (const ticker of ['AAPL', 'WMT']) {
    const facts = states.get(ticker)?.facts;
    if (!facts) {
      log(`   ${ticker}: no companyfacts in memory`);
      continue;
    }
    const fmpEnd = FMP_ANNUAL_END[ticker] ?? '';
    log(
      `   ${ticker} (FMP's annual period end ${fmpEnd}); newest 4 period ends per tag, the fact from the filing that first reported each period end (a later restated value is shown beside it):`,
    );
    for (const tag of LEASE_TAGS) {
      const list = factList(facts, 'us-gaap', tag);
      if (!list) {
        log(`      ${tag}: absent from us-gaap`);
        continue;
      }
      // One row per period end: the earliest-filed fact (the filing that first
      // reported the period), not a later filing's comparative column.
      const first = new Map<string, Fact>();
      const last = new Map<string, Fact>();
      for (const f of list) {
        const early = first.get(f.end);
        if (!early || f.filed < early.filed) first.set(f.end, f);
        const late = last.get(f.end);
        if (!late || f.filed > late.filed) last.set(f.end, f);
      }
      const rows = [...first.values()]
        .sort((a, b) => b.end.localeCompare(a.end))
        .slice(0, 4)
        .map((f) => {
          const late = last.get(f.end);
          const restated =
            late && late.val !== f.val
              ? `; restated to ${fmtNum(late.val)} in the ${late.form} filed ${late.filed}`
              : '';
          const fmpMark = f.end === fmpEnd ? '(=FMP date)' : '';
          return `${f.end}${fmpMark} ${fmtNum(f.val)} ${f.unit} [first reported in fy ${f.fy} ${f.fp} ${f.form}, filed ${f.filed}${restated}]`;
        });
      log(`      ${tag}: ${rows.join(' | ')}`);
    }
    const leaseish = tagNames(facts, 'us-gaap').filter((t) =>
      /(FinanceLease|OperatingLease|CapitalLease)(Liabilit|Obligation|RightOfUse)/i.test(
        t,
      ),
    );
    log(
      `      other lease-liability-like tags in us-gaap: ${leaseish.filter((t) => !(LEASE_TAGS as readonly string[]).includes(t)).join(', ') || 'none'}`,
    );
  }
}

/** Facts for fiscal years that start on or after these dates are printed. */
const TAX_WINDOW_START: Record<string, string> = {
  AAPL: '2024-09-01',
  JPM: '2024-01-01',
};

function runTaxPaid(): void {
  log(
    '\n=== Cash paid for income taxes from companyfacts (R13: AAPL and JPM) ===',
  );
  log(
    '   FMP (Task 0.1 run of 2026-12-17, Basic plan; copied by hand, not read now) shows AAPL FY2026 incomeTaxesPaid 0 with a Q4 of -26.555B, and JPM 2025 Q3 at -1.512B',
  );
  for (const ticker of ['AAPL', 'JPM']) {
    const facts = states.get(ticker)?.facts;
    if (!facts) {
      log(`   ${ticker}: no companyfacts in memory`);
      continue;
    }
    const found = tagNames(facts, 'us-gaap').filter((t) =>
      /IncomeTax.*Paid|Paid.*IncomeTax|CashPaid.*Tax/i.test(t),
    );
    const detail = found.map(
      (t) => `${t}(${factList(facts, 'us-gaap', t)?.length ?? 0} facts)`,
    );
    log(
      `   ${ticker}: tags that look like cash paid for taxes: ${detail.join(', ') || 'none'}`,
    );
    const tag =
      ['IncomeTaxesPaidNet', 'IncomeTaxesPaid'].find((t) =>
        found.includes(t),
      ) ?? found[0];
    if (!tag) continue;
    log(`   ${ticker}: the tag used is ${tag}`);
    const start = TAX_WINDOW_START[ticker] ?? '';
    const byPeriod = new Map<string, Fact[]>();
    const taxFacts = (factList(facts, 'us-gaap', tag) ?? [])
      .filter((f) => f.start >= start && /^10-[KQ]/.test(f.form))
      .sort((a, b) => a.filed.localeCompare(b.filed));
    for (const f of taxFacts) {
      const key = `${f.start}|${f.end}`;
      byPeriod.set(key, [...(byPeriod.get(key) ?? []), f]);
    }
    for (const key of [...byPeriod.keys()].sort()) {
      printTaxPeriod(key, byPeriod.get(key) ?? []);
    }
    printTaxLadders(ticker, byPeriod);
  }
}

/** One period: each distinct value with the filing that carried it. */
function printTaxPeriod(key: string, list: Fact[]): void {
  const [start = '', end = ''] = key.split('|');
  const distinct = new Map<number, string>();
  for (const f of list) {
    const label = `${f.form} fy ${f.fy} ${f.fp} filed ${f.filed}`;
    distinct.set(
      f.val,
      [distinct.get(f.val), label].filter(Boolean).join(' + '),
    );
  }
  const values = [...distinct.entries()]
    .map(([val, label]) => `${fmtNum(val)} [${label}]`)
    .join(' ; ');
  const differ = distinct.size > 1 ? '  <- VALUES DIFFER between filings' : '';
  log(
    `      ${start} .. ${end} (${dayCount(start, end)} days) = ${values}${differ}`,
  );
}

const LADDER_BUCKETS = [
  { name: 'q1', lo: 80, hi: 100 },
  { name: 'h1', lo: 170, hi: 195 },
  { name: 'm9', lo: 260, hi: 285 },
  { name: 'fy', lo: 340, hi: 380 },
] as const;

/** The quarters FMP would get by subtracting year-to-date figures, from the first and from the latest filed value. */
function printTaxLadders(ticker: string, byPeriod: Map<string, Fact[]>): void {
  const starts = [
    ...new Set([...byPeriod.keys()].map((k) => k.split('|')[0] ?? '')),
  ].sort();
  const diff = (a?: number, b?: number): string =>
    a === undefined || b === undefined ? 'n/a' : fmtNum(a - b);
  for (const start of starts) {
    const ladder = new Map<string, Fact[]>();
    for (const [key, list] of byPeriod) {
      const [s = '', e = ''] = key.split('|');
      if (s !== start) continue;
      const days = dayCount(s, e);
      const bucket = LADDER_BUCKETS.find((b) => days >= b.lo && days <= b.hi);
      if (bucket) ladder.set(bucket.name, list);
    }
    for (const version of ['first', 'latest'] as const) {
      const pick = (name: string): number | undefined => {
        const list = ladder.get(name);
        return (version === 'first' ? list?.at(0) : list?.at(-1))?.val;
      };
      const [q1, h1, m9, fy] = ['q1', 'h1', 'm9', 'fy'].map(pick);
      log(
        `      ${ticker} year starting ${start}, ${version} filed values: Q1=${q1 === undefined ? 'n/a' : fmtNum(q1)}; Q2=H1-Q1=${diff(h1, q1)}; Q3=9M-H1=${diff(m9, h1)}; Q4=FY-9M=${diff(fy, m9)}`,
      );
    }
  }
}

function runFirstFiling(): void {
  log(
    '\n=== First filing: the oldest filingFrom among filings.files (JPM, FERG) ===',
  );
  for (const ticker of ['JPM', 'FERG']) {
    const sub = states.get(ticker)?.sub;
    if (!sub) {
      log(`   ${ticker}: no submissions`);
      continue;
    }
    const oldestFile = [...sub.files].sort((a, b) =>
      a.filingFrom.localeCompare(b.filingFrom),
    )[0];
    const oldestRow = [...sub.recent].sort((a, b) =>
      a.filingDate.localeCompare(b.filingDate),
    )[0];
    const fileText = oldestFile
      ? oldestFile.filingFrom + ' (' + oldestFile.name + ')'
      : 'n/a (no older pages)';
    const rowText = oldestRow
      ? oldestRow.filingDate + ' ' + oldestRow.form
      : 'none';
    const first = oldestFile?.filingFrom ?? oldestRow?.filingDate ?? 'unknown';
    log(
      `   ${ticker} (CIK ${sub.cik}): files pages ${sub.files.length}; oldest filingFrom among files = ${fileText}; oldest recent row = ${rowText}; so the first filing is ${first}`,
    );
  }
}

function runPaging(): void {
  log('\n=== Paging: JPM filings.files back 24 months ===');
  const r = pagingResults.find((p) => p.ticker === 'JPM');
  if (!r) {
    log('   JPM was not paged (its lists step did not run)');
    return;
  }
  log(
    `   JPM: the recent block reaches back to ${r.oldestRecent} (${r.recentReaches ? 'covers' : 'does not cover'} 24 months); pages fetched: ${r.pages}; filings in the 24-month window: ${fmtNum(r.rowsInWindow)}`,
  );
  for (const p of pagingResults.filter((x) => x.ticker !== 'JPM')) {
    log(
      `   ${p.ticker}: recent reaches back to ${p.oldestRecent}; pages fetched: ${p.pages}; filings in window: ${fmtNum(p.rowsInWindow)}`,
    );
  }
}

// ── Summary, manifest and exit ───────────────────────────────────────────────

function pairs(map: Map<string, number>): string {
  return [...map.entries()].map(([k, n]) => k + ':' + n).join(' ') || 'none';
}

/** calls.log keeps one line per network request of every run, so a re-run still shows the first run's count. */
function printCallsLog(): void {
  if (!existsSync(CALLS_LOG)) return;
  const lines = readFileSync(CALLS_LOG, 'utf8').split('\n').filter(Boolean);
  const byStatus = new Map<string, number>();
  const byHost = new Map<string, number>();
  for (const line of lines) {
    bump(byStatus, line.split(' ')[1] ?? '?');
    bump(byHost, new URL(line.split(' ')[2] ?? 'https://unknown/').hostname);
  }
  log(
    `   calls.log (every network request of every run): ${lines.length} requests; by status ${pairs(byStatus)}; by host ${pairs(byHost)}`,
  );
}

function printCallSummary(): void {
  log('\n=== Requests ===');
  log(
    `   network requests this run: ${stats.network}; answered from disk: ${stats.disk}`,
  );
  log(
    `   by status: ${pairs(stats.byStatus)}; by host: ${pairs(stats.byHost)}`,
  );
  const has = (code: string): number => stats.byStatus.get(code) ?? 0;
  log(`   403: ${has('403')}; 404: ${has('404')}; 429: ${has('429')}`);
  log(`   answers that were not 200 (${stats.notOk.length}):`);
  for (const line of stats.notOk) log(`      ${line}`);
  log(`   stopped calling SEC: ${stopReason ?? 'no'}`);
  printCallsLog();
}

function writeManifest(): void {
  const filers: Record<string, ManifestEntry> = {};
  for (const state of states.values()) {
    filers[String(state.cik)] = state.manifest;
  }
  const manifest = {
    generatedAt: new Date().toISOString(),
    root: OUT_DIR,
    note: 'Paths are relative to root. item is keyed by item number; prior-1A, ex99, cda and lists are the readers inputs for AAPL, JPM and O.',
    filers,
  };
  writeOut('manifest.json', JSON.stringify(manifest, null, 2));
  log(
    `\nmanifest: ${join(OUT_DIR, 'manifest.json')} (${Object.keys(filers).length} CIKs)`,
  );
}

// ── Main ──────────────────────────────────────────────────────────────────────

log(`Stocks view Phase 0 probe: SEC EDGAR, ${new Date().toISOString()}`);
log(`output dir: ${OUT_DIR}`);
log(
  `mode: ${OFFLINE ? 'offline (disk only)' : REFETCH ? 'refetch (network for every request)' : 'cache-first (network only for files missing on disk)'}`,
);
log(`SEC_USER_AGENT: ${userAgent === '' ? 'NOT set' : 'set (never printed)'}`);

await section('TICKERS', runTickers);

const ipo: { def: FilerDef | null } = { def: null };
await section('IPO', async () => {
  ipo.def = await runIpo();
});

const filerList: FilerDef[] = [...FILERS];
if (ipo.def) filerList.push(ipo.def);
for (const def of filerList) {
  await section(`FILER ${def.ticker}`, () => runFiler(def));
}
await section('FILER FERG', () => runFiler(FERG));

for (const def of FILERS.filter((d) => d.readers)) {
  const state = states.get(def.ticker);
  if (state) await section(`READERS ${def.ticker}`, () => runReaders(state));
}
await section('TIME ZONE', runTimeZone);
await section('LEASES', runLeases);
await section('TAX PAID', runTaxPaid);
await section('FIRST FILING', runFirstFiling);
await section('PAGING', runPaging);
await section('CALLS', printCallSummary);
await section('MANIFEST', writeManifest);

if (stopReason) exitCode = 2;
writeFileSync(join(OUT_DIR, 'run.log'), `${printed.join('\n')}\n`);
console.log(`\nrun log: ${join(OUT_DIR, 'run.log')}`);
process.exit(exitCode);
