/**
 * SEC EDGAR for the stocks view: the `submissions` projection (a company's
 * filing history, trimmed to what the universe rule, the refetch check and the
 * governance reader read, and cached), and `companyconcept` facts (finance-lease
 * balances, point-in-time share counts and one cover-page share count). The
 * `companyconcept` half is described at the end of this header.
 *
 * What the `submissions` projection does:
 *
 *   - Fetches `https://data.sec.gov/submissions/CIK{10 digits}.json`, then the
 *     older pages named in `filings.files` (`CIK{10 digits}-submissions-NNN.json`,
 *     parallel arrays like `filings.recent`). Every request takes a slot from
 *     the shared EDGAR limiter first (`acquireEdgarSlot`), the pages included.
 *   - Reads a 24-month window, or 60 months when `isUsIncorporation` says the
 *     company is not incorporated in the US (a blank state counts as foreign:
 *     the safe side). A page is read when its `filingTo` is on or after the
 *     window's start, newest first. "Today" is the New York date when the
 *     request arrives.
 *   - Reads a young CIK in full. When the CIK's first filing is within the last
 *     5 years every page is read, whatever the window: a company that
 *     redomiciled files its successor 8-K12B under a new CIK, at the start of
 *     that CIK's history, so a young CIK shows it at any age up to 5 years and
 *     an older one can't hold one from the last 5. A young CIK has few pages.
 *     A successor that reuses an existing registrant's CIK, which is rare, is
 *     missed outside the window (plan call).
 *   - The rows read are all of `recent`, plus the pages read. `recent` can
 *     reach back past the window, and the universe rule needs those rows (an
 *     8-K12B up to 5 years old, a 20-F or 40-F).
 *   - Keeps every 8-K row read (Phase 5's governance reader reads their items)
 *     and the newest row of each other form, newest first. A rule of the form
 *     "a form filed within N years" is answered by the newest row, and it keeps
 *     the cached value small: JPMorgan's `recent` alone is 4.65 MB, mostly 424B2
 *     and FWP rows.
 *   - `latestByForm` comes from every row read. An amendment (`/A`) never
 *     counts. A `10-KT`, the annual report for a transition period, counts as a
 *     `10-K` and keeps `form: '10-KT'`; `filings` holds the newest 10-K and the
 *     newest 10-KT as separate rows, so a caller can fall back to the plain one.
 *   - Reads only the CIK it is given. A company whose history moved to a new
 *     CIK (XOM) is not followed.
 *
 * The cache: Redis, `stocks:edgar:sub:v1:{cik}`, 1 hour, on `limiterRedis` (one
 * attempt, 1.5 s). The cached value is checked with Zod on read, and a copy
 * that holds another CIK is refused (its own log line, naming the CIK it
 * holds). A read error, a value that fails the check or a refused copy fetches
 * fresh, and a write error is logged at `warn` and dropped. There is no
 * in-memory copy (R1).
 *
 * Failures, each its own class:
 *
 *   - `EdgarNotConfiguredError` when `SEC_USER_AGENT` is unset or blank, thrown
 *     before the cache is read or anything is fetched. A setup fault, so it is
 *     not an `EdgarError`.
 *   - `EdgarHttpError` for a non-2xx answer (message `EDGAR ${status} ${path}`),
 *     `EdgarUnreachableError` for a timeout or a network failure,
 *     `EdgarPayloadError` for a body that is not the shape described above. All
 *     three extend `EdgarError`, so one catch covers them. None carries the
 *     agent string, and no response body is kept.
 *   - A CIK that is not 1 to 10 digits is a plain `Error` naming the value.
 *     `normalizeCik` gives the padded CIK or null instead, for a caller that
 *     holds a CIK from outside and wants null for a malformed one.
 *
 * There is no retry: a lookup is interactive and the limiter already spaces
 * requests. Each request has its own 10 s timer, started after its slot is
 * granted and covering the headers and the body. The pages are read one after
 * another, so the worst case for one lookup is (1 + pages) requests of 10 s
 * each, plus the wait for slots; a caller that needs a deadline (Task 24) sets
 * its own. A failed page fails the lookup and caches nothing: a projection
 * missing a page would look like a company with no such filing.
 *
 * `companyconcept` facts (`getFinanceLeaseFacts`, `getSharesOutstandingFacts`,
 * `getCoverShares`): one small request per tag,
 * `/api/xbrl/companyconcept/CIK{10 digits}/{taxonomy}/{tag}.json`, instead of
 * `companyfacts`, which is 3.9 to 8.2 MB a filer. Each goes through the same
 * `getJson`, so it takes a limiter slot, has its own 10 s timer and fails with
 * the same three error classes. The requests of one lookup run one after
 * another, and a failed one fails the lookup.
 *
 *   - A 404 means the CIK never reported the tag: an empty list (`null` for
 *     `getCoverShares`), never an error.
 *   - Only `units.USD` (lease and `Assets` tags) or `units.shares` is read. A
 *     fact is kept when its form is a 10-K, 10-KT or 10-Q or one of their `/A`
 *     amendments, and it has no `start` (a duration is not a balance). One fact
 *     is kept for each `end`: the one filed last, so a restated comparative
 *     replaces the first-filed value; on a tie in the filed date the later row
 *     of EDGAR's list wins. The list is ascending by `end`.
 *   - The cache is Redis, 7 days (`lease:v1:{cik}:{scope}`, `shares:v1:{cik}`),
 *     on `limiterRedis`. A copy is served as it is while it is under 24 h old,
 *     unless the caller's `newestFilingDate` (a day) is on or after the New
 *     York calendar date of the copy's `fetchedAt` (an instant): the filing may
 *     have landed after the fetch, and a filing dated the day of the fetch can
 *     not be told from one that landed before it. An older copy, or one a new
 *     filing outdates, is refetched. When that refetch fails with an
 *     `EdgarError`, the copy is served with its own `fetchedAt`, so a label can
 *     show its date. With no copy to serve the error is thrown. The read, write
 *     and invalid-value rules are the projection's; a lease copy is also
 *     refused for another scope or a missing tag, and its log line names the
 *     CIK and scope it holds. No in-memory copy (R1).
 *   - `fetchedAt` is read before the first request, the safe side: a filing
 *     that lands while the tags are read may be in some and not in others.
 *   - `getCoverShares` is not cached: it runs once, after a recent split. It
 *     returns the `dei` cover count of one filing, or null when EDGAR has none
 *     for it, or two different ones. The filing is matched on `accn` after
 *     `normalizeAccession` on both sides: EDGAR's data is dashed
 *     (`0000320193-26-000026`) and FMP's `source` path carries 18 digits, so
 *     the argument may be either. A value that is neither is a plain `Error`.
 */

import { z } from 'zod';

import { getETDateStr, getETToday } from '../../../src/utils/timezone.js';
import { optionalEnv } from '../env.js';
import logger from '../logger.js';
import { limiterRedis } from '../redis.js';
import { acquireEdgarSlot } from './edgar-rate.js';

/** Per request, not per lookup (plan Constants, "Lookup-path timeouts"). */
export const EDGAR_TIMEOUT_MS = 10_000;

const EDGAR_ORIGIN = 'https://data.sec.gov';
const CACHE_KEY_PREFIX = 'stocks:edgar:sub:v1:';
const CACHE_TTL_SECONDS = 3_600;
const US_WINDOW_MONTHS = 24;
const FOREIGN_WINDOW_MONTHS = 60;
/** A CIK whose first filing is this recent is read in full. */
const YOUNG_CIK_MONTHS = 60;

/**
 * EDGAR's codes for a US incorporation, 58 in all: the 50 states, `DC`, `X1`
 * (the page's "UNITED STATES" entry, in its "States" section) and the six
 * territories, which the page files under "Other Countries": `GU` Guam, `PR`
 * Puerto Rico, `VI` Virgin Islands (U.S.), `B5` American Samoa, `1V` Northern
 * Mariana Islands and `2J` United States Minor Outlying Islands. (`AS` and `MP`
 * are not EDGAR codes.) Source: SEC, "EDGAR State and Country Codes",
 * https://www.sec.gov/submit-filings/filer-support-resources/edgar-state-country-codes
 * (last reviewed or updated June 5, 2024; checked 2026-12-20). Anything else,
 * a foreign code or a blank, is not a US incorporation.
 */
const US_INCORPORATION_CODES: ReadonlySet<string> = new Set([
  'AL',
  'AK',
  'AZ',
  'AR',
  'CA',
  'CO',
  'CT',
  'DE',
  'FL',
  'GA',
  'HI',
  'ID',
  'IL',
  'IN',
  'IA',
  'KS',
  'KY',
  'LA',
  'ME',
  'MD',
  'MA',
  'MI',
  'MN',
  'MS',
  'MO',
  'MT',
  'NE',
  'NV',
  'NH',
  'NJ',
  'NM',
  'NY',
  'NC',
  'ND',
  'OH',
  'OK',
  'OR',
  'PA',
  'RI',
  'SC',
  'SD',
  'TN',
  'TX',
  'UT',
  'VT',
  'VA',
  'WA',
  'WV',
  'WI',
  'WY',
  // The District of Columbia, and "United States" itself.
  'DC',
  'X1',
  // The territories.
  'GU',
  'PR',
  'VI',
  'B5',
  '1V',
  '2J',
]);

/** `SEC_USER_AGENT` is not set. A setup fault, so not an `EdgarError`. */
export class EdgarNotConfiguredError extends Error {
  constructor() {
    super('EDGAR not configured: SEC_USER_AGENT is not set');
    this.name = 'EdgarNotConfiguredError';
  }
}

/**
 * Every failure of an EDGAR request: an HTTP status, a malformed body, a
 * timeout, a network error. `path` is the request path; no message or property
 * carries the agent string or a response body.
 */
export class EdgarError extends Error {
  readonly path: string;

  constructor(message: string, path: string) {
    super(message);
    this.name = 'EdgarError';
    this.path = path;
  }
}

/** A non-2xx answer. The message is `EDGAR ${status} ${path}`; EDGAR's own body is dropped. */
export class EdgarHttpError extends EdgarError {
  readonly status: number;

  constructor(status: number, path: string) {
    super(`EDGAR ${status} ${path}`, path);
    this.name = 'EdgarHttpError';
    this.status = status;
  }
}

/** The most issues an `EdgarPayloadError` message lists; the rest stay on `issues`. */
const MESSAGE_ISSUES = 3;

/** A body that isn't the shape EDGAR documents. `issues` names each bad field. */
export class EdgarPayloadError extends EdgarError {
  readonly issues: string[];

  constructor(path: string, issues: string[]) {
    const shown = issues.slice(0, MESSAGE_ISSUES).join('; ');
    const more =
      issues.length > MESSAGE_ISSUES
        ? ` (+${issues.length - MESSAGE_ISSUES} more)`
        : '';
    super(`EDGAR bad payload ${path}: ${shown}${more}`, path);
    this.name = 'EdgarPayloadError';
    this.issues = issues;
  }
}

/** No answer: the 10 s timeout ran out, or the connection failed. */
export class EdgarUnreachableError extends EdgarError {
  readonly reason: 'timeout' | 'network';

  constructor(reason: 'timeout' | 'network', path: string) {
    super(`EDGAR ${reason} ${path}`, path);
    this.name = 'EdgarUnreachableError';
    this.reason = reason;
  }
}

export interface FilingRow {
  form: string;
  filingDate: string;
  reportDate: string | null;
  accession: string;
  items: string[];
  primaryDocument: string;
  acceptanceDateTime: string;
}

/** The forms `latestByForm` reports. The type, the lookup below and the cache schema all derive from this one list. */
const WATCHED_FORMS = ['10-K', '10-Q', 'DEF 14A', '20-F', '40-F'] as const;

export type WatchedForm = (typeof WATCHED_FORMS)[number];

export interface SubmissionsProjection {
  cik: string;
  name: string;
  sic: string | null;
  sicDescription: string | null;
  stateOfIncorporation: string | null;
  exchanges: string[];
  tickers: string[];
  windowMonths: 24 | 60;
  filings: FilingRow[];
  /** The CIK's first filing: the oldest `filingFrom` in `filings.files`, else the oldest `recent` row. */
  firstFilingDate: string | null;
  latestByForm: Partial<Record<WatchedForm, FilingRow>>;
  fetchedAt: string;
}

/**
 * The form a filing counts as for `latestByForm`: each watched form counts as
 * itself and a `10-KT` counts as a `10-K`. Any other form, an amendment
 * included, counts for none.
 */
const WATCHED_FORM_OF: ReadonlyMap<string, WatchedForm> = new Map<
  string,
  WatchedForm
>([
  ...WATCHED_FORMS.map((form): [string, WatchedForm] => [form, form]),
  ['10-KT', '10-K'],
]);

const DateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** `filings.recent`, and the top level of an older page: parallel arrays, one entry a filing. */
const ColumnsSchema = z
  .object({
    accessionNumber: z.array(z.string()),
    filingDate: z.array(DateString),
    reportDate: z.array(z.string()),
    acceptanceDateTime: z.array(z.string()),
    form: z.array(z.string()),
    items: z.array(z.string()),
    primaryDocument: z.array(z.string()),
  })
  .refine(
    (columns) =>
      [
        columns.filingDate,
        columns.reportDate,
        columns.acceptanceDateTime,
        columns.form,
        columns.items,
        columns.primaryDocument,
      ].every((column) => column.length === columns.accessionNumber.length),
    'the columns differ in length',
  );
type Columns = z.infer<typeof ColumnsSchema>;

/** A page name is joined onto `/submissions/`, so it can hold no `/`. */
const PageNameSchema = z.string().regex(/^[\w.-]+\.json$/);

const SubmissionsSchema = z.object({
  name: z.string(),
  sic: z.string().nullish(),
  sicDescription: z.string().nullish(),
  stateOfIncorporation: z.string().nullish(),
  tickers: z.array(z.string().nullable()),
  exchanges: z.array(z.string().nullable()),
  filings: z.object({
    recent: ColumnsSchema,
    files: z.array(
      z.object({
        name: PageNameSchema,
        filingFrom: DateString,
        filingTo: DateString,
      }),
    ),
  }),
});

const FilingRowSchema = z.object({
  form: z.string(),
  filingDate: DateString,
  reportDate: z.string().nullable(),
  accession: z.string(),
  items: z.array(z.string()),
  primaryDocument: z.string(),
  acceptanceDateTime: z.string(),
});

/** What the cache may hold: the projection, field for field. */
const ProjectionSchema: z.ZodType<SubmissionsProjection> = z.object({
  cik: z.string().regex(/^\d{10}$/),
  name: z.string(),
  sic: z.string().nullable(),
  sicDescription: z.string().nullable(),
  stateOfIncorporation: z.string().nullable(),
  exchanges: z.array(z.string()),
  tickers: z.array(z.string()),
  windowMonths: z.union([z.literal(24), z.literal(60)]),
  filings: z.array(FilingRowSchema),
  firstFilingDate: DateString.nullable(),
  latestByForm: z.partialRecord(z.enum(WATCHED_FORMS), FilingRowSchema),
  fetchedAt: z.string(),
});

/**
 * Whether an EDGAR state-of-incorporation code is a US one (a state, `DC`,
 * `X1` or a territory; 58 codes). A foreign code, a blank or null is not.
 */
export function isUsIncorporation(code: string | null): boolean {
  return code !== null && US_INCORPORATION_CODES.has(code);
}

/**
 * The CIK as the ten digits EDGAR's URLs use, or null for anything but 1 to 10
 * digits (nothing is trimmed). For a caller that holds a CIK from outside, such
 * as FMP's, and wants null for a malformed one rather than a throw.
 */
export function normalizeCik(cik: string): string | null {
  return /^\d{1,10}$/.test(cik) ? cik.padStart(10, '0') : null;
}

/** `normalizeCik`, or a plain `Error` naming the value. */
function padCik(cik: string): string {
  const padded = normalizeCik(cik);
  if (padded === null) {
    throw new Error(
      `Invalid CIK ${JSON.stringify(cik).slice(0, 60)}: expected 1 to 10 digits`,
    );
  }
  return padded;
}

/**
 * An accession number in the dashed form EDGAR's own data uses
 * (`0000320193-26-000026`), from either that form or the 18-digit one FMP's
 * `source` path carries (`000032019326000026`). Null for anything else; nothing
 * is trimmed. Compare accession numbers only after this: a dashed and an
 * undashed one never match as strings.
 */
export function normalizeAccession(accession: string): string | null {
  if (/^\d{10}-\d{2}-\d{6}$/.test(accession)) return accession;
  if (/^\d{18}$/.test(accession)) {
    return `${accession.slice(0, 10)}-${accession.slice(10, 12)}-${accession.slice(12)}`;
  }
  return null;
}

function requireUserAgent(): string {
  const agent = optionalEnv('SEC_USER_AGENT')?.trim();
  if (!agent) throw new EdgarNotConfiguredError();
  return agent;
}

/** `date` (YYYY-MM-DD) less `months`, held to the month's last day (2028-02-29 less 24 months is 2026-02-28). */
function monthsBefore(date: string, months: number): string {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  const total = year * 12 + (month - 1) - months;
  const targetYear = Math.floor(total / 12);
  const targetMonth = total - targetYear * 12;
  const lastDay = new Date(
    Date.UTC(targetYear, targetMonth + 1, 0),
  ).getUTCDate();
  const pad = (n: number, width: number): string =>
    String(n).padStart(width, '0');
  return `${pad(targetYear, 4)}-${pad(targetMonth + 1, 2)}-${pad(Math.min(day, lastDay), 2)}`;
}

/** Negative when A is older than B: by filing date, then by acceptance time. */
function compareNewness(
  aDate: string,
  aAccepted: string,
  bDate: string,
  bAccepted: string,
): number {
  if (aDate !== bDate) return aDate < bDate ? -1 : 1;
  if (aAccepted !== bAccepted) return aAccepted < bAccepted ? -1 : 1;
  return 0;
}

function parseBody<T>(schema: z.ZodType<T>, body: unknown, path: string): T {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  throw new EdgarPayloadError(
    path,
    parsed.error.issues.map(
      (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
    ),
  );
}

/**
 * One GET of `path` on data.sec.gov, as parsed JSON. It takes its slot first;
 * the 10 s timer starts after that and is a plain `setTimeout`, always
 * cleared, so nothing outlives the call.
 */
async function getJson(path: string, userAgent: string): Promise<unknown> {
  await acquireEdgarSlot();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, EDGAR_TIMEOUT_MS);
  const unreachable = (): EdgarUnreachableError =>
    new EdgarUnreachableError(timedOut ? 'timeout' : 'network', path);

  try {
    let res: Response;
    try {
      res = await fetch(`${EDGAR_ORIGIN}${path}`, {
        headers: { 'User-Agent': userAgent, 'Accept-Encoding': 'gzip' },
        signal: controller.signal,
      });
    } catch {
      throw unreachable();
    }
    if (!res.ok) {
      // Let go of the connection without reading the body, and don't wait for
      // the cancel: a stalled one would hold the call past its timer.
      res.body?.cancel().catch(() => undefined);
      throw new EdgarHttpError(res.status, path);
    }
    let text: string;
    try {
      text = await res.text();
    } catch {
      throw unreachable();
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new EdgarPayloadError(path, ['body is not JSON']);
    }
  } finally {
    clearTimeout(timer);
  }
}

/** The rows kept so far: every 8-K, and the newest row of each other form. */
interface Kept {
  eightKs: FilingRow[];
  newestByForm: Map<string, FilingRow>;
}

/**
 * Fold one block of rows into `kept`. A row that can't be kept is never built
 * into an object: a large filer's `recent` holds tens of thousands of them.
 */
function keepRows(columns: Columns, kept: Kept): void {
  for (const [i, form] of columns.form.entries()) {
    const filingDate = columns.filingDate[i]!;
    const acceptanceDateTime = columns.acceptanceDateTime[i]!;
    const isEightK = form === '8-K';
    if (!isEightK) {
      const current = kept.newestByForm.get(form);
      if (
        current &&
        compareNewness(
          filingDate,
          acceptanceDateTime,
          current.filingDate,
          current.acceptanceDateTime,
        ) <= 0
      ) {
        continue;
      }
    }
    const row: FilingRow = {
      form,
      filingDate,
      reportDate: columns.reportDate[i] || null,
      accession: columns.accessionNumber[i]!,
      items: columns.items[i]!.split(',')
        .map((item) => item.trim())
        .filter(Boolean),
      primaryDocument: columns.primaryDocument[i]!,
      acceptanceDateTime,
    };
    if (isEightK) kept.eightKs.push(row);
    else kept.newestByForm.set(form, row);
  }
}

function latestWatched(
  rows: FilingRow[],
): Partial<Record<WatchedForm, FilingRow>> {
  const latest: Partial<Record<WatchedForm, FilingRow>> = {};
  for (const row of rows) {
    const watched = WATCHED_FORM_OF.get(row.form);
    if (!watched) continue;
    const current = latest[watched];
    if (
      !current ||
      compareNewness(
        row.filingDate,
        row.acceptanceDateTime,
        current.filingDate,
        current.acceptanceDateTime,
      ) > 0
    ) {
      latest[watched] = row;
    }
  }
  return latest;
}

/** The earliest of `dates` (YYYY-MM-DD), or null for none. */
function earliest(dates: readonly string[]): string | null {
  let first: string | null = null;
  for (const date of dates) {
    if (first === null || date < first) first = date;
  }
  return first;
}

async function fetchProjection(
  cik: string,
  userAgent: string,
): Promise<SubmissionsProjection> {
  const today = getETToday();
  const mainPath = `/submissions/CIK${cik}.json`;
  const main = parseBody(
    SubmissionsSchema,
    await getJson(mainPath, userAgent),
    mainPath,
  );

  const stateOfIncorporation = main.stateOfIncorporation?.trim() || null;
  const windowMonths = isUsIncorporation(stateOfIncorporation)
    ? US_WINDOW_MONTHS
    : FOREIGN_WINDOW_MONTHS;
  const windowStart = monthsBefore(today, windowMonths);

  const { recent, files } = main.filings;
  const firstFilingDate =
    files.length > 0
      ? earliest(files.map((file) => file.filingFrom))
      : earliest(recent.filingDate);
  const readInFull =
    firstFilingDate !== null &&
    firstFilingDate >= monthsBefore(today, YOUNG_CIK_MONTHS);

  const kept: Kept = { eightKs: [], newestByForm: new Map() };
  keepRows(recent, kept);
  const pages = files
    .filter((file) => readInFull || file.filingTo >= windowStart)
    .sort((a, b) => b.filingTo.localeCompare(a.filingTo));
  for (const file of pages) {
    // One after another, newest first: the limiter spaces the requests anyway,
    // and a failed page ends the lookup.
    const pagePath = `/submissions/${file.name}`;
    keepRows(
      parseBody(ColumnsSchema, await getJson(pagePath, userAgent), pagePath),
      kept,
    );
  }

  const filings = [...kept.eightKs, ...kept.newestByForm.values()].sort(
    (a, b) =>
      compareNewness(
        b.filingDate,
        b.acceptanceDateTime,
        a.filingDate,
        a.acceptanceDateTime,
      ),
  );
  return {
    cik,
    name: main.name,
    sic: main.sic || null,
    sicDescription: main.sicDescription || null,
    stateOfIncorporation,
    exchanges: main.exchanges.filter((e): e is string => e !== null),
    tickers: main.tickers.filter((t): t is string => t !== null),
    windowMonths,
    filings,
    firstFilingDate,
    latestByForm: latestWatched(filings),
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * Why a well-formed cached value is not the one asked for, and what it
 * identifies: its `cik`, and its `scope` for a lease copy. Logged as it is.
 */
interface CacheRefusal {
  reason: 'another CIK' | 'another scope' | 'a tag is missing';
  cik: string;
  scope?: 'full' | 'recent';
}

/** A refusal when `cached` holds a CIK other than `padded`, else null. */
function otherCik(
  cached: { cik: string },
  padded: string,
): CacheRefusal | null {
  return cached.cik === padded
    ? null
    : { reason: 'another CIK', cik: cached.cik };
}

/**
 * The cached value at `key`, or null on a miss, a Redis error, a value that
 * fails `schema` or one that `refusal` refuses (it holds another CIK, say).
 * `label` names the cache in the log lines; a schema failure and a refusal each
 * have their own line.
 */
async function readCache<T>(
  key: string,
  schema: z.ZodType<T>,
  label: string,
  refusal: (value: T) => CacheRefusal | null = () => null,
): Promise<T | null> {
  let cached: unknown;
  try {
    cached = await limiterRedis.get<unknown>(key);
  } catch (err) {
    logger.warn({ err, key }, `edgar ${label} cache: read failed; fetching`);
    return null;
  }
  if (cached == null) return null;
  const parsed = schema.safeParse(cached);
  if (!parsed.success) {
    logger.warn(
      { key, issues: parsed.error.issues.slice(0, 3) },
      `edgar ${label} cache: unusable value; fetching`,
    );
    return null;
  }
  const refused = refusal(parsed.data);
  if (refused) {
    logger.warn(
      { key, ...refused },
      `edgar ${label} cache: holds a copy that is not the one asked for; fetching`,
    );
    return null;
  }
  return parsed.data;
}

/** Keep `value` for the other instances. A failure is logged and dropped: the caller has its copy. */
async function writeCache(
  key: string,
  value: unknown,
  ttlSeconds: number,
  label: string,
): Promise<void> {
  try {
    await limiterRedis.set(key, value, { ex: ttlSeconds });
  } catch (err) {
    logger.warn(
      { err, key },
      `edgar ${label} cache: write failed; the next lookup will fetch`,
    );
  }
}

/**
 * The `submissions` projection for one CIK (1 to 10 digits, padded to ten): from
 * the Redis copy when there is a good one, else fetched and cached. See the
 * header for the window, the rows kept and the failures.
 */
export async function getSubmissionsProjection(
  cik: string,
): Promise<SubmissionsProjection> {
  const padded = padCik(cik);
  const userAgent = requireUserAgent();
  const key = `${CACHE_KEY_PREFIX}${padded}`;
  const cached = await readCache(
    key,
    ProjectionSchema,
    'submissions',
    (value) => otherCik(value, padded),
  );
  if (cached) return cached;
  const projection = await fetchProjection(padded, userAgent);
  await writeCache(key, projection, CACHE_TTL_SECONDS, 'submissions');
  return projection;
}

// ── companyconcept facts ─────────────────────────────────────────────────────

/** The finance-lease tags since ASC 842 (2019). */
export const LEASE_TAGS_ASC842 = [
  'FinanceLeaseLiability',
  'FinanceLeaseLiabilityCurrent',
  'FinanceLeaseLiabilityNoncurrent',
] as const;
/** The tags before ASC 842. Task 6a confirms the names on WMT. */
export const LEASE_TAGS_PRE842 = [
  'CapitalLeaseObligations',
  'CapitalLeaseObligationsCurrent',
  'CapitalLeaseObligationsNoncurrent',
] as const;
/** Marks which period ends EDGAR has a balance sheet for. */
export const BALANCE_SHEET_TAG = 'Assets';
export const SHARES_TAG = 'CommonStockSharesOutstanding';
/** The `dei` cover-page count, one per filing. */
const COVER_SHARES_TAG = 'EntityCommonStockSharesOutstanding';

export interface ConceptFact {
  end: string;
  value: number;
  form: string;
  filed: string;
}

export interface FinanceLeaseFacts {
  cik: string;
  scope: 'full' | 'recent';
  /** One fact per end, ascending; a tag the CIK never reported is `[]`. */
  byTag: Record<string, ConceptFact[]>;
  /** The end dates of the CIK's `Assets` facts, ascending. */
  balanceSheetEnds: string[];
  fetchedAt: string;
}

export interface SharesOutstandingFacts {
  cik: string;
  /** One per end, ascending; `[]` when the CIK has no all-class fact. */
  facts: ConceptFact[];
  fetchedAt: string;
}

/** The forms whose facts count: the periodic reports and their amendments. */
const FACT_FORMS: ReadonlySet<string> = new Set([
  '10-K',
  '10-K/A',
  '10-KT',
  '10-KT/A',
  '10-Q',
  '10-Q/A',
]);

const LEASE_KEY_PREFIX = 'stocks:edgar:lease:v1:';
const SHARES_KEY_PREFIX = 'stocks:edgar:shares:v1:';
/** Kept a week, so a copy can stand in for a refetch that fails. */
const FACTS_CACHE_TTL_SECONDS = 604_800;
/** A copy this young is served without a refetch. */
const FACTS_FRESH_MS = 24 * 3_600_000;

/** One `units` row of a `companyconcept` body. Instant facts have no `start`. */
const ConceptRowSchema = z.object({
  start: z.string().nullish(),
  end: DateString,
  val: z.number(),
  accn: z.string(),
  form: z.string(),
  filed: DateString,
});
type ConceptRow = z.infer<typeof ConceptRowSchema>;

/** A `companyconcept` body, down to the two units this client reads. */
const ConceptBodySchema = z.object({
  units: z.object({
    USD: z.array(ConceptRowSchema).optional(),
    shares: z.array(ConceptRowSchema).optional(),
  }),
});

const ConceptFactSchema: z.ZodType<ConceptFact> = z.object({
  end: DateString,
  value: z.number(),
  form: z.string(),
  filed: DateString,
});

const CikSchema = z.string().regex(/^\d{10}$/);

/** What the cache may hold: the lease facts, field for field. */
const LeaseFactsSchema: z.ZodType<FinanceLeaseFacts> = z.object({
  cik: CikSchema,
  scope: z.enum(['full', 'recent']),
  byTag: z.record(z.string(), z.array(ConceptFactSchema)),
  balanceSheetEnds: z.array(DateString),
  fetchedAt: z.iso.datetime(),
});

/** What the cache may hold: the share counts, field for field. */
const SharesFactsSchema: z.ZodType<SharesOutstandingFacts> = z.object({
  cik: CikSchema,
  facts: z.array(ConceptFactSchema),
  fetchedAt: z.iso.datetime(),
});

/**
 * One `companyconcept` request: the rows of `tag` under `unit`. A 404 (the CIK
 * never reported the tag) and a tag with no such unit are both no rows.
 */
async function fetchConceptRows(
  cik: string,
  taxonomy: 'us-gaap' | 'dei',
  tag: string,
  unit: 'USD' | 'shares',
  userAgent: string,
): Promise<ConceptRow[]> {
  const path = `/api/xbrl/companyconcept/CIK${cik}/${taxonomy}/${tag}.json`;
  let body: unknown;
  try {
    body = await getJson(path, userAgent);
  } catch (err) {
    if (err instanceof EdgarHttpError && err.status === 404) return [];
    throw err;
  }
  return parseBody(ConceptBodySchema, body, path).units[unit] ?? [];
}

/**
 * The balances of one tag: the facts of a periodic report with no `start`, one
 * for each `end` (the one filed last), ascending by `end`.
 */
function projectFacts(rows: readonly ConceptRow[]): ConceptFact[] {
  const lastFiled = new Map<string, ConceptFact>();
  for (const row of rows) {
    if (row.start != null || !FACT_FORMS.has(row.form)) continue;
    const current = lastFiled.get(row.end);
    if (current && row.filed < current.filed) continue;
    lastFiled.set(row.end, {
      end: row.end,
      value: row.val,
      form: row.form,
      filed: row.filed,
    });
  }
  return [...lastFiled.values()].sort((a, b) => a.end.localeCompare(b.end));
}

/** A `newestFilingDate` must be a day: it decides whether a copy is served. */
function requireFilingDate(newestFilingDate: string | undefined): void {
  if (
    newestFilingDate !== undefined &&
    !DateString.safeParse(newestFilingDate).success
  ) {
    throw new Error(
      `Invalid newestFilingDate ${JSON.stringify(newestFilingDate).slice(0, 60)}: expected YYYY-MM-DD`,
    );
  }
}

/**
 * Whether a copy fetched at `fetchedAt` can be served: under 24 h old, and no
 * filing dated on or after the New York day it was fetched on. `filingDate` is
 * a day and `fetchedAt` an instant, so a filing dated that day may have landed
 * after the fetch.
 */
function isFresh(
  fetchedAt: string,
  newestFilingDate: string | undefined,
): boolean {
  // `fetchedAt` has passed the cache schema (an ISO instant), so it parses.
  const fetched = Date.parse(fetchedAt);
  if (Date.now() - fetched >= FACTS_FRESH_MS) return false;
  return (
    newestFilingDate === undefined ||
    newestFilingDate < getETDateStr(new Date(fetched))
  );
}

interface FactsCache<T> {
  key: string;
  /** Names the cache in log lines. */
  label: string;
  schema: z.ZodType<T>;
  /** Refuses a well-formed copy that is not the one asked for: why, and what it holds. Null accepts it. */
  refusal: (value: T) => CacheRefusal | null;
}

/**
 * `fetchFresh`'s result through the Redis copy described in the header: serve a
 * fresh copy, else fetch and keep the result, and fall back on the older copy
 * when EDGAR fails the fetch.
 */
async function cachedFacts<T extends { fetchedAt: string }>(
  cache: FactsCache<T>,
  newestFilingDate: string | undefined,
  fetchFresh: () => Promise<T>,
): Promise<T> {
  const cached = await readCache(
    cache.key,
    cache.schema,
    cache.label,
    cache.refusal,
  );
  if (cached && isFresh(cached.fetchedAt, newestFilingDate)) return cached;
  let fresh: T;
  try {
    fresh = await fetchFresh();
  } catch (err) {
    if (!cached || !(err instanceof EdgarError)) throw err;
    logger.warn(
      { err, key: cache.key, fetchedAt: cached.fetchedAt },
      `edgar ${cache.label} cache: refetch failed; serving the older copy`,
    );
    return cached;
  }
  await writeCache(cache.key, fresh, FACTS_CACHE_TTL_SECONDS, cache.label);
  return fresh;
}

async function fetchLeaseFacts(
  cik: string,
  scope: 'full' | 'recent',
  tags: readonly string[],
  userAgent: string,
): Promise<FinanceLeaseFacts> {
  // Read before the first request, so the copy counts as older, not newer.
  const fetchedAt = new Date().toISOString();
  const byTag: Record<string, ConceptFact[]> = {};
  for (const tag of tags) {
    byTag[tag] = projectFacts(
      await fetchConceptRows(cik, 'us-gaap', tag, 'USD', userAgent),
    );
  }
  const assets = projectFacts(
    await fetchConceptRows(cik, 'us-gaap', BALANCE_SHEET_TAG, 'USD', userAgent),
  );
  return {
    cik,
    scope,
    byTag,
    balanceSheetEnds: assets.map((fact) => fact.end),
    fetchedAt,
  };
}

/**
 * The finance-lease balances of one CIK, from EDGAR's `companyconcept`: the six
 * lease tags and `Assets` for `full` (the subject, whose history reaches back
 * before ASC 842), the three ASC 842 tags and `Assets` for `recent` (a peer,
 * ranked on its latest quarter). `newestFilingDate` is the newest 10-Q, 10-K or
 * 10-KT filing date in the submissions projection: a copy fetched before that
 * day ended is refetched. See the header for the facts kept, the cache and the
 * failures.
 */
export async function getFinanceLeaseFacts(
  cik: string,
  scope: 'full' | 'recent',
  newestFilingDate?: string,
): Promise<FinanceLeaseFacts> {
  const padded = padCik(cik);
  requireFilingDate(newestFilingDate);
  const userAgent = requireUserAgent();
  const tags: readonly string[] =
    scope === 'full'
      ? [...LEASE_TAGS_ASC842, ...LEASE_TAGS_PRE842]
      : LEASE_TAGS_ASC842;
  return cachedFacts(
    {
      key: `${LEASE_KEY_PREFIX}${padded}:${scope}`,
      label: 'lease facts',
      schema: LeaseFactsSchema,
      refusal: (value) => {
        const held = { cik: value.cik, scope: value.scope };
        if (value.cik !== padded) return { reason: 'another CIK', ...held };
        if (value.scope !== scope) return { reason: 'another scope', ...held };
        return tags.every((tag) => Array.isArray(value.byTag[tag]))
          ? null
          : { reason: 'a tag is missing', ...held };
      },
    },
    newestFilingDate,
    () => fetchLeaseFacts(padded, scope, tags, userAgent),
  );
}

/**
 * The all-class share counts of one CIK at each period end, from `companyconcept`
 * (`CommonStockSharesOutstanding`): B2's point-in-time counts, for the subject
 * only. Each fact keeps its `filed` date, which Task 13c's split rule reads. A
 * filer that tags shares only per class has none: `facts` is `[]`. Same cache
 * and failures as `getFinanceLeaseFacts`.
 */
export async function getSharesOutstandingFacts(
  cik: string,
  newestFilingDate?: string,
): Promise<SharesOutstandingFacts> {
  const padded = padCik(cik);
  requireFilingDate(newestFilingDate);
  const userAgent = requireUserAgent();
  return cachedFacts(
    {
      key: `${SHARES_KEY_PREFIX}${padded}`,
      label: 'share counts',
      schema: SharesFactsSchema,
      refusal: (value) => otherCik(value, padded),
    },
    newestFilingDate,
    async () => {
      const fetchedAt = new Date().toISOString();
      const rows = await fetchConceptRows(
        padded,
        'us-gaap',
        SHARES_TAG,
        'shares',
        userAgent,
      );
      return { cik: padded, facts: projectFacts(rows), fetchedAt };
    },
  );
}

/**
 * The cover-page share count (`dei:EntityCommonStockSharesOutstanding`) of the
 * one filing `accession` names, for Task 24's split check; not cached.
 * `accession` is the dashed form or the 18-digit one (`normalizeAccession`); a
 * value that is neither is a plain `Error` naming it, before any request. Null
 * when EDGAR has none for it (a 404, or a multi-class filer, which tags the
 * count per class and so has no all-class fact), or has two different ones.
 */
export async function getCoverShares(
  cik: string,
  accession: string,
): Promise<{ count: number; end: string } | null> {
  const padded = padCik(cik);
  const wanted = normalizeAccession(accession);
  if (wanted === null) {
    throw new Error(
      `Invalid accession ${JSON.stringify(accession).slice(0, 60)}: expected 0000000000-00-000000 or 18 digits`,
    );
  }
  const userAgent = requireUserAgent();
  const rows = await fetchConceptRows(
    padded,
    'dei',
    COVER_SHARES_TAG,
    'shares',
    userAgent,
  );
  const matches = rows.filter((row) => normalizeAccession(row.accn) === wanted);
  const first = matches[0];
  if (!first) return null;
  if (matches.some((row) => row.val !== first.val || row.end !== first.end)) {
    return null;
  }
  return { count: first.val, end: first.end };
}
