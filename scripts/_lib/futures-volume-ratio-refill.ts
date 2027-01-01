/**
 * Refill of the stored futures volume ratio (spec:
 * docs/superpowers/specs/2026-12-31-futures-volume-ratio-refill-design.md).
 * Logic for scripts/refill-futures-volume-ratio.ts; it lives here so vitest
 * covers it (scripts/_lib/**).
 *
 * Why. Until the 2026-12-31 fix the ratio divided part of a day by an average of
 * whole days, so stored values read far too low for most of a session.
 * `computeSnapshot` (api/_lib/futures-derive.ts) now compares like with like
 * for new rows. This gives the stored rows the same.
 *
 * The rule for a row. It is `computeSnapshot`'s, worked out from bars held in
 * memory (it makes five queries a row, far too many for the history), plus one
 * rule of the tool's own: a trade date before 2026-08-25 is NULL, because its
 * base sessions come from a series that rolled by calendar. The dry run asks
 * the real `computeSnapshot` about a sample and fails on any difference.
 *
 * The modes. A dry run writes a plan file and nothing to the database; the plan
 * is also the undo file. `--apply` writes the plan's new values, only where a
 * row still holds the value the dry run read. `--undo` writes the old values
 * back the same way.
 */

import { resolve } from 'node:path';
import { parseArgs as parseNodeArgs } from 'node:util';
import { z } from 'zod';

import { getDb } from '../../api/_lib/db.js';
import {
  computeSnapshot,
  FUTURES_SYMBOLS,
  type FuturesSymbol,
} from '../../api/_lib/futures-derive.js';
import {
  cashSessionMinutes,
  getEarlyCloseHourET,
  isTradingDay,
  priorTradingDay,
} from '../../src/data/marketHours.js';
import {
  etWallClockToUtcIso,
  getCTDateStr,
  getCTTime,
  getETDateStr,
  getETMarketOpenUtcIso,
} from '../../src/utils/timezone.js';
import {
  databaseOf,
  requireSameDatabase,
  requireUsableDatabase,
} from './db-host.js';
import { neonAsleep } from './flow-sign-repair.js';
import { readFileAs, writeNewFileAt } from './repair-files.js';

type Sql = ReturnType<typeof getDb>;

// ── The rule's numbers ──────────────────────────────────────

// `computeSnapshot` keeps its constants private, so these five are a second
// copy of them.

/** Oldest the newest bar may be; pinned by the app check and the parity test. */
const MAX_BAR_AGE_MS = 15 * 60_000;
/** A bar is visible once its minute closed; pinned by the same two. */
const BAR_CLOSE_LAG_MS = 60_000;
/** Full cash sessions in the base; pinned by the same two. */
const BASELINE_SESSIONS = 20;
/** Fewest of those with a bar in the stretch; pinned by the same two. */
const MIN_SESSIONS = 10;
/** Of today's cash minutes so far, the percent with a bar; pinned by both. */
const MIN_TODAY_BARS_PCT = 90;

/** The first trade date whose base bars the front-month repair checked. */
const FIRST_TRADE_DATE = '2026-08-25';

// ── The tool's numbers ──────────────────────────────────────

/** A base session is listed under this percent of its cash minutes. */
const THIN_BARS_PCT = 90;
/** Or under this share of the median cash volume of the 20 before it. */
const THIN_VOLUME_SHARE = 0.5;
const DAYS_PER_QUERY = 20;
const PAGE_ROWS = 10_000;
const WRITE_BATCH = 500;
const SAMPLE_WITH_RATIO = 15;
const SAMPLE_NULL = 5;
const CHECKS_AT_ONCE = 6;
const LISTED = 10;
const LARGEST = 3;
/** The monthly median reads the rows from 08:45 to 15:00 CT. */
const MEDIAN_FROM_CT = 8 * 60 + 45;
const MEDIAN_TO_CT = 15 * 60;
/** No run from 08:15 up to 15:30 CT on a trading day. */
const SESSION_FROM_CT = 8 * 60 + 15;
const SESSION_TO_CT = 15 * 60 + 30;

// ── The sessions ────────────────────────────────────────────

const baseDates = new Map<string, readonly string[]>();

/**
 * The full cash sessions before `date`, nearest first: trading days that are no
 * early close, as many as the base holds.
 */
function fullSessionsBefore(date: string): readonly string[] {
  const known = baseDates.get(date);
  if (known) return known;
  const found: string[] = [];
  let day = date;
  while (found.length < BASELINE_SESSIONS) {
    day = priorTradingDay(day);
    if (getEarlyCloseHourET(day) == null) found.push(day);
  }
  baseDates.set(date, found);
  return found;
}

/** 2026-07-28, the first base session of all: no bar before it is read. */
const FIRST_BAR_DATE = fullSessionsBefore(FIRST_TRADE_DATE).at(-1)!;

/** The trading days from `first` to `last`, both included. */
function tradingDaysFrom(first: string, last: string): string[] {
  const days: string[] = [];
  const day = new Date(`${first}T12:00:00Z`);
  for (let date = first; date <= last;) {
    if (isTradingDay(date)) days.push(date);
    day.setUTCDate(day.getUTCDate() + 1);
    date = day.toISOString().slice(0, 10);
  }
  return days;
}

/** The bars of one trading day, from 9:30 ET to the next ET midnight. */
export interface SessionBars {
  /** 9:30 ET, epoch ms. */
  open: number;
  /** 390, or 210 on an early close. */
  cashMinutes: number;
  /** Bar starts, epoch ms, ascending. */
  ts: number[];
  /** `running[i]` is the volume of bars 0 to i. */
  running: number[];
}

type Sessions = ReadonlyMap<string, SessionBars>;

/** Index of the last entry of ascending `ts` at or before `at`; -1 if none. */
function lastAtOrBefore(ts: readonly number[], at: number): number {
  let low = 0;
  let high = ts.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (ts[mid]! <= at) low = mid + 1;
    else high = mid;
  }
  return low - 1;
}

/** Volume from the open through `end`; null when no bar is in the stretch. */
function volumeThrough(session: SessionBars, end: number): number | null {
  return session.running[lastAtOrBefore(session.ts, end)] ?? null;
}

/** The last millisecond of the cash session. */
const cashEnd = (session: SessionBars): number =>
  session.open + session.cashMinutes * 60_000 - 1;

// ── The rule for one row ────────────────────────────────────

const NULL_REASONS = [
  'before 08-25',
  'not a trading day',
  'no bar yet',
  'stale bar',
  'fewer than 10 sessions',
  'an average of 0',
  "under 90% of today's bars",
] as const;

type NullReason = (typeof NULL_REASONS)[number];

/** What the rule gives a moment, and the ET date it counts as. */
export type Answer =
  | { date: string; ratio: number; reason: null }
  | { date: string; ratio: null; reason: NullReason };

/** The ratio of a row at `at` (epoch ms), from one root's bars. */
export function ratioAt(sessions: Sessions, at: number): Answer {
  const date = getETDateStr(new Date(at));
  const none = (reason: NullReason): Answer => ({ date, ratio: null, reason });
  if (date < FIRST_TRADE_DATE) return none('before 08-25');
  if (!isTradingDay(date)) return none('not a trading day');

  const today = sessions.get(date);
  const newest = today ? lastAtOrBefore(today.ts, at - BAR_CLOSE_LAG_MS) : -1;
  if (!today || newest < 0) return none('no bar yet');
  const latest = today.ts[newest]!;
  if (at - latest > MAX_BAR_AGE_MS) return none('stale bar');

  // Each past session over as many minutes after its own open.
  const elapsed = latest - today.open;
  let total = 0;
  let count = 0;
  for (const day of fullSessionsBefore(date)) {
    const past = sessions.get(day);
    const volume = past ? volumeThrough(past, past.open + elapsed) : null;
    if (volume === null) continue;
    total += volume;
    count += 1;
  }
  if (count < MIN_SESSIONS) return none('fewer than 10 sessions');
  const average = total / count;
  if (average <= 0) return none('an average of 0');

  const cashBars =
    lastAtOrBefore(today.ts, Math.min(latest, cashEnd(today))) + 1;
  const expected = Math.min(today.cashMinutes, elapsed / 60_000 + 1);
  if (cashBars * 100 < expected * MIN_TODAY_BARS_PCT) {
    return none("under 90% of today's bars");
  }
  return { date, ratio: today.running[newest]! / average, reason: null };
}

/**
 * `ratio` as the column keeps what the cron sends: NUMERIC(8,4) rounds the
 * number's decimal text, halves up. `toFixed` rounds the binary value instead,
 * and differs on a half.
 */
export function asStored(ratio: number): string {
  const [digits, exponent = '0'] = String(ratio).split('e');
  const units = Math.round(Number(`${digits}e${Number(exponent) + 4}`));
  return (units / 10_000).toFixed(4);
}

// ── The clock and the arguments ─────────────────────────────

/**
 * Refuse the hours the tool must not query in. `allowNight` lifts the overnight
 * refusal only: an owner-approved run wakes Neon on purpose.
 */
export function refuseWindow(now: Date, allowNight = false): void {
  if (!allowNight && neonAsleep(now)) {
    throw new Error(
      'Refusing to run between 18:00 and 05:00 CT: Neon sleeps overnight and a query would wake it. Run it in daytime, or pass --allow-night for an owner-approved overnight run. Nothing was read or written.',
    );
  }
  const { hour, minute } = getCTTime(now);
  const minutes = hour * 60 + minute;
  if (
    isTradingDay(getETDateStr(now)) &&
    minutes >= SESSION_FROM_CT &&
    minutes < SESSION_TO_CT
  ) {
    throw new Error(
      'Refusing to run 08:15–15:30 CT on a trading day: the session is writing futures_bars and futures_snapshots then. Nothing was read or written.',
    );
  }
}

const USAGE = `Usage: npx tsx scripts/refill-futures-volume-ratio.ts --before <ISO instant> --plan-out <new file>
       npx tsx scripts/refill-futures-volume-ratio.ts --apply --plan <dry-run file>
       npx tsx scripts/refill-futures-volume-ratio.ts --undo --plan <dry-run file>
Each also takes --allow-night: run 18:00 to 05:00 CT too (owner-approved only).`;

/** A date and a time of day with a zone: `Date.parse` takes far more. */
const ISO_INSTANT =
  /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;

export type Args = { allowNight: boolean } & (
  | { mode: 'dry-run'; before: string; planOut: string }
  | { mode: 'apply' | 'undo'; planFile: string }
);

function badArguments(why: string): Error {
  return new Error(`${why}\n${USAGE}`);
}

function flagsOf(argv: string[]) {
  try {
    return parseNodeArgs({
      args: argv,
      options: {
        before: { type: 'string' },
        'plan-out': { type: 'string' },
        apply: { type: 'boolean' },
        undo: { type: 'boolean' },
        plan: { type: 'string' },
        'allow-night': { type: 'boolean' },
      },
    }).values;
  } catch (err) {
    throw badArguments(err instanceof Error ? err.message : String(err));
  }
}

export function parseArgs(argv: string[]): Args {
  const flags = flagsOf(argv);
  const { before, 'plan-out': planOut, apply, undo, plan } = flags;
  const allowNight = flags['allow-night'] ?? false;
  if (apply || undo) {
    if ((apply && undo) || plan == null || before != null || planOut != null) {
      throw badArguments(
        '--apply and --undo each take --plan and no dry-run flag.',
      );
    }
    return { mode: apply ? 'apply' : 'undo', planFile: plan, allowNight };
  }
  if (before == null || planOut == null || plan != null) {
    throw badArguments('A dry run takes --before and --plan-out.');
  }
  if (!ISO_INSTANT.test(before) || Number.isNaN(Date.parse(before))) {
    throw badArguments(
      `--before must be an instant with its time zone, such as 2026-12-31T22:00:00Z (got "${before}")`,
    );
  }
  return {
    mode: 'dry-run',
    before: new Date(before).toISOString(),
    planOut,
    allowNight,
  };
}

// ── The plan file ───────────────────────────────────────────

/** A stored value as the column's text. */
const Value = z.string().nullable();

const PlanSchema = z.object({
  database: z.string(),
  before: z.string(),
  /** Per root, the rows that change, as [id, before, after]. */
  roots: z.record(
    z.enum(FUTURES_SYMBOLS),
    z.array(z.tuple([z.number().int(), Value, Value])),
  ),
});

export type Plan = z.infer<typeof PlanSchema>;
type Change = Plan['roots'][FuturesSymbol][number];

/** The plan is the undo file, so it must outlive a worktree. */
function refuseWorktreePath(planOut: string): void {
  const file = resolve(planOut);
  if (file.split(/[\\/]/).includes('.worktrees')) {
    throw new Error(
      `--plan-out ${file} is inside a .worktrees folder, and removing a worktree deletes its ignored files. The plan is also the undo file: put it in the main checkout's docs/tmp/futures-volume-ratio-refill/. Nothing was read or written.`,
    );
  }
}

// ── The reads ───────────────────────────────────────────────

/** One root's bars of `days`, about 20 days a query. */
async function loadSessions(
  sql: Sql,
  symbol: FuturesSymbol,
  days: readonly string[],
): Promise<Map<string, SessionBars>> {
  const sessions = new Map<string, SessionBars>();
  for (let i = 0; i < days.length; i += DAYS_PER_QUERY) {
    const chunk = days.slice(i, i + DAYS_PER_QUERY);
    const opens = chunk.map((day) => getETMarketOpenUtcIso(day)!);
    const ends = chunk.map((day) => etWallClockToUtcIso(day, 24 * 60)!);
    for (const [j, day] of chunk.entries()) {
      sessions.set(day, {
        open: Date.parse(opens[j]!),
        cashMinutes: cashSessionMinutes(day),
        ts: [],
        running: [],
      });
    }
    const bars = (await sql`
      SELECT w.day, EXTRACT(EPOCH FROM b.ts)::float8 AS epoch,
             b.volume::float8 AS volume
        FROM unnest(${chunk}::text[], ${opens}::timestamptz[],
                    ${ends}::timestamptz[]) AS w(day, from_ts, to_ts)
        JOIN futures_bars b
          ON b.symbol = ${symbol} AND b.ts >= w.from_ts AND b.ts < w.to_ts
       ORDER BY b.ts
    `) as Array<{ day: string; epoch: number; volume: number }>;
    for (const bar of bars) {
      if (bar.epoch % 60 !== 0) {
        const at = new Date(bar.epoch * 1000).toISOString();
        throw new Error(
          `futures_bars ${symbol} ${at} is not on a whole minute, so the tool's stretches would not be the app's. Nothing was written.`,
        );
      }
      const session = sessions.get(bar.day)!;
      session.ts.push(bar.epoch * 1000);
      session.running.push((session.running.at(-1) ?? 0) + bar.volume);
    }
  }
  return sessions;
}

interface StoredRow {
  id: number;
  symbol: FuturesSymbol;
  at_ms: number;
  trade_date: string;
  ratio: string | null;
}

/** The app's rows before `before`, paged by id. */
async function* storedRows(
  sql: Sql,
  before: string,
): AsyncGenerator<StoredRow> {
  let last = 0;
  for (;;) {
    const page = (await sql`
      SELECT id, symbol, (EXTRACT(EPOCH FROM ts) * 1000)::float8 AS at_ms,
             trade_date::text AS trade_date, volume_ratio::text AS ratio
        FROM futures_snapshots
       WHERE id > ${last} AND ts < ${before}
         AND symbol = ANY(${[...FUTURES_SYMBOLS]}::text[])
       ORDER BY id
       LIMIT ${PAGE_ROWS}
    `) as StoredRow[];
    if (page.length === 0) return;
    yield* page;
    last = page.at(-1)!.id;
  }
}

// ── The report ──────────────────────────────────────────────

interface BaseSession {
  date: string;
  bars: number;
  /** Of the median cash volume it is set against; null when that is 0. */
  share: number | null;
}

interface Roll {
  date: string;
  from: string;
  to: string;
  share: number | null;
}

interface RootReport {
  symbol: FuturesSymbol;
  read: number;
  changed: number;
  fromNull: number;
  unchanged: number;
  toNull: Record<NullReason, number>;
  months: Array<{ month: string; rows: number; median: number }>;
  largest: Array<{ ratio: number; at: number }>;
  baseSessions: BaseSession[];
  rolls: Roll[];
  wrongDates: { rows: number; first: string[] };
}

interface OtherSymbol {
  symbol: string;
  rows: number;
  withRatio: number;
}

export interface DryRunResult {
  database: string;
  planFile: string;
  plan: Plan;
  roots: RootReport[];
  others: OtherSymbol[];
  checked: number;
}

/** A row the app is asked about. */
interface Sample {
  id: number;
  symbol: FuturesSymbol;
  date: string;
  at: number;
  after: string | null;
}

/** What one root's rows add up to. */
interface Tally {
  sessions: Sessions;
  report: RootReport;
  changes: Change[];
  monthly: Map<string, number[]>;
  withRatio: Sample[];
  nullAfterOpen: Sample[];
}

function newTally(symbol: FuturesSymbol, sessions: Sessions): Tally {
  return {
    sessions,
    report: {
      symbol,
      read: 0,
      changed: 0,
      fromNull: 0,
      unchanged: 0,
      toNull: Object.fromEntries(
        NULL_REASONS.map((reason) => [reason, 0]),
      ) as Record<NullReason, number>,
      months: [],
      largest: [],
      baseSessions: [],
      rolls: [],
      wrongDates: { rows: 0, first: [] },
    },
    changes: [],
    monthly: new Map(),
    withRatio: [],
    nullAfterOpen: [],
  };
}

function countChange(tally: Tally, row: StoredRow, answer: Answer): void {
  const { report } = tally;
  const after = answer.ratio === null ? null : asStored(answer.ratio);
  if (row.ratio === after) {
    report.unchanged += 1;
    return;
  }
  tally.changes.push([row.id, row.ratio, after]);
  if (answer.ratio === null) report.toNull[answer.reason] += 1;
  else if (row.ratio === null) report.fromNull += 1;
  else report.changed += 1;
}

function tallyRow(tally: Tally, row: StoredRow): void {
  const { report } = tally;
  const answer = ratioAt(tally.sessions, row.at_ms);
  const { date, ratio } = answer;
  report.read += 1;
  countChange(tally, row, answer);

  if (row.trade_date !== date) {
    report.wrongDates.rows += 1;
    if (report.wrongDates.first.length < LISTED) {
      report.wrongDates.first.push(
        `id ${row.id}: trade_date ${row.trade_date}, ts on ET date ${date}`,
      );
    }
  }

  const ct = getCTTime(new Date(row.at_ms));
  const ctMinutes = ct.hour * 60 + ct.minute;
  const sample = {
    id: row.id,
    symbol: row.symbol,
    date,
    at: row.at_ms,
    after: ratio === null ? null : asStored(ratio),
  };
  if (ratio === null) {
    // Against the session's own open: a CT clock belongs to another date than
    // the ET one for an hour each night.
    const session = tally.sessions.get(date);
    if (date >= FIRST_TRADE_DATE && session && row.at_ms >= session.open) {
      tally.nullAfterOpen.push(sample);
    }
    return;
  }
  tally.withRatio.push(sample);
  if (ctMinutes >= MEDIAN_FROM_CT && ctMinutes <= MEDIAN_TO_CT) {
    const month = date.slice(0, 7);
    const values = tally.monthly.get(month);
    if (values) values.push(ratio);
    else tally.monthly.set(month, [ratio]);
  }
  const { largest } = report;
  if (largest.length < LARGEST || ratio > largest.at(-1)!.ratio) {
    largest.push({ ratio, at: row.at_ms });
    largest.sort((a, b) => b.ratio - a.ratio);
    largest.splice(LARGEST);
  }
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** The session's cash volume against the median of `dates`. */
function shareOf(
  sessions: Sessions,
  date: string,
  dates: readonly string[],
): number | null {
  const cashVolume = (day: string): number => {
    const session = sessions.get(day)!;
    return volumeThrough(session, cashEnd(session)) ?? 0;
  };
  const middle = median(dates.map(cashVolume));
  return middle > 0 ? cashVolume(date) / middle : null;
}

/** The full sessions with a hole or thin volume: the base counts them. */
function thinSessions(
  sessions: Sessions,
  days: readonly string[],
): BaseSession[] {
  const thin: BaseSession[] = [];
  for (const date of days) {
    if (getEarlyCloseHourET(date) != null) continue;
    const session = sessions.get(date)!;
    const bars = lastAtOrBefore(session.ts, cashEnd(session)) + 1;
    // The first 20 sessions have none before them here: they are set against
    // the 20 of them together.
    const against = date < FIRST_TRADE_DATE ? FIRST_TRADE_DATE : date;
    const share = shareOf(sessions, date, fullSessionsBefore(against));
    if (
      bars * 100 < session.cashMinutes * THIN_BARS_PCT ||
      (share !== null && share < THIN_VOLUME_SHARE)
    ) {
      thin.push({ date, bars, share });
    }
  }
  return thin;
}

interface FrontMonth {
  product: FuturesSymbol;
  day: string;
  contract: string;
}

/** The last session before each change of contract. */
function rollDays(
  sessions: Sessions,
  decided: readonly FrontMonth[],
  lastDate: string,
): Roll[] {
  const onSessions = decided.filter((row) => isTradingDay(row.day));
  const rolls: Roll[] = [];
  for (const [i, { day, contract }] of onSessions.entries()) {
    const next = onSessions[i + 1];
    if (!next || next.contract === contract || day > lastDate) continue;
    const share = shareOf(sessions, day, fullSessionsBefore(day));
    rolls.push({ date: day, from: contract, to: next.contract, share });
  }
  return rolls;
}

// ── The check against the app ───────────────────────────────

/** `want` entries of `list`, spread evenly over it; all of a short one. */
function spread<T>(list: readonly T[], want: number): T[] {
  const n = Math.min(want, list.length);
  return Array.from(
    { length: n },
    (_, i) => list[Math.floor((i * list.length) / n)]!,
  );
}

/** A clock time in CT, as the report prints it. */
function ctStamp(at: number): string {
  const instant = new Date(at);
  const { hour, minute } = getCTTime(instant);
  const clock = [hour, minute].map((n) => String(n).padStart(2, '0'));
  return `${getCTDateStr(instant)} ${clock.join(':')} CT`;
}

/** Ask `computeSnapshot` about each sample; any difference fails the run. */
async function checkAgainstApp(samples: readonly Sample[]): Promise<void> {
  const differing: string[] = [];
  const check = async (sample: Sample): Promise<void> => {
    const got = await computeSnapshot(
      sample.symbol,
      sample.date,
      new Date(sample.at),
    );
    const ratio = got.kind === 'fresh' ? got.snapshot.volumeRatio : null;
    const app = ratio === null ? null : asStored(ratio);
    if (app === sample.after) return;
    differing.push(
      `id ${sample.id} ${sample.symbol} ${ctStamp(sample.at)}: the tool gives ${sample.after ?? 'NULL'}, the app ${app ?? 'NULL'}`,
    );
  };
  for (let i = 0; i < samples.length; i += CHECKS_AT_ONCE) {
    await Promise.all(samples.slice(i, i + CHECKS_AT_ONCE).map(check));
  }
  if (differing.length > 0) {
    const named = differing.slice(0, LISTED).join('\n  ');
    throw new Error(
      `The check against computeSnapshot failed on ${differing.length} of ${samples.length} rows, so no plan file was written:\n  ${named}`,
    );
  }
}

// ── The dry run ─────────────────────────────────────────────

export async function runDryRun({
  before,
  planOut,
  allowNight = false,
}: {
  before: string;
  planOut: string;
  allowNight?: boolean;
}): Promise<DryRunResult> {
  refuseWindow(new Date(), allowNight);
  requireUsableDatabase();
  refuseWorktreePath(planOut);

  const sql = getDb();
  const lastDate = getETDateStr(new Date(before));
  // The first 20 base sessions are set against each other, so all of them are
  // read even when the rows end before them.
  const loadThrough = lastDate > FIRST_TRADE_DATE ? lastDate : FIRST_TRADE_DATE;
  const days = tradingDaysFrom(FIRST_BAR_DATE, loadThrough);
  const tallies = new Map<FuturesSymbol, Tally>();
  for (const symbol of FUTURES_SYMBOLS) {
    const sessions = await loadSessions(sql, symbol, days);
    tallies.set(symbol, newTally(symbol, sessions));
  }
  for await (const row of storedRows(sql, before)) {
    tallyRow(tallies.get(row.symbol)!, row);
  }

  const decided = (await sql`
    SELECT product, trade_date::text AS day, contract
      FROM futures_front_month
     WHERE product = ANY(${[...FUTURES_SYMBOLS]}::text[])
       AND trade_date >= ${FIRST_TRADE_DATE}
     ORDER BY product, trade_date
  `) as FrontMonth[];
  const others = (await sql`
    SELECT symbol, COUNT(*)::int AS rows,
           COUNT(volume_ratio)::int AS "withRatio"
      FROM futures_snapshots
     WHERE ts < ${before}
       AND NOT (symbol = ANY(${[...FUTURES_SYMBOLS]}::text[]))
     GROUP BY symbol
     ORDER BY symbol
  `) as OtherSymbol[];

  const samples: Sample[] = [];
  // A base session is one before the last date a row can have.
  const baseDays = days.filter((day) => day < lastDate);
  const changes: Partial<Plan['roots']> = {};
  const roots = FUTURES_SYMBOLS.map((symbol) => {
    const tally = tallies.get(symbol)!;
    const { report, sessions } = tally;
    changes[symbol] = tally.changes;
    samples.push(
      ...spread(tally.withRatio, SAMPLE_WITH_RATIO),
      ...spread(tally.nullAfterOpen, SAMPLE_NULL),
    );
    report.months = [...tally.monthly]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, values]) => ({
        month,
        rows: values.length,
        median: median(values),
      }));
    report.baseSessions = thinSessions(sessions, baseDays);
    report.rolls = rollDays(
      sessions,
      decided.filter((row) => row.product === symbol),
      lastDate,
    );
    return report;
  });
  await checkAgainstApp(samples);

  // Named only now that queries on it have succeeded.
  const database = databaseOf(process.env.DATABASE_URL);
  const plan: Plan = { database, before, roots: changes as Plan['roots'] };
  const planFile = writeNewFileAt(planOut, plan);
  return {
    database,
    planFile,
    plan,
    roots,
    others,
    checked: samples.length,
  };
}

// ── Apply and undo ──────────────────────────────────────────

export interface WriteResult {
  database: string;
  mode: 'apply' | 'undo';
  planned: number;
  /** Rows now holding the value this run writes. */
  atTarget: number;
  /** Rows still holding the value it writes over. */
  atSource: number;
  /** Rows holding another value, or gone. */
  neither: number;
  /** Up to 10 of the rows not at their target. */
  named: string[];
}

/** Write a plan one way, then read every planned row back. */
async function writePlan(
  mode: WriteResult['mode'],
  planFile: string,
  allowNight: boolean,
): Promise<WriteResult> {
  refuseWindow(new Date(), allowNight);
  requireUsableDatabase();
  const plan = readFileAs(planFile, PlanSchema, 'dry-run plan');
  requireSameDatabase(planFile, plan.database);
  const writes = FUTURES_SYMBOLS.flatMap((symbol) => plan.roots[symbol]).map(
    ([id, before, after]) =>
      mode === 'apply'
        ? { id, from: before, to: after }
        : { id, from: after, to: before },
  );
  const batches: Array<typeof writes> = [];
  for (let i = 0; i < writes.length; i += WRITE_BATCH) {
    batches.push(writes.slice(i, i + WRITE_BATCH));
  }

  const sql = getDb();
  for (const [i, batch] of batches.entries()) {
    try {
      await sql`
        UPDATE futures_snapshots s SET volume_ratio = u.new_value
          FROM unnest(${batch.map((w) => w.id)}::int[],
                      ${batch.map((w) => w.from)}::numeric[],
                      ${batch.map((w) => w.to)}::numeric[])
            AS u(id, old_value, new_value)
         WHERE s.id = u.id
           AND s.volume_ratio IS NOT DISTINCT FROM u.old_value
      `;
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new Error(
        `${why}. Stopped at batch ${i + 1} of ${batches.length}. Run --${mode} again: rows already written count as done.`,
        { cause: err },
      );
    }
  }

  const held = new Map<number, string | null>();
  try {
    for (const batch of batches) {
      const rows = (await sql`
        SELECT id, volume_ratio::text AS ratio
          FROM futures_snapshots
         WHERE id = ANY(${batch.map((w) => w.id)}::int[])
      `) as Array<{ id: number; ratio: string | null }>;
      for (const row of rows) held.set(row.id, row.ratio);
    }
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${why}. Every batch was written, but reading the rows back failed. Run --${mode} again: rows already written count as done.`,
      { cause: err },
    );
  }
  const result: WriteResult = {
    database: plan.database,
    mode,
    planned: writes.length,
    atTarget: 0,
    atSource: 0,
    neither: 0,
    named: [],
  };
  for (const { id, from, to } of writes) {
    const value = held.get(id);
    if (value === to) {
      result.atTarget += 1;
      continue;
    }
    if (value === from) result.atSource += 1;
    else result.neither += 1;
    if (result.named.length < LISTED) {
      const stored = value ?? 'NULL';
      const holds = value === undefined ? 'no such row' : `holds ${stored}`;
      result.named.push(`id ${id} (${holds})`);
    }
  }
  return result;
}

export const runApply = (
  planFile: string,
  allowNight = false,
): Promise<WriteResult> => writePlan('apply', planFile, allowNight);

export const runUndo = (
  planFile: string,
  allowNight = false,
): Promise<WriteResult> => writePlan('undo', planFile, allowNight);

/** 0 only when every planned row holds the value the run writes. */
export function exitCodeOfWrite(result: WriteResult): 0 | 1 {
  return result.atTarget === result.planned ? 0 : 1;
}

// ── What is printed ─────────────────────────────────────────

const count = (n: number): string => n.toLocaleString('en-US');

const times = (share: number | null): string =>
  share === null ? 'no volume to compare with' : `${share.toFixed(2)}x`;

const listed = (items: string[]): string => items.join(', ') || 'none';

function formatRoot(root: RootReport): string[] {
  const nulled = NULL_REASONS.reduce((n, reason) => n + root.toNull[reason], 0);
  const reasons = NULL_REASONS.map(
    (reason) => `${reason} ${count(root.toNull[reason])}`,
  );
  const months = root.months.map(
    (m) => `${m.month} ${m.median.toFixed(2)} (${count(m.rows)} rows)`,
  );
  const largest = root.largest.map(
    (l) => `${asStored(l.ratio)} at ${ctStamp(l.at)}`,
  );
  return [
    `${root.symbol}: ${count(root.read)} rows read`,
    `  value changed ${count(root.changed)}; NULL to value ${count(root.fromNull)}; unchanged ${count(root.unchanged)}`,
    `  value to NULL ${count(nulled)}: ${reasons.join(', ')}`,
    `  median new ratio, 08:45 to 15:00 CT rows: ${listed(months)}`,
    `  largest new ratios: ${listed(largest)}`,
    `  base sessions to read (bars in under ${THIN_BARS_PCT}% of the cash minutes, or under half the median cash volume): ${root.baseSessions.length}`,
    ...root.baseSessions.map(
      (s) =>
        `    ${s.date}: bars in ${s.bars} cash minutes, volume ${times(s.share)} the median`,
    ),
    `  roll days since 08-25 (cash volume against the median of the 20 before): ${root.rolls.length}`,
    ...root.rolls.map(
      (r) => `    ${r.date} ${r.from} to ${r.to}: ${times(r.share)}`,
    ),
    `  rows whose trade_date is not the ET date of ts: ${root.wrongDates.rows}`,
    ...root.wrongDates.first.map((line) => `    ${line}`),
  ];
}

export function formatDryRun(result: DryRunResult): string {
  const planned = Object.values(result.plan.roots).flat().length;
  const others = result.others.map(
    (o) => `${o.symbol} ${count(o.rows)} (${count(o.withRatio)} with a ratio)`,
  );
  return [
    `Plan file: ${result.planFile}`,
    `${count(planned)} rows would change (rows before ${result.plan.before}).`,
    ...result.roots.flatMap((root) => ['', ...formatRoot(root)]),
    '',
    `Rows of other symbols, left alone: ${listed(others)}`,
    `Checked against computeSnapshot: ${result.checked} rows, all agree.`,
  ].join('\n');
}

export function formatWrite(result: WriteResult): string {
  const undo = result.mode === 'undo';
  const lines = [
    `${undo ? 'Undid' : 'Applied'} a plan of ${count(result.planned)} rows.`,
    `  now ${undo ? 'back at the old' : 'at the new'} value: ${count(result.atTarget)}`,
    `  still at the ${undo ? 'new' : 'old'} value: ${count(result.atSource)}`,
    `  neither: ${count(result.neither)}`,
  ];
  if (result.named.length > 0) {
    lines.push(`  Not done, up to ${LISTED}: ${result.named.join(', ')}`);
  }
  return lines.join('\n');
}
