/**
 * Phase 0 probe for the Stocks view: what the Claude pipeline costs and whether
 * its API shapes work, on three real filings, before any product code is written.
 *
 * What it runs (spec "Claude pipeline"):
 *   1. A forced `tool_choice: { type: 'any' }` call on claude-opus-5-5. The
 *      spec expects a 400, so structured output (not a forced tool) is the way
 *      to get JSON.
 *   2. Five of the six readers (risk factors, MD&A, notes, governance and
 *      events, business and moat), draft prompts, on AAPL, JPM and O. Each is
 *      claude-opus-5-5, `output_config: { effort: 'medium', format }`, adaptive
 *      thinking and streaming. The earnings-call reader needs an FMP
 *      transcript, which the Basic key does not cover, so its cost is only
 *      estimated, from the MD&A reader's cost per input token.
 *   3. One synthesis call on AAPL: claude-fable-5-2, `effort: 'high'`, the beta
 *      client with `betas: ['server-side-fallback-2026-07-01']` and
 *      `fallbacks: 'default'`, reading the five AAPL reader outputs as JSON.
 *      This shows whether `format` and `fallbacks` work in one request.
 *
 * Inputs come from docs/tmp/stocks-research/probe-out/edgar/manifest.json, which
 * the EDGAR probe wrote. This script imports nothing from api/ and touches no
 * database, R2 or Redis: its only writes are files under
 * docs/tmp/stocks-research/probe-out/claude/ (gitignored).
 *
 * Spend. Every call is paid for, so each response (and its usage and latency)
 * is saved to its own file, and a re-run reads that file instead of calling the
 * API. A saved response whose request has since changed is still reused, and
 * flagged STALE. Flags:
 *   --refetch          call the API for every request, ignoring the saved files
 *   --offline          never call the API: analyse what is on disk (a missing
 *                      file shows as "not fetched")
 *   --tickers=AAPL,O   only these tickers (default AAPL,JPM,O). The synthesis
 *                      runs only when AAPL is among them.
 * spend.log gets one line per call that returned a message, and the hard cap
 * counts every line in it, across runs and --refetch: before each call, if the
 * total is at or over SPEND_CAP_USD the run stops, says why and exits 2. The
 * cap counts only completed calls: a call that was billed but returned no
 * message (a timeout, a 5xx in mid-stream) has no line, so the true bill can run
 * past the total shown.
 *
 * A saved refusal (an HTTP 4xx answer) is replayed only for the forced
 * tool_choice check, whose 400 is the finding. Every other call ignores a saved
 * error file and calls again, still under the cap.
 *
 * Cost. Dollars are computed from `usage` at the per-million-token rates in
 * OPUS_RATE and FABLE_RATE. Cache reads are billed at each rate's cacheRead
 * figure, cache writes at 1.25x the input rate for the 5-minute TTL and 2x for
 * the 1-hour TTL (a write with no TTL split counts as 5-minute). When a
 * response carries `usage.iterations` (a fallback run), the dearer of the
 * top-level and the per-iteration sums is kept, so a fallback hop is never
 * undercounted.
 *
 * Never prints a key: every line and every saved file passes through redact(),
 * which removes the values of ANTHROPIC_API_KEY and FRED_API_KEY and anything
 * shaped like an Anthropic key. Each run's printed output is appended to
 * run.log under a header with the run's start time and whether it was
 * disk-only or live.
 *
 * Run from the repo root:
 *   npx tsx scripts/_probe-stocks-claude.ts
 * Exit code: 0 clean, 1 a call or section failed, 2 stopped (the spend cap, or
 * the key was rejected).
 */
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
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
import { z } from 'zod';

config({ path: '.env.local' });
config({ path: '.env' });

const PROBE_OUT = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'docs',
  'tmp',
  'stocks-research',
  'probe-out',
);
const OUT_DIR = join(PROBE_OUT, 'claude');
const EDGAR_DIR = join(PROBE_OUT, 'edgar');
const SPEND_LOG = join(OUT_DIR, 'spend.log');
const RUN_LOG = join(OUT_DIR, 'run.log');
const RUN_STARTED = new Date().toISOString();
mkdirSync(OUT_DIR, { recursive: true });

const REFETCH = process.argv.includes('--refetch');
const OFFLINE = process.argv.includes('--offline');

const ALL_TICKERS = ['AAPL', 'JPM', 'O'] as const;
const tickersArg = process.argv.find((a) => a.startsWith('--tickers='));
const TICKERS: string[] = tickersArg
  ? tickersArg
      .slice('--tickers='.length)
      .split(',')
      .map((t) => t.trim().toUpperCase())
      .filter((t) => t.length > 0)
  : [...ALL_TICKERS];

const OPUS = 'claude-opus-5-5';
const FABLE = 'claude-fable-5-2';
const BETA_FALLBACK = 'server-side-fallback-2026-07-01';
/** The hard cap on the total of spend.log, in dollars. The brief's budget is $6-12. */
const SPEND_CAP_USD = 15;
const READER_MAX_TOKENS = 32_000;
const SYNTHESIS_MAX_TOKENS = 32_000;
/** The spec's Vercel function limit is 780 s; a call that cannot finish in 12 min fails loudly. */
const CLIENT_TIMEOUT_MS = 720_000;
/** The earnings-call reader's size, from the plan: a 20,000-token transcript. */
const TRANSCRIPT_TOKENS = 20_000;

const apiKey = process.env.ANTHROPIC_API_KEY;

// ── Output: every line is redacted, echoed and kept for run.log ───────────────

const SECRET_ENV_NAMES = ['ANTHROPIC_API_KEY', 'FRED_API_KEY'];
const ANTHROPIC_KEY_SHAPE = /\bsk-ant-[A-Za-z0-9_-]{8,}/g;

function redact(text: string): string {
  let out = text;
  for (const name of SECRET_ENV_NAMES) {
    const value = process.env[name];
    if (value && value.length >= 8) out = out.split(value).join('[redacted]');
  }
  return out.replace(ANTHROPIC_KEY_SHAPE, '[redacted]');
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

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

const usd = (n: number): string => `$${n.toFixed(4)}`;
const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

// ── Money ─────────────────────────────────────────────────────────────────────

interface Rate {
  /** Dollars per million input tokens. */
  input: number;
  output: number;
  cacheRead: number;
}
const OPUS_RATE: Rate = { input: 4, output: 20, cacheRead: 0.2 };
const FABLE_RATE: Rate = { input: 8, output: 40, cacheRead: 0.2 };
const CACHE_WRITE_5M = 1.25;
const CACHE_WRITE_1H = 2;

/** A model that is neither of ours is priced at the dearer rate and flagged. */
function rateFor(model: string): { rate: Rate; known: boolean } {
  if (model === OPUS) return { rate: OPUS_RATE, known: true };
  if (model === FABLE) return { rate: FABLE_RATE, known: true };
  return { rate: FABLE_RATE, known: false };
}

interface UsageCounts {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_creation?: {
    ephemeral_5m_input_tokens: number;
    ephemeral_1h_input_tokens: number;
  } | null;
}

interface Iteration extends UsageCounts {
  type: string;
  model?: string | null;
}

interface UsageLike extends UsageCounts {
  iterations?: Iteration[] | null;
  output_tokens_details?: { thinking_tokens: number } | null;
}

interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cache5m: number;
  cache1h: number;
}

function tokensOf(u: UsageCounts): Tokens {
  const created = u.cache_creation_input_tokens ?? 0;
  const split = u.cache_creation;
  return {
    input: u.input_tokens ?? 0,
    output: u.output_tokens ?? 0,
    cacheRead: u.cache_read_input_tokens ?? 0,
    cache5m: split ? split.ephemeral_5m_input_tokens : created,
    cache1h: split ? split.ephemeral_1h_input_tokens : 0,
  };
}

function dollarsFor(model: string, t: Tokens): { usd: number; known: boolean } {
  const { rate, known } = rateFor(model);
  const total =
    (t.input * rate.input +
      t.output * rate.output +
      t.cacheRead * rate.cacheRead +
      t.cache5m * rate.input * CACHE_WRITE_5M +
      t.cache1h * rate.input * CACHE_WRITE_1H) /
    1_000_000;
  return { usd: total, known };
}

// ── Messages as saved on disk ─────────────────────────────────────────────────

interface BlockLike {
  type: string;
  text?: string;
}

interface MsgLike {
  id: string;
  model: string;
  stop_reason: string | null;
  stop_details: {
    category?: string | null;
    explanation?: string | null;
  } | null;
  content: BlockLike[];
  usage: UsageLike;
}

interface SavedError {
  status: number | null;
  type: string | null;
  errorCode: string | null;
  message: string;
  requestId: string | null;
  body: unknown;
}

interface Saved {
  name: string;
  /** When the call was sent, not when the response came back. */
  startedAt: string;
  model: string;
  endpoint: 'messages' | 'beta.messages';
  effort: string | null;
  maxTokens: number;
  /** SHA-256 of the whole request body, source text included. */
  requestHash: string;
  /** Characters of source text in the request (system prompt excluded). */
  inputChars: number;
  latencyMs: number;
  costUsd: number;
  costNote: string;
  outcome: 'message' | 'error';
  message: MsgLike | null;
  error: SavedError | null;
}

const sha256 = (text: string): string =>
  createHash('sha256').update(text).digest('hex');

function messageCost(
  msg: MsgLike,
  requestedModel: string,
): { usd: number; note: string } {
  const top = dollarsFor(requestedModel, tokensOf(msg.usage));
  const hops = (msg.usage.iterations ?? []).filter(
    (i) => i.type === 'message' || i.type === 'fallback_message',
  );
  const notes: string[] = [];
  if (!top.known)
    notes.push(`model ${requestedModel} unpriced, dearer rate used`);
  if (hops.length === 0) return { usd: top.usd, note: notes.join('; ') };
  let perHop = 0;
  for (const hop of hops) {
    const model = hop.model ?? requestedModel;
    const cost = dollarsFor(model, tokensOf(hop));
    perHop += cost.usd;
    if (!cost.known)
      notes.push(`hop model ${model} unpriced, dearer rate used`);
  }
  notes.push(
    `top-level usage ${usd(top.usd)}, per-iteration sum ${usd(perHop)} over ${hops.map((h) => h.model ?? requestedModel).join('+')}; the dearer is kept`,
  );
  return { usd: Math.max(top.usd, perHop), note: notes.join('; ') };
}

// ── The spend ledger and the cap ──────────────────────────────────────────────

class SpendCapError extends Error {}
class KeyRejectedError extends Error {}

function spentSoFar(): number {
  if (!existsSync(SPEND_LOG)) return 0;
  let total = 0;
  for (const line of readFileSync(SPEND_LOG, 'utf8').split('\n')) {
    if (line.trim().length === 0) continue;
    const entry = JSON.parse(line) as { costUsd: number };
    total += entry.costUsd;
  }
  return total;
}

function assertBudget(next: string): void {
  const spent = spentSoFar();
  if (spent >= SPEND_CAP_USD) {
    throw new SpendCapError(
      `spend cap reached before ${next}: spend.log totals ${usd(spent)}, the cap is ${usd(SPEND_CAP_USD)}`,
    );
  }
}

// ── One paid call: cache-first ────────────────────────────────────────────────

let apiClient: Anthropic | null = null;
function client(): Anthropic {
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set');
  apiClient ??= new Anthropic({
    apiKey,
    maxRetries: 1,
    timeout: CLIENT_TIMEOUT_MS,
  });
  return apiClient;
}

interface CallSpec {
  name: string;
  model: string;
  endpoint: Saved['endpoint'];
  effort: string | null;
  maxTokens: number;
  /** The whole request body, hashed to tell a stale saved response. */
  body: unknown;
  inputChars: number;
  /** Sends the request and returns the final message. */
  send: () => Promise<unknown>;
  /**
   * Keep an HTTP 4xx answer as the result and replay it from disk. Only for a
   * call whose refusal is the finding; any other call lets the error stop its
   * section and ignores a saved error file.
   */
  keepError?: boolean;
}

interface Done {
  saved: Saved | null;
  source: 'network' | 'disk' | 'none';
  note: string;
}

/** Calls that went to the network in this run, whether or not they succeeded. */
let networkCalls = 0;

function savedPath(name: string): string {
  return join(OUT_DIR, `${name}.json`);
}

function readSaved(name: string): Saved | null {
  const file = savedPath(name);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Saved;
  } catch {
    return null;
  }
}

/** 4xx answers worth keeping: the request was understood and refused. */
function isKeptRefusal(status: number): boolean {
  return (
    status >= 400 && status < 500 && ![401, 403, 408, 409, 429].includes(status)
  );
}

function savedErrorOf(
  err: InstanceType<typeof Anthropic.APIError>,
): SavedError {
  return {
    status: typeof err.status === 'number' ? err.status : null,
    type: err.type ?? null,
    errorCode: err.errorCode,
    message: err.apiMessage ?? err.message,
    requestId: err.requestID ?? null,
    body: err.error ?? null,
  };
}

async function runCall(spec: CallSpec): Promise<Done> {
  const requestHash = sha256(JSON.stringify(spec.body));
  const found = REFETCH ? null : readSaved(spec.name);
  // A saved error is replayed only where the refusal is the finding.
  const onDisk =
    found && (found.outcome !== 'error' || spec.keepError) ? found : null;
  if (onDisk) {
    const note =
      onDisk.requestHash === requestHash
        ? ''
        : 'STALE: the request changed since this response was saved; it is reused, and --refetch would spend again';
    return { saved: onDisk, source: 'disk', note };
  }
  if (OFFLINE) {
    return {
      saved: null,
      source: 'none',
      note: found
        ? 'only a saved error is on disk, and it is not replayed for this call; --offline is set'
        : 'not on disk and --offline is set',
    };
  }
  assertBudget(spec.name);

  const base = {
    name: spec.name,
    startedAt: new Date().toISOString(),
    model: spec.model,
    endpoint: spec.endpoint,
    effort: spec.effort,
    maxTokens: spec.maxTokens,
    requestHash,
    inputChars: spec.inputChars,
  };
  const started = Date.now();
  let saved: Saved;
  try {
    networkCalls += 1;
    const final = await spec.send();
    const message = JSON.parse(JSON.stringify(final)) as MsgLike;
    const cost = messageCost(message, spec.model);
    saved = {
      ...base,
      latencyMs: Date.now() - started,
      costUsd: cost.usd,
      costNote: cost.note,
      outcome: 'message',
      message,
      error: null,
    };
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) {
      throw new KeyRejectedError(
        `the Anthropic key was rejected (${err.status})`,
      );
    }
    if (err instanceof Anthropic.PermissionDeniedError) {
      throw new KeyRejectedError(
        `the Anthropic key lacks permission (${err.status})`,
      );
    }
    if (
      !spec.keepError ||
      !(err instanceof Anthropic.APIError) ||
      typeof err.status !== 'number' ||
      !isKeptRefusal(err.status)
    ) {
      throw err;
    }
    saved = {
      ...base,
      latencyMs: Date.now() - started,
      costUsd: 0,
      costNote: 'a 4xx answer is not billed',
      outcome: 'error',
      message: null,
      error: savedErrorOf(err),
    };
  }
  // The ledger first: spend is the one thing a crash must not lose.
  if (saved.costUsd > 0) {
    appendFileSync(
      SPEND_LOG,
      `${JSON.stringify({ startedAt: saved.startedAt, name: spec.name, model: spec.model, costUsd: saved.costUsd })}\n`,
    );
  }
  writeFileSync(savedPath(spec.name), redact(JSON.stringify(saved, null, 2)));
  return { saved, source: 'network', note: '' };
}

// ── The manifest and the readers' inputs (from the EDGAR probe) ───────────────

interface Filing {
  accession: string;
  filingDate: string;
  primaryDocument?: string;
  description?: string;
}

interface Filer {
  ticker: string;
  name: string;
  cik: number;
  annual: {
    form: string;
    accession: string;
    filingDate: string;
    reportDate: string;
  };
  item: Record<string, string>;
  itemChars: Record<string, number>;
  itemMethod: Record<string, string>;
  'prior-1A': { path: string; accession: string; reportDate: string };
  ex99: Array<{
    accession: string;
    filingDate: string;
    document: string;
    path: string;
    chars: number;
  }>;
  cda: { path: string; accession: string; filingDate: string };
  lists: string | null;
}

interface Manifest {
  root: string;
  filers: Record<string, Filer>;
}

interface ListsFile {
  cutoff: string;
  eightK: Array<{
    accession: string;
    filingDate: string;
    form: string;
    items: string[];
  }>;
  'S-3': Filing[];
  'S-3ASR': Filing[];
  '424B5': Filing[];
  UPLOAD: Filing[];
  CORRESP: Filing[];
}

/** One document the model reads, with where it came from. */
interface Section {
  name: string;
  attrs: Record<string, string>;
  text: string;
  /** Relative to the EDGAR root, else null for a text the script made. */
  path: string | null;
  method: string;
}

const READER_KEYS = [
  'risk',
  'mdna',
  'notes',
  'governance',
  'business',
] as const;
type ReaderKey = (typeof READER_KEYS)[number];

interface DiffStats {
  unchanged: number;
  reworded: number;
  added: number;
  removed: number;
  chars: number;
  truncated: boolean;
}

interface Inputs {
  ticker: string;
  sections: Record<ReaderKey, Section[]>;
  diff: DiffStats;
}

function loadManifest(): { manifest: Manifest; root: string } {
  const file = join(EDGAR_DIR, 'manifest.json');
  if (!existsSync(file)) {
    throw new Error(`no EDGAR manifest at ${file}: run the EDGAR probe first`);
  }
  const manifest = JSON.parse(readFileSync(file, 'utf8')) as Manifest;
  // The manifest's root is absolute for the machine that wrote it.
  const root = existsSync(manifest.root) ? manifest.root : EDGAR_DIR;
  return { manifest, root };
}

const MIN_PARAGRAPH_CHARS = 40;
const SIMILARITY_FLOOR = 0.5;
/** A new or removed paragraph is cut here; a reworded one shows only its changed sentences. */
const DIFF_PARAGRAPH_CAP = 600;
/** Each of the three diff sections gets its own character budget. */
const DIFF_SECTION_BUDGET = 14_000;

function paragraphsOf(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length >= MIN_PARAGRAPH_CHARS);
}

const matchForm = (t: string): string =>
  t
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

function shinglesOf(norm: string): Set<string> {
  const words = norm.split(' ');
  const out = new Set<string>();
  for (let i = 0; i + 2 < words.length; i += 1) {
    out.add(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  }
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const s of a) if (b.has(s)) shared += 1;
  return shared / (a.size + b.size - shared);
}

const clip = (t: string): string =>
  t.length > DIFF_PARAGRAPH_CAP ? `${t.slice(0, DIFF_PARAGRAPH_CAP)}...` : t;

function sentencesOf(paragraph: string): string[] {
  return paragraph
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** The sentences of `from` that `against` lacks, compared on the lower-cased words. */
function sentencesMissingFrom(from: string, against: string): string[] {
  const known = new Set(sentencesOf(against).map(matchForm));
  return sentencesOf(from).filter((s) => !known.has(matchForm(s)));
}

/** Entries joined while they fit the budget, and how many were left out. */
function withinBudget(
  entries: string[],
  budget: number,
): { shown: string[]; omitted: number } {
  const shown: string[] = [];
  let used = 0;
  for (const entry of entries) {
    if (used + entry.length > budget) break;
    shown.push(entry);
    used += entry.length;
  }
  return { shown, omitted: entries.length - shown.length };
}

function sectionLines(title: string, entries: string[]): string[] {
  const { shown, omitted } = withinBudget(entries, DIFF_SECTION_BUDGET);
  const tail = omitted > 0 ? [`[${omitted} more not shown]`] : [];
  return [`== ${title} (${entries.length})`, ...shown, ...tail, ''];
}

/**
 * The code-made paragraph diff of Item 1A, this year against last year. A
 * paragraph is a line of at least MIN_PARAGRAPH_CHARS characters. Matching is on
 * the lower-cased words: an exact match is unchanged, and the best unmatched
 * paragraph that shares at least SIMILARITY_FLOOR of its three-word phrases is
 * the reworded original. A reworded paragraph is shown as the sentences it
 * gained and lost, not both versions whole.
 */
function paragraphDiff(
  current: string,
  prior: string,
): { text: string; stats: DiffStats } {
  const now = paragraphsOf(current);
  const before = paragraphsOf(prior);
  const beforeNorm = before.map(matchForm);
  const beforeIndex = new Map<string, number>();
  beforeNorm.forEach((n, i) => {
    if (!beforeIndex.has(n)) beforeIndex.set(n, i);
  });
  const beforeShingles = beforeNorm.map(shinglesOf);
  const used = new Set<number>();
  const added: string[] = [];
  const reworded: Array<{ before: string; after: string; similarity: number }> =
    [];
  let unchanged = 0;
  for (const para of now) {
    const norm = matchForm(para);
    const exact = beforeIndex.get(norm);
    if (exact !== undefined && !used.has(exact)) {
      used.add(exact);
      unchanged += 1;
      continue;
    }
    const mine = shinglesOf(norm);
    let bestIndex = -1;
    let best = 0;
    beforeShingles.forEach((s, j) => {
      if (used.has(j)) return;
      const sim = jaccard(mine, s);
      if (sim > best) {
        best = sim;
        bestIndex = j;
      }
    });
    if (bestIndex >= 0 && best >= SIMILARITY_FLOOR) {
      used.add(bestIndex);
      reworded.push({
        before: before[bestIndex] ?? '',
        after: para,
        similarity: best,
      });
    } else {
      added.push(para);
    }
  }
  const removed = before.filter((_, j) => !used.has(j));

  const rewordedEntries = reworded.map((r) => {
    const gained = sentencesMissingFrom(r.after, r.before);
    const lost = sentencesMissingFrom(r.before, r.after);
    return [
      `REWORDED (${Math.round(r.similarity * 100)}% alike): ${oneLine(r.after, 90)}`,
      ...gained.map((s) => `  ADDED SENTENCE: ${clip(s)}`),
      ...lost.map((s) => `  DROPPED SENTENCE: ${clip(s)}`),
    ].join('\n');
  });
  const addedEntries = added.map((p) => `- ${clip(p)}`);
  const removedEntries = removed.map((p) => `- ${clip(p)}`);
  const lines: string[] = [
    'CODE-MADE PARAGRAPH DIFF of Item 1A, this year against last year.',
    `Paragraphs: ${unchanged} unchanged, ${reworded.length} reworded, ${added.length} new, ${removed.length} removed. ` +
      `Lines under ${MIN_PARAGRAPH_CHARS} characters are ignored. A reworded paragraph shares at least ${Math.round(SIMILARITY_FLOOR * 100)}% of its three-word phrases with a paragraph from last year. ` +
      `Each section is cut at ${DIFF_SECTION_BUDGET} characters, and long paragraphs at ${DIFF_PARAGRAPH_CAP}; the full texts are above.`,
    '',
    ...sectionLines('NEW THIS YEAR', addedEntries),
    ...sectionLines('REWORDED', rewordedEntries),
    ...sectionLines('REMOVED SINCE LAST YEAR', removedEntries),
  ];
  const omittedAny = [addedEntries, rewordedEntries, removedEntries].some(
    (entries) => withinBudget(entries, DIFF_SECTION_BUDGET).omitted > 0,
  );
  const text = lines.join('\n');
  return {
    text,
    stats: {
      unchanged,
      reworded: reworded.length,
      added: added.length,
      removed: removed.length,
      chars: text.length,
      truncated: omittedAny,
    },
  };
}

/** The 8-K item codes the governance reader watches, with what each means. */
const GOVERNANCE_ITEMS: Record<string, string> = {
  '1.03': 'bankruptcy or receivership',
  '2.04': 'triggering event that accelerates an obligation',
  '2.05': 'exit or disposal costs',
  '2.06': 'material impairments',
  '3.01': 'delisting notice or listing-standard failure',
  '3.02': 'unregistered sale of equity',
  '4.01': 'change of auditor',
  '4.02': 'non-reliance on previously issued financials',
  '5.02': 'departure or appointment of officers or directors',
};

function filingLines(rows: Filing[]): string {
  if (rows.length === 0) return 'none in the window';
  return rows
    .map(
      (r) =>
        `${r.filingDate} | accession ${r.accession} | ${r.primaryDocument ?? 'no document'} | ${r.description?.trim() || 'no description'}`,
    )
    .join('\n');
}

function eightKText(lists: ListsFile): string {
  const kept = lists.eightK.filter((f) =>
    f.items.some((i) => i in GOVERNANCE_ITEMS),
  );
  const codes = Object.entries(GOVERNANCE_ITEMS)
    .map(([code, meaning]) => `${code} ${meaning}`)
    .join('; ');
  const rows =
    kept.length === 0
      ? 'none'
      : kept
          .map(
            (f) =>
              `${f.filingDate} | accession ${f.accession} | item codes on the filing: ${f.items.join(', ')}`,
          )
          .join('\n');
  return [
    `8-K filings since ${lists.cutoff} that carry at least one watched item code: ${kept.length} of ${lists.eightK.length} 8-Ks in the window. Other 8-Ks are left out.`,
    `Watched codes: ${codes}.`,
    '',
    rows,
  ].join('\n');
}

function governanceLists(lists: ListsFile | null): Section[] {
  const make = (name: string, text: string): Section => ({
    name,
    attrs: { kind: 'metadata list only, no filing text' },
    text,
    path: null,
    method: 'made by this script from lists.json',
  });
  if (!lists) {
    return [make('Filing lists', 'No lists file for this filer.')];
  }
  return [
    make('8-K list (watched items only)', eightKText(lists)),
    make(
      'Shelf registrations and supplements (S-3, S-3ASR, 424B5)',
      [
        `S-3:\n${filingLines(lists['S-3'])}`,
        `S-3ASR:\n${filingLines(lists['S-3ASR'])}`,
        `424B5:\n${filingLines(lists['424B5'])}`,
      ].join('\n\n'),
    ),
    make(
      'SEC comment letters (UPLOAD is from the SEC staff, CORRESP is the company reply)',
      [
        `UPLOAD:\n${filingLines(lists.UPLOAD)}`,
        `CORRESP:\n${filingLines(lists.CORRESP)}`,
      ].join('\n\n'),
    ),
  ];
}

function buildInputs(
  filer: Filer,
  root: string,
): { inputs: Inputs; warnings: string[] } {
  const warnings: string[] = [];
  const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');
  const itemSection = (n: string, label: string): Section => {
    const rel = filer.item[n];
    if (!rel) throw new Error(`${filer.ticker}: the manifest has no Item ${n}`);
    const text = read(rel);
    const expected = filer.itemChars[n];
    if (expected !== undefined && Math.abs(text.length - expected) > 5) {
      warnings.push(
        `Item ${n}: file has ${text.length} chars, the manifest says ${expected}`,
      );
    }
    return {
      name: label,
      attrs: {
        form: filer.annual.form,
        filed: filer.annual.filingDate,
        period: filer.annual.reportDate,
        accession: filer.annual.accession,
      },
      text,
      path: rel,
      method: filer.itemMethod[n] ?? 'unknown',
    };
  };

  const item1A = itemSection('1A', '10-K Item 1A, this year');
  const prior = filer['prior-1A'];
  const priorSection: Section = {
    name: '10-K Item 1A, last year',
    attrs: { period: prior.reportDate, accession: prior.accession },
    text: read(prior.path),
    path: prior.path,
    method: 'item heading (prior-year filing)',
  };
  const diff = paragraphDiff(item1A.text, priorSection.text);
  const diffSection: Section = {
    name: 'Item 1A paragraph diff (made by code)',
    attrs: {},
    text: diff.text,
    path: null,
    method: 'made by this script',
  };

  const releases: Section[] = filer.ex99.map((e) => ({
    name: `Earnings release, 8-K Exhibit 99, filed ${e.filingDate}`,
    attrs: { filed: e.filingDate, accession: e.accession, file: e.document },
    text: read(e.path),
    path: e.path,
    method: 'exhibit text',
  }));

  const cda: Section = {
    name: 'Proxy statement, compensation discussion and analysis',
    attrs: { filed: filer.cda.filingDate, accession: filer.cda.accession },
    text: read(filer.cda.path),
    path: filer.cda.path,
    method: 'proxy section',
  };

  let lists: ListsFile | null = null;
  if (filer.lists) {
    lists = JSON.parse(read(filer.lists)) as ListsFile;
  } else {
    warnings.push('the manifest has no lists file');
  }

  return {
    inputs: {
      ticker: filer.ticker,
      sections: {
        risk: [item1A, priorSection, diffSection],
        mdna: [itemSection('7', '10-K Item 7, MD&A'), ...releases],
        notes: [
          itemSection('8', '10-K Item 8, financial statements and notes'),
          itemSection('3', '10-K Item 3, legal proceedings'),
        ],
        governance: [
          ...governanceLists(lists),
          itemSection('9A', '10-K Item 9A, controls and procedures'),
          cda,
        ],
        business: [itemSection('1', '10-K Item 1, business')],
      },
      diff: diff.stats,
    },
    warnings,
  };
}

const APPROX_CHARS_PER_TOKEN = 4;

function printInputs(inputs: Inputs, warnings: string[]): void {
  log(`\n-- ${inputs.ticker} inputs`);
  for (const w of warnings) log(`   WARNING: ${w}`);
  const d = inputs.diff;
  log(
    `   Item 1A diff: ${d.unchanged} unchanged, ${d.reworded} reworded, ${d.added} new, ${d.removed} removed; ${d.chars} chars${d.truncated ? ' (CUT)' : ''}`,
  );
  for (const key of READER_KEYS) {
    const sections = inputs.sections[key];
    const chars = sections.reduce((n, s) => n + s.text.length, 0);
    log(
      `   ${key}: ${sections.length} documents, ${chars} chars, about ${Math.round(chars / APPROX_CHARS_PER_TOKEN)} tokens`,
    );
    for (const s of sections) {
      const pointer =
        s.text.length < 600 &&
        /refer to|see note|incorporated|included in note/i.test(s.text)
          ? ' [POINTER to another section]'
          : '';
      log(
        `      ${pad(s.name, 62)} ${pad(String(s.text.length), 8)} ${s.method}${pointer}`,
      );
      log(`         starts: ${oneLine(s.text, 110)}`);
    }
  }
}

/** The texts this script made (the diff, the lists), kept for review. The filings are already on disk. */
function saveMadeSections(inputs: Inputs): void {
  const dir = join(OUT_DIR, 'made-inputs');
  mkdirSync(dir, { recursive: true });
  for (const key of READER_KEYS) {
    for (const s of inputs.sections[key]) {
      if (s.path !== null) continue;
      const slug = s.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .slice(0, 40);
      writeFileSync(
        join(dir, `${inputs.ticker}__${key}__${slug}.txt`),
        redact(s.text),
      );
    }
  }
}

// ── Schemas (one per reader, one for the synthesis) ───────────────────────────

const Finding = z.object({
  topic: z.string().describe('A label of two to six words'),
  claim: z
    .string()
    .describe('What the text says, in one or two plain sentences'),
  quote: z
    .string()
    .describe(
      'One contiguous passage copied exactly from the documents, at most 60 words, no ellipsis',
    ),
  source: z.string().describe('The name of the document the quote is from'),
  impact: z.enum(['positive', 'negative', 'neutral', 'mixed']),
  importance: z.enum(['high', 'medium', 'low']),
});

const Gaps = z
  .array(z.string())
  .describe('What the task asked for that the documents do not answer');

const RiskOut = z.object({
  summary: z.string(),
  new_risks: z.array(Finding),
  escalated_or_reworded: z.array(Finding),
  removed_or_softened: z.array(Finding),
  gaps: Gaps,
});

const MdnaOut = z.object({
  summary: z.string(),
  tone: z.enum(['confident', 'balanced', 'cautious', 'defensive']),
  guidance: z.array(Finding),
  explanations: z.array(Finding),
  non_gaap: z.array(
    z.object({
      measure: z.string(),
      reconciled_to: z.string(),
      periods_seen: z.array(z.string()),
      quote: z.string(),
    }),
  ),
  redefined_or_dropped_metrics: z.array(Finding),
  gaps: Gaps,
});

const NotesOut = z.object({
  summary: z.string(),
  debt_and_covenants: z.array(Finding),
  accounting_policy_changes: z.array(Finding),
  leases_and_off_balance_sheet: z.array(Finding),
  pensions: z.array(Finding),
  related_party: z.array(Finding),
  legal_and_contingencies: z.array(Finding),
  gaps: Gaps,
});

const GovernanceOut = z.object({
  summary: z.string(),
  events_8k: z.array(Finding),
  controls_and_auditor: z.array(Finding),
  pay_design: z.array(Finding),
  dilutive_financing: z.array(Finding),
  sec_comment_letters: z.array(Finding),
  gaps: Gaps,
});

const BusinessOut = z.object({
  summary: z.string(),
  segments: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
      quote: z.string(),
    }),
  ),
  moat: z.array(Finding),
  concentrations_and_dependencies: z.array(Finding),
  gaps: Gaps,
});

const SynthesisOut = z.object({
  verdict: z.enum([
    'buy',
    'buy_below_price',
    'do_not_buy',
    'cannot_judge_from_filings',
  ]),
  verdict_in_one_sentence: z.string(),
  reasons: z.array(
    z.object({
      reason: z.string(),
      reader: z.enum(READER_KEYS),
      quote: z
        .string()
        .describe("A quote copied exactly from that reader's findings"),
    }),
  ),
  strongest_positive: z.string(),
  strongest_negative: z.string(),
  open_questions: z.array(z.string()),
});

// ── Draft prompts ─────────────────────────────────────────────────────────────

const COMMON_RULES = `You are a careful equity research reader. You read excerpts of one company's SEC filings and report only what the text says.

Rules:
- Every finding needs a quote: one contiguous passage copied exactly from the documents, at most 60 words, with no ellipsis and no paraphrase. If you cannot quote it, leave the finding out.
- Report what changed or what matters to an investor. Skip boilerplate that every company repeats, unless the wording is unusually specific.
- Use only the documents. If they do not answer something the task asks, say so in "gaps".
- Put the most important entry first in each list, and keep each list to at most 8 entries. An empty list is a valid answer.
- "claim" is one or two plain sentences. "source" is the name of the document the quote is from, copied from its name attribute.`;

interface Reader {
  key: ReaderKey;
  title: string;
  task: string;
  schema: z.ZodType;
}

const READERS: readonly Reader[] = [
  {
    key: 'risk',
    title: 'Risk factors',
    task: `Task: compare this year's Item 1A (risk factors) with last year's. A code-made paragraph diff is supplied as a guide; check it against the full texts.
- new_risks: risks with no counterpart last year.
- escalated_or_reworded: the same risk with stronger, more specific, more certain or newly quantified language.
- removed_or_softened: risks that are gone or toned down.
Ignore formatting and renumbering changes.`,
    schema: RiskOut,
  },
  {
    key: 'mdna',
    title: 'MD&A and earnings releases',
    task: `Task: read Item 7 (management's discussion and analysis) and the quarterly earnings releases (8-K Exhibit 99, newest first).
- tone: the overall tone of management's discussion.
- guidance: every forward-looking figure or range management gave, quoted. Say in the claim whether a later release shows it was met, if the releases show that.
- explanations: the reasons management gives for changes in results.
- non_gaap: each non-GAAP measure, what it is reconciled to, and which periods' releases show it.
- redefined_or_dropped_metrics: a metric or definition that appears in one release and changes or disappears in a later one.`,
    schema: MdnaOut,
  },
  {
    key: 'notes',
    title: 'Notes to the financial statements',
    task: `Task: read Item 8 (the financial statements and their notes) and Item 3. Item 3 may only point to a note; the note itself is in Item 8. Focus on the notes, not the primary statements.
- debt_and_covenants: maturities, covenants, and anything near a limit.
- accounting_policy_changes: changes in policy, estimates or presentation.
- leases_and_off_balance_sheet: leases, guarantees, commitments, variable-interest entities.
- pensions: obligations, funded status, assumptions.
- related_party: transactions with related parties.
- legal_and_contingencies: legal proceedings and contingent liabilities, with amounts where given.`,
    schema: NotesOut,
  },
  {
    key: 'governance',
    title: 'Governance and events',
    task: `Task: read the 8-K list, Item 9A, the compensation discussion, the shelf-registration list and the comment-letter list. The three lists are metadata only (dates, form types, item codes), not filing text: describe only what a list entry shows, never what the filing said, and say in "gaps" that the text was not supplied.
- events_8k: what the watched 8-K item codes show over the window, and any pattern (for example repeated officer changes).
- controls_and_auditor: Item 9A conclusions, material weaknesses, the auditor.
- pay_design: what the pay plan rewards: the metrics, the targets, and anything that looks misaligned with shareholders.
- dilutive_financing: shelf registrations and supplements, and what they suggest.
- sec_comment_letters: SEC staff letters and company replies in the window.`,
    schema: GovernanceOut,
  },
  {
    key: 'business',
    title: 'Business and moat',
    task: `Task: read Item 1 (business).
- segments: each reporting segment or business line, with a one-sentence description.
- moat: what the company says protects its franchise. Mark in the claim whether it is only asserted or is backed by a stated fact or figure.
- concentrations_and_dependencies: customers, suppliers, regulators, key products or geographies the company depends on.`,
    schema: BusinessOut,
  },
];

const SYNTHESIS_SYSTEM = `You are the final judge in an equity research pipeline. Five readers have summarized one company's SEC filings as JSON. You see only their findings: no price, no financial statements and no metrics.

Give a verdict on what the filings alone support: buy, buy_below_price (the filings support owning it only at a lower price than they imply the market asks; say in words what would justify one), do_not_buy, or cannot_judge_from_filings. Then give three to six reasons. Each reason names the reader it rests on and carries a quote copied exactly from that reader's findings.

Rules:
- Use only the readers' JSON. A reader marked unavailable gave you nothing: do not guess what it would have said.
- Weigh severity and specificity over count.
- Name the single strongest positive and the single strongest negative.
- List the open questions that a price or the financial statements would need to settle.`;

function formatOf(schema: z.ZodType): {
  type: 'json_schema';
  schema: Record<string, unknown>;
} {
  const built = zodOutputFormat(schema);
  return { type: 'json_schema', schema: built.schema };
}

function renderDocuments(sections: Section[], closing: string): string {
  const docs = sections
    .map((s) => {
      const attrs = Object.entries(s.attrs)
        .map(([k, v]) => ` ${k}="${v}"`)
        .join('');
      return `<document name="${s.name}"${attrs}>\n${s.text}\n</document>`;
    })
    .join('\n\n');
  return `${docs}\n\n${closing}`;
}

// ── Reading a response ────────────────────────────────────────────────────────

function textOf(msg: MsgLike): string {
  return msg.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('');
}

function collectQuotes(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const v of value) collectQuotes(v, out);
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, v] of Object.entries(value)) {
      if (key === 'quote' && typeof v === 'string') out.push(v);
      else collectQuotes(v, out);
    }
  }
  return out;
}

function countFindings(parsed: unknown): string {
  if (typeof parsed !== 'object' || parsed === null) return 'none';
  return (
    Object.entries(parsed)
      .filter(
        ([, v]) => Array.isArray(v) && v.length > 0 && typeof v[0] === 'object',
      )
      .map(([k, v]) => `${k}=${(v as unknown[]).length}`)
      .join(' ') || 'none'
  );
}

/** Whitespace, quote-mark and dash normalization, as the spec's quote check does. */
function normalizeQuote(t: string): string {
  return t
    .normalize('NFKC')
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[‐-―−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

/** One quote and the texts it must be found in (each already normalized). */
interface QuoteCheck {
  quote: string;
  texts: string[];
}

/** How long the quotes are, in words: the prompt allows at most 60. */
interface QuoteWords {
  under5: number;
  over60: number;
  max: number;
}

const wordsIn = (t: string): number => t.split(/\s+/).filter(Boolean).length;

function quoteWordStats(quotes: string[]): QuoteWords {
  const counts = quotes.map(wordsIn);
  return {
    under5: counts.filter((n) => n < 5).length,
    over60: counts.filter((n) => n > 60).length,
    max: counts.reduce((m, n) => Math.max(m, n), 0),
  };
}

interface Analysis {
  stopReason: string;
  /** ok, a refusal, a truncation, a JSON error or a schema error, in words. */
  parse: string;
  parsed: unknown;
  quotesTotal: number;
  quotesVerified: number;
  failedQuotes: string[];
  quoteWords: QuoteWords;
  tokens: {
    input: number;
    output: number;
    thinking: number;
    cacheRead: number;
    cacheWrite: number;
  };
}

/**
 * Reads one saved response: the stop reason, then the JSON, then the schema,
 * then every quote that `quoteChecks` lists for the parsed output. A quote
 * counts as verified when its normalized text is inside one of that quote's
 * own texts; an empty quote verifies nothing.
 */
function analyse<T>(
  msg: MsgLike,
  schema: z.ZodType<T>,
  quoteChecks: (parsed: T) => QuoteCheck[],
): Analysis {
  const u = tokensOf(msg.usage);
  const tokens = {
    input: u.input + u.cacheRead + u.cache5m + u.cache1h,
    output: u.output,
    thinking: msg.usage.output_tokens_details?.thinking_tokens ?? 0,
    cacheRead: u.cacheRead,
    cacheWrite: u.cache5m + u.cache1h,
  };
  const stopReason = msg.stop_reason ?? 'null';
  const empty = {
    stopReason,
    parsed: null,
    quotesTotal: 0,
    quotesVerified: 0,
    failedQuotes: [] as string[],
    quoteWords: { under5: 0, over60: 0, max: 0 },
    tokens,
  };
  // The stop reason comes before the content: a refusal is a finding, not a crash.
  if (stopReason === 'refusal') {
    const d = msg.stop_details;
    return {
      ...empty,
      parse: `refusal (category ${d?.category ?? 'none'}: ${oneLine(d?.explanation ?? 'no explanation', 160)})`,
    };
  }
  const text = textOf(msg);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    const why = stopReason === 'max_tokens' ? 'cut at max_tokens, ' : '';
    return { ...empty, parse: `${why}JSON error: ${errorText(err)}` };
  }
  const checked = schema.safeParse(json);
  if (!checked.success) {
    const first = checked.error.issues[0];
    return {
      ...empty,
      parsed: json,
      parse: `schema error: ${checked.error.issues.length} issues, first at ${first?.path.join('.') ?? '?'}: ${first?.message ?? '?'}`,
    };
  }
  const checks = quoteChecks(checked.data);
  const failed = checks
    .filter(({ quote, texts }) => {
      const wanted = normalizeQuote(quote);
      return wanted.length === 0 || !texts.some((t) => t.includes(wanted));
    })
    .map((c) => c.quote);
  return {
    ...empty,
    parsed: checked.data,
    parse: 'ok',
    quotesTotal: checks.length,
    quotesVerified: checks.length - failed.length,
    failedQuotes: failed,
    quoteWords: quoteWordStats(checks.map((c) => c.quote)),
  };
}

/** Every string value in a parsed reader output, one by one, normalized. */
function stringValues(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    out.push(normalizeQuote(value));
  } else if (Array.isArray(value)) {
    for (const v of value) stringValues(v, out);
  } else if (typeof value === 'object' && value !== null) {
    for (const v of Object.values(value)) stringValues(v, out);
  }
  return out;
}

// ── The calls ─────────────────────────────────────────────────────────────────

interface Outcome {
  label: string;
  ticker: string;
  kind: string;
  model: string;
  done: Done;
  analysis: Analysis | null;
}

const outcomes: Outcome[] = [];

function describeWords(w: QuoteWords): string {
  return `${w.under5} under 5 words, ${w.over60} over 60 words, longest ${w.max} words`;
}

function describeOutcome(o: Outcome): void {
  const { done, analysis: a } = o;
  log(`\n-- ${o.label}`);
  if (!done.saved) {
    log(`   NOT FETCHED: ${done.note}`);
    return;
  }
  const s = done.saved;
  log(
    `   ${done.source === 'disk' ? 'from disk' : 'network'}, started ${s.startedAt}, ${s.model} via ${s.endpoint}, effort ${s.effort ?? 'none'}`,
  );
  if (done.note) log(`   ${done.note}`);
  log(
    `   request: ${s.inputChars} source chars (about ${Math.round(s.inputChars / APPROX_CHARS_PER_TOKEN)} tokens), max_tokens ${s.maxTokens}`,
  );
  if (s.outcome === 'error' || !s.message) {
    const e = s.error;
    log(
      `   HTTP ${e?.status ?? '?'} ${e?.type ?? ''} ${e?.errorCode ?? ''}: ${oneLine(e?.message ?? 'no message', 300)}`,
    );
    log(
      `   request id: ${e?.requestId ?? 'none'}; latency ${seconds(s.latencyMs)}`,
    );
    return;
  }
  const m = s.message;
  log(`   answered by: ${m.model}; stop_reason ${m.stop_reason}; id ${m.id}`);
  if (a) {
    log(
      `   usage: input ${a.tokens.input} (cache read ${a.tokens.cacheRead}, cache write ${a.tokens.cacheWrite}), output ${a.tokens.output} (thinking ${a.tokens.thinking}); latency ${seconds(s.latencyMs)}; ${usd(s.costUsd)}`,
    );
    log(`   schema: ${a.parse}`);
    if (a.parse === 'ok') {
      log(
        `   quotes found in their source text: ${a.quotesVerified} of ${a.quotesTotal} (${describeWords(a.quoteWords)}); findings: ${countFindings(a.parsed)}`,
      );
      for (const q of a.failedQuotes.slice(0, 3)) {
        log(`      not found: ${oneLine(q, 140)}`);
      }
      const summary = (a.parsed as { summary?: string }).summary;
      if (summary) log(`   summary: ${oneLine(summary, 400)}`);
    }
  }
  if (s.costNote) log(`   cost note: ${s.costNote}`);
}

async function runReader(inputs: Inputs, reader: Reader): Promise<Outcome> {
  const sections = inputs.sections[reader.key];
  const system = `${COMMON_RULES}\n\n${reader.task}`;
  const user = renderDocuments(
    sections,
    `Read the documents above and return the JSON object. Use only these documents.`,
  );
  const format = formatOf(reader.schema);
  const params: Anthropic.MessageStreamParams = {
    model: OPUS,
    max_tokens: READER_MAX_TOKENS,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'medium', format },
    system: [
      { type: 'text', text: system, cache_control: { type: 'ephemeral' } },
    ],
    messages: [{ role: 'user', content: user }],
  };
  const name = `${inputs.ticker}__${reader.key}`;
  const done = await runCall({
    name,
    model: OPUS,
    endpoint: 'messages',
    effort: 'medium',
    maxTokens: READER_MAX_TOKENS,
    body: params,
    inputChars: user.length,
    send: () => client().messages.stream(params).finalMessage(),
  });
  const message = done.saved?.message;
  // Each quote must be in the filing text this reader was given.
  const source = normalizeQuote(sections.map((s) => s.text).join('\n'));
  const analysis = message
    ? analyse(message, reader.schema, (parsed) =>
        collectQuotes(parsed).map((quote) => ({ quote, texts: [source] })),
      )
    : null;
  const outcome: Outcome = {
    label: `${inputs.ticker} reader: ${reader.title}`,
    ticker: inputs.ticker,
    kind: reader.key,
    model: OPUS,
    done,
    analysis,
  };
  outcomes.push(outcome);
  describeOutcome(outcome);
  return outcome;
}

async function runToolChoiceCheck(): Promise<void> {
  log(
    '\n=== Forced tool_choice on claude-opus-5-5 (the spec expects a 400) ===',
  );
  const params: Anthropic.MessageCreateParamsNonStreaming = {
    model: OPUS,
    max_tokens: 1_024,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'low' },
    tools: [
      {
        name: 'record_note',
        description: 'Record a short note.',
        input_schema: {
          type: 'object',
          properties: { note: { type: 'string' } },
          required: ['note'],
        },
      },
    ],
    tool_choice: { type: 'any' },
    messages: [{ role: 'user', content: 'Record the note "ping".' }],
  };
  const done = await runCall({
    name: 'tool-choice-any',
    model: OPUS,
    endpoint: 'messages',
    effort: 'low',
    maxTokens: 1_024,
    body: params,
    inputChars: 0,
    send: () => client().messages.create(params),
    keepError: true,
  });
  const outcome: Outcome = {
    label: 'forced tool_choice any on claude-opus-5-5',
    ticker: '-',
    kind: 'tool-choice',
    model: OPUS,
    done,
    analysis: null,
  };
  outcomes.push(outcome);
  describeOutcome(outcome);
  const s = done.saved;
  if (!s) {
    log('   result: not run');
  } else if (s.outcome === 'error' && s.error?.status === 400) {
    log(`   result: 400 CONFIRMED. message: ${s.error.message}`);
  } else if (s.outcome === 'error') {
    log(
      `   result: NOT the expected 400: HTTP ${s.error?.status ?? '?'}: ${s.error?.message ?? ''}`,
    );
  } else {
    log(
      `   result: NO 400. The call succeeded (stop_reason ${s.message?.stop_reason ?? '?'}). The spec's claim is contradicted.`,
    );
  }
}

async function runSynthesis(
  ticker: string,
  readerOutcomes: Outcome[],
): Promise<void> {
  log(
    `\n=== Synthesis on ${ticker}: ${FABLE}, effort high, format and fallbacks in one request ===`,
  );
  const pieces: string[] = [];
  // What each reader said, value by value: a synthesis quote must come from
  // the reader it names, not from JSON keys or another reader.
  const readerTexts = new Map<string, string[]>();
  for (const key of READER_KEYS) {
    const o = readerOutcomes.find((r) => r.kind === key);
    const parsed = o?.analysis?.parse === 'ok' ? o.analysis.parsed : null;
    const body =
      parsed === null
        ? JSON.stringify({
            status: 'unavailable',
            reason: o?.analysis?.parse ?? 'the reader did not run',
          })
        : JSON.stringify(parsed, null, 1);
    readerTexts.set(key, parsed === null ? [] : stringValues(parsed));
    pieces.push(`<reader name="${key}">\n${body}\n</reader>`);
  }
  const user = `${pieces.join('\n\n')}\n\nGive your verdict as the JSON object.`;
  const format = formatOf(SynthesisOut);
  const params: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming = {
    model: FABLE,
    max_tokens: SYNTHESIS_MAX_TOKENS,
    betas: [BETA_FALLBACK],
    fallbacks: 'default',
    thinking: { type: 'adaptive' },
    output_config: { effort: 'high', format },
    system: [
      {
        type: 'text',
        text: SYNTHESIS_SYSTEM,
        cache_control: { type: 'ephemeral' },
      },
    ],
    messages: [{ role: 'user', content: user }],
  };
  const done = await runCall({
    name: `${ticker}__synthesis`,
    model: FABLE,
    endpoint: 'beta.messages',
    effort: 'high',
    maxTokens: SYNTHESIS_MAX_TOKENS,
    body: params,
    inputChars: user.length,
    send: () => client().beta.messages.stream(params).finalMessage(),
  });
  const message = done.saved?.message;
  const analysis = message
    ? analyse(message, SynthesisOut, (v) =>
        v.reasons.map((r) => ({
          quote: r.quote,
          texts: readerTexts.get(r.reader) ?? [],
        })),
      )
    : null;
  const outcome: Outcome = {
    label: `${ticker} synthesis`,
    ticker,
    kind: 'synthesis',
    model: FABLE,
    done,
    analysis,
  };
  outcomes.push(outcome);
  describeOutcome(outcome);
  if (message) {
    const hops = (message.usage.iterations ?? []).map(
      (i) => `${i.type}:${i.model ?? 'n/a'}`,
    );
    const blocks = message.content.filter((b) => b.type === 'fallback');
    log(`   requested model ${FABLE}; answering model ${message.model}`);
    log(`   usage.iterations: ${hops.join(', ') || 'none'}`);
    log(`   fallback blocks in content: ${blocks.length}`);
    const worked =
      analysis?.parse === 'ok' && message.stop_reason !== 'refusal';
    log(
      `   format and fallbacks in one request: ${done.saved?.outcome === 'message' ? 'the request was accepted (no 400)' : 'REJECTED'}; JSON ${worked ? 'parsed against the schema' : 'did not parse'}`,
    );
    if (analysis?.parse === 'ok') {
      const v = analysis.parsed as z.infer<typeof SynthesisOut>;
      log(
        `   verdict: ${v.verdict}: ${oneLine(v.verdict_in_one_sentence, 300)}`,
      );
      log(`   reasons: ${v.reasons.length}`);
    }
  }
}

// ── The report ────────────────────────────────────────────────────────────────

function printReport(): void {
  log('\n=== Per-call table (Task 0.5 copies from here) ===');
  log(
    '   input = input_tokens + cache read + cache write; dollars at the rates in OPUS_RATE and FABLE_RATE; parse = the response against its zod schema',
  );
  log(
    `   ${pad('call', 24)}${pad('in tok', 9)}${pad('out tok', 9)}${pad('think', 8)}${pad('latency', 9)}${pad('dollars', 10)}${pad('stop_reason', 13)}${pad('quotes', 9)}parse`,
  );
  for (const o of outcomes) {
    const s = o.done.saved;
    const a = o.analysis;
    const call = `${o.ticker} ${o.kind}`;
    if (!s || !s.message || !a) {
      const why = s?.error ? `HTTP ${s.error.status ?? '?'}` : 'not fetched';
      log(`   ${pad(call, 24)}${why}`);
      continue;
    }
    const parsedOk = a.parse === 'ok';
    const quotes = parsedOk ? `${a.quotesVerified}/${a.quotesTotal}` : '-';
    log(
      `   ${pad(call, 24)}${pad(String(a.tokens.input), 9)}${pad(String(a.tokens.output), 9)}${pad(String(a.tokens.thinking), 8)}${pad(seconds(s.latencyMs), 9)}${pad(usd(s.costUsd), 10)}${pad(a.stopReason, 13)}${pad(quotes, 9)}${parsedOk ? 'ok' : a.parse}`,
    );
  }

  log('\n=== Quotes: found in their source text, and how long they are ===');
  const groups: Array<[string, Analysis[]]> = [
    [
      'readers (against the filing text)',
      outcomes
        .filter((o) => o.kind !== 'synthesis')
        .flatMap((o) => (o.analysis?.parse === 'ok' ? [o.analysis] : [])),
    ],
    [
      'synthesis (against the named reader)',
      outcomes
        .filter((o) => o.kind === 'synthesis')
        .flatMap((o) => (o.analysis?.parse === 'ok' ? [o.analysis] : [])),
    ],
  ];
  for (const [title, list] of groups) {
    const total = list.reduce((n, a) => n + a.quotesTotal, 0);
    const found = list.reduce((n, a) => n + a.quotesVerified, 0);
    const words: QuoteWords = {
      under5: list.reduce((n, a) => n + a.quoteWords.under5, 0),
      over60: list.reduce((n, a) => n + a.quoteWords.over60, 0),
      max: list.reduce((m, a) => Math.max(m, a.quoteWords.max), 0),
    };
    log(`   ${title}: ${found} of ${total} found; ${describeWords(words)}`);
  }
  log(
    '   A short quote is easy to find by chance, so the count under 5 words shows how much of the "found" total is weak evidence; the prompt allows at most 60 words.',
  );

  log('\n=== Spend ===');
  for (const ticker of TICKERS) {
    const mine = outcomes.filter((o) => o.ticker === ticker && o.done.saved);
    const sum = mine.reduce((n, o) => n + (o.done.saved?.costUsd ?? 0), 0);
    const readers = mine
      .filter((o) => READER_KEYS.some((k) => k === o.kind))
      .reduce((n, o) => n + (o.done.saved?.costUsd ?? 0), 0);
    log(
      `   ${ticker}: five readers ${usd(readers)}; all calls on the ticker ${usd(sum)}`,
    );
  }
  const shown = outcomes.reduce((n, o) => n + (o.done.saved?.costUsd ?? 0), 0);
  log(
    `   every call shown above (saved responses, new or from disk): ${usd(shown)}`,
  );
  log(
    `   spend.log, all runs, what the cap counts: ${usd(spentSoFar())} of ${usd(SPEND_CAP_USD)}`,
  );

  log('\n=== Earnings-call reader: an ESTIMATE, not a measurement ===');
  log(
    `   An FMP transcript is not on the Basic key, so no call was made. The estimate takes the MD&A reader's cost per input token and applies it to a ${TRANSCRIPT_TOKENS}-token transcript.`,
  );
  const floor = (TRANSCRIPT_TOKENS * OPUS_RATE.input) / 1_000_000;
  const estimates: number[] = [];
  const buildUps: number[] = [];
  for (const o of outcomes.filter((x) => x.kind === 'mdna')) {
    const s = o.done.saved;
    const a = o.analysis;
    if (!s || !a || a.tokens.input === 0) continue;
    const perToken = s.costUsd / a.tokens.input;
    const est = perToken * TRANSCRIPT_TOKENS;
    estimates.push(est);
    const buildUp = floor + (a.tokens.output * OPUS_RATE.output) / 1_000_000;
    buildUps.push(buildUp);
    log(
      `   ${o.ticker}: MD&A reader ${usd(s.costUsd)} / ${a.tokens.input} input tokens = $${(perToken * 1_000_000).toFixed(2)} per million input tokens, all in; x ${TRANSCRIPT_TOKENS} = ${usd(est)} (estimate)`,
    );
    log(
      `      cross-check: ${TRANSCRIPT_TOKENS} input tokens ${usd(floor)} + this reader's ${a.tokens.output} output tokens (thinking included) ${usd(buildUp - floor)} = ${usd(buildUp)} (estimate)`,
    );
  }
  if (estimates.length > 0) {
    const mean = estimates.reduce((n, e) => n + e, 0) / estimates.length;
    log(
      `   estimate across ${estimates.length} tickers: ${usd(Math.min(...estimates))} to ${usd(Math.max(...estimates))}, mean ${usd(mean)} (estimate)`,
    );
    log(
      `   cross-check across ${buildUps.length} tickers: ${usd(Math.min(...buildUps))} to ${usd(Math.max(...buildUps))} (estimate)`,
    );
  }
  log(
    `   floor, input tokens only: ${TRANSCRIPT_TOKENS} x $${OPUS_RATE.input} per million = ${usd(floor)}.`,
  );
  log(
    "   The all-in figure spreads each MD&A call's output and thinking over its input tokens. Output barely grows with input, so a reader with a large input (JPM, O) gives a lower per-token figure than a 20,000-token input would; the ticker whose MD&A input is nearest 20,000 tokens is the closest match. Phase 5 measures it.",
  );
}

// ── Main ──────────────────────────────────────────────────────────────────────

log(`Stocks view Phase 0 probe: Claude pipeline, started ${RUN_STARTED}`);
log(`output dir: ${OUT_DIR}`);
log(
  `mode: ${OFFLINE ? 'offline (disk only)' : REFETCH ? 'refetch (network for every call)' : 'cache-first (network only for calls with no saved file)'}`,
);
log(`ANTHROPIC_API_KEY: ${apiKey ? 'set' : 'NOT set'}`);
log(`tickers: ${TICKERS.join(' ')}`);
log(
  `spend cap: ${usd(SPEND_CAP_USD)}; spend.log total at start: ${usd(spentSoFar())}`,
);

let exitCode = 0;
async function section(
  name: string,
  work: () => void | Promise<void>,
): Promise<void> {
  try {
    await work();
  } catch (err) {
    if (err instanceof SpendCapError || err instanceof KeyRejectedError) {
      throw err;
    }
    exitCode = 1;
    log(`\n${name} SECTION ABORTED: ${errorText(err)}`);
  }
}

async function main(): Promise<void> {
  const unknown = TICKERS.filter(
    (t) => !(ALL_TICKERS as readonly string[]).includes(t),
  );
  if (unknown.length > 0) {
    throw new Error(
      `unknown tickers ${unknown.join(',')}; use ${ALL_TICKERS.join(',')}`,
    );
  }
  const { manifest, root } = loadManifest();
  const bundles = new Map<string, Inputs>();
  await section('INPUTS', () => {
    log('\n=== Inputs from the EDGAR manifest ===');
    for (const ticker of TICKERS) {
      const filer = Object.values(manifest.filers).find(
        (f) => f.ticker === ticker,
      );
      if (!filer)
        throw new Error(`the manifest has no filer with ticker ${ticker}`);
      const { inputs, warnings } = buildInputs(filer, root);
      bundles.set(ticker, inputs);
      printInputs(inputs, warnings);
      saveMadeSections(inputs);
    }
  });
  await section('TOOL CHOICE', runToolChoiceCheck);
  for (const ticker of TICKERS) {
    const inputs = bundles.get(ticker);
    if (!inputs) continue;
    const readerOutcomes: Outcome[] = [];
    log(`\n=== ${ticker}: five readers on ${OPUS} ===`);
    // One section per reader: a failed reader does not skip the ones after it.
    for (const reader of READERS) {
      await section(
        `${ticker} ${reader.key.toUpperCase()} READER`,
        async () => {
          readerOutcomes.push(await runReader(inputs, reader));
        },
      );
    }
    if (ticker === 'AAPL') {
      await section('SYNTHESIS', () => runSynthesis(ticker, readerOutcomes));
    }
  }
  await section('REPORT', printReport);
}

try {
  await main();
} catch (err) {
  const stopped =
    err instanceof SpendCapError || err instanceof KeyRejectedError;
  exitCode = stopped ? 2 : 1;
  log(`\nSTOPPED: ${errorText(err)}`);
  // What was fetched before the stop is still worth printing.
  await section('REPORT', printReport);
}

log(`\nnetwork calls this run: ${networkCalls}`);
// Every run is kept: appended under a header, never overwritten.
const runKind =
  networkCalls === 0
    ? 'disk-only, 0 network calls'
    : `live, ${networkCalls} network call${networkCalls === 1 ? '' : 's'}`;
appendFileSync(
  RUN_LOG,
  `===== run started ${RUN_STARTED}: ${runKind}, exit code ${exitCode} =====\n${printed.join('\n')}\n\n`,
);
console.log(`\nrun log: ${RUN_LOG}`);
process.exit(exitCode);
