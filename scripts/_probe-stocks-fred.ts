/**
 * Phase 0 probe for the Stocks view: what FRED returns for DGS10 with the
 * owner's API key (the JSON API) and without it (the public fredgraph.csv).
 *
 * Plain `fetch` only. It imports nothing from api/ and touches no database or
 * store: its only writes are files under docs/tmp/stocks-research/probe-out/fred/
 * (gitignored). FRED calls are free, so every run calls the network and
 * overwrites the saved raw responses.
 *
 * It answers four questions for Phase 1 (`api/_lib/stocks/rates.ts`):
 *   1. What do the first and last rows look like, keyed and keyless?
 *   2. How does a holiday (no observation) appear in each form?
 *   3. Which query parameter sets the start date keyless? `cosd` is the
 *      documented one; `observation_start` is tried as a control, because a
 *      parameter FRED ignores returns the full history without an error.
 *   4. What does each form call its date column and its top-level fields?
 *
 * Never prints the key: every URL shows `api_key=[redacted]`, and every line
 * and saved file passes through redact().
 *
 * Run from the repo root:
 *   npx tsx scripts/_probe-stocks-fred.ts
 * Exit code: 0 clean, 1 a request failed or its body did not parse.
 */
import { config } from 'dotenv';
import { mkdirSync, writeFileSync } from 'node:fs';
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
  'fred',
);
mkdirSync(OUT_DIR, { recursive: true });

const SERIES = 'DGS10';
/** A date well inside the series, so "the start date was honored" is visible. */
const START = '2024-01-01';
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_MISSING_SHOWN = 4;

const apiKey = process.env.FRED_API_KEY;

// ── Output: every line is redacted, echoed and kept for run.log ───────────────

const QUERY_SECRET = /\b(api_key|apikey|token)=[^&\s"']+/gi;

function redact(text: string): string {
  let out = text;
  const value = process.env.FRED_API_KEY;
  if (value && value.length >= 8) out = out.split(value).join('[redacted]');
  return out.replace(QUERY_SECRET, '$1=[redacted]');
}

const printed: string[] = [];
function log(line = ''): void {
  const safe = redact(line);
  printed.push(safe);
  console.log(safe);
}

function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.length > 300 ? `${text.slice(0, 300)}...` : text;
}

// ── The requests ──────────────────────────────────────────────────────────────

interface Spec {
  name: string;
  /** What this request tests, printed beside it. */
  purpose: string;
  /** The URL with `api_key=[redacted]` where the key goes. */
  shown: string;
  keyed: boolean;
  /** The start date the request asks for, else null (full history). */
  asksStart: string | null;
}

const JSON_BASE = 'https://api.stlouisfed.org/fred/series/observations';
const CSV_BASE = 'https://fred.stlouisfed.org/graph/fredgraph.csv';

const SPECS: readonly Spec[] = [
  {
    name: 'keyed-full',
    purpose: 'JSON API, full history',
    shown: `${JSON_BASE}?series_id=${SERIES}&file_type=json&api_key=[redacted]`,
    keyed: true,
    asksStart: null,
  },
  {
    name: 'keyed-start',
    purpose: 'JSON API, observation_start',
    shown: `${JSON_BASE}?series_id=${SERIES}&file_type=json&observation_start=${START}&api_key=[redacted]`,
    keyed: true,
    asksStart: START,
  },
  {
    name: 'keyless-full',
    purpose: 'fredgraph.csv, full history',
    shown: `${CSV_BASE}?id=${SERIES}`,
    keyed: false,
    asksStart: null,
  },
  {
    name: 'keyless-cosd',
    purpose: 'fredgraph.csv, cosd (documented start-date parameter)',
    shown: `${CSV_BASE}?id=${SERIES}&cosd=${START}`,
    keyed: false,
    asksStart: START,
  },
  {
    name: 'keyless-observation_start',
    purpose: 'fredgraph.csv, observation_start (control: the keyed name)',
    shown: `${CSV_BASE}?id=${SERIES}&observation_start=${START}`,
    keyed: false,
    asksStart: START,
  },
];

interface Fetched {
  status: number;
  contentType: string;
  latencyMs: number;
  text: string;
}

async function get(spec: Spec): Promise<Fetched> {
  const url = spec.keyed
    ? spec.shown.replace('api_key=[redacted]', `api_key=${apiKey ?? ''}`)
    : spec.shown;
  const started = Date.now();
  const res = await fetch(url, {
    headers: { Accept: spec.keyed ? 'application/json' : 'text/csv' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();
  return {
    status: res.status,
    contentType: res.headers.get('content-type') ?? 'none',
    latencyMs: Date.now() - started,
    text,
  };
}

// ── Parsing ───────────────────────────────────────────────────────────────────

/** One observation as the wire sends it: the date and the value text, untouched. */
interface Obs {
  date: string;
  raw: string;
  /** The row as it arrived (a JSON object or a CSV line). */
  line: string;
}

interface Parsed {
  /** The JSON top-level keys other than `observations`, or the CSV header line. */
  meta: string;
  rows: Obs[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseJson(text: string): Parsed {
  const body: unknown = JSON.parse(text);
  if (!isRecord(body) || !Array.isArray(body.observations)) {
    throw new Error('JSON body has no observations array');
  }
  const meta = Object.entries(body)
    .filter(([key]) => key !== 'observations')
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(' ');
  const rows: Obs[] = [];
  for (const item of body.observations) {
    if (!isRecord(item)) throw new Error('an observation is not an object');
    rows.push({
      date: String(item.date),
      raw: String(item.value),
      line: JSON.stringify(item),
    });
  }
  return { meta: `top-level: ${meta}`, rows };
}

function parseCsv(text: string): Parsed {
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  const header = lines[0];
  if (header === undefined || !/^[A-Za-z_]+,/.test(header)) {
    throw new Error(`CSV header not recognised: ${header ?? 'empty body'}`);
  }
  const rows: Obs[] = lines.slice(1).map((line) => {
    const comma = line.indexOf(',');
    return {
      date: line.slice(0, comma),
      raw: line.slice(comma + 1),
      line,
    };
  });
  return { meta: `header line: ${header}`, rows };
}

/** A value FRED sends for a day with no observation: "." (JSON) or "" or "." (CSV). */
const isMissing = (raw: string): boolean => raw === '.' || raw.trim() === '';

// ── Reporting ─────────────────────────────────────────────────────────────────

let failures = 0;

function describe(spec: Spec, fetched: Fetched, parsed: Parsed): void {
  const { rows } = parsed;
  const first = rows[0];
  const last = rows.at(-1);
  const valid = rows.filter((r) => !isMissing(r.raw));
  const missing = rows.filter((r) => isMissing(r.raw));
  log(
    `   status ${fetched.status}, ${fetched.contentType}, ${fetched.latencyMs} ms, ${fetched.text.length} chars`,
  );
  log(`   ${parsed.meta}`);
  log(`   rows: ${rows.length} (${valid.length} with a value)`);
  log(`   first row: ${first ? first.line : 'none'}`);
  log(`   last row:  ${last ? last.line : 'none'}`);
  log(
    `   last row with a value: ${valid.at(-1)?.line ?? 'none'}; first row with a value: ${valid[0]?.line ?? 'none'}`,
  );
  log(`   rows with no value (holidays): ${missing.length}`);
  for (const row of missing.slice(0, MAX_MISSING_SHOWN)) {
    log(`      holiday row as sent: ${row.line}`);
  }
  const kinds = new Set(missing.map((r) => JSON.stringify(r.raw)));
  log(
    `   distinct raw forms of a missing value: ${[...kinds].join(' ') || 'none'}`,
  );
  if (spec.asksStart !== null && first) {
    const honored = first.date >= spec.asksStart;
    log(
      `   asked for a start of ${spec.asksStart}; first row is ${first.date}: start date ${honored ? 'HONORED' : 'IGNORED (full history returned)'}`,
    );
  }
}

async function runOne(spec: Spec): Promise<void> {
  log(`\n-- ${spec.name}: ${spec.purpose}`);
  log(`   GET ${spec.shown}`);
  if (spec.keyed && !apiKey) {
    failures += 1;
    log('   NOT FETCHED: FRED_API_KEY is not set');
    return;
  }
  try {
    const fetched = await get(spec);
    const file = spec.keyed ? `${spec.name}.json` : `${spec.name}.csv`;
    writeFileSync(join(OUT_DIR, file), redact(fetched.text));
    if (fetched.status !== 200) {
      failures += 1;
      log(
        `   status ${fetched.status} FAILED: ${redact(fetched.text.slice(0, 300))}`,
      );
      return;
    }
    describe(
      spec,
      fetched,
      spec.keyed ? parseJson(fetched.text) : parseCsv(fetched.text),
    );
  } catch (err) {
    failures += 1;
    log(`   FAILED: ${errorText(err)}`);
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────

log(`Stocks view Phase 0 probe: FRED ${SERIES}, ${new Date().toISOString()}`);
log(`output dir: ${OUT_DIR}`);
log(`FRED_API_KEY: ${apiKey ? 'set' : 'NOT set'}`);

for (const spec of SPECS) {
  await runOne(spec);
}

log(`\nrequests failed: ${failures} of ${SPECS.length}`);
writeFileSync(join(OUT_DIR, 'run.log'), `${printed.join('\n')}\n`);
console.log(`\nrun log: ${join(OUT_DIR, 'run.log')}`);
process.exit(failures > 0 ? 1 : 0);
