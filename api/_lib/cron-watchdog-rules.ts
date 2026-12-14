/**
 * The cron watchdog's decision rules, as pure functions of what it has read:
 * which gaps between a job's runs are misses, which "still running" markers
 * are stale, and each job's `since`. It reads no Redis, sends nothing to Sentry
 * and has no clock: the caller passes `nowMs`. The handler reads and writes the
 * state and files the events.
 *
 * Gaps are counted in ticks of the job's `vercel.json` crontabs (UTC) with
 * `countTicks`. A start belongs to the latest tick at or before it, with
 * `TICK_SLOP_MS` of grace for a function clock that runs behind the scheduler's.
 *
 * Spec: docs/superpowers/specs/2026-12-12-cron-monitor-trim.md, Phase 1d items
 * 3.1 (the history, malformed state), 3.2 (gaps and misses), 3.4 (the
 * incident's name), 3.5 (the stale marker) and 4 (`since`).
 */

import { countTicks, nextTick, previousTick } from './crontab.js';

/** A run due in the last 5 minutes may still be starting: the monitors' margin. */
export const MISS_MARGIN_MS = 5 * 60_000;

/** Lets at least two watchdog runs check a closed gap, so one skipped run loses none. */
export const GAP_LOOKBACK_MS = 30 * 60_000;

/** A function clock can run slightly behind the scheduler's; keep well under a minute. */
export const TICK_SLOP_MS = 5_000;

/** Longer than the longest `maxDuration` in vercel.json (800 s): no live run is that old. */
export const UNFINISHED_AFTER_MS = 15 * 60_000;

/** The `cron:sched:<job>` value (item 4). */
export interface SchedEntry {
  /** The job's crontabs, sorted and joined with `|` (`crontabsString`). */
  crontabs: string;
  /** The first tick the watchdog holds the job to, in ms. */
  since: number;
}

/**
 * A stored value read back. `value` is `null` when nothing is stored or it is
 * unusable; `malformed` tells the two apart, so the caller logs the second at
 * `warn` with its key (item 3.1, "Malformed state").
 */
export interface Parsed<T> {
  value: T | null;
  malformed: boolean;
}

export interface ParsedHistory {
  /** Start times in ms, oldest first, each value once. */
  starts: number[];
  /** How many values were not a time within the `Date` range and were left out. */
  skipped: number;
}

/** A gap of `k` or more ticks with no run credited to them. */
export interface CronMiss {
  /**
   * The start just before the gap, which names the incident (item 3.4); `null`
   * for an empty history, which the caller writes as `none`.
   */
  startBeforeMs: number | null;
  /** The gap's ticks at or after `since`, `k` or more. */
  missed: number;
  /** The earliest of those ticks. */
  firstTickMs: number;
  /** The latest of those ticks. */
  lastTickMs: number;
  /** The start that ended the gap, or `null` for an open gap. */
  startAfterMs: number | null;
  open: boolean;
}

export interface MissInput {
  crontabs: readonly string[];
  /** Failed runs in a row that open an incident, `cronAlertThreshold(job)`. */
  k: number;
  /** The job's current `since`: ticks earlier than it never count. */
  since: number;
  /**
   * The job's start times in ms, in any order: `findMisses` sorts them and
   * reads a repeated value as one start (item 3.1). `parseRunHistory` leaves
   * out the values that are not numbers.
   */
  starts: readonly number[];
  nowMs: number;
}

export interface StaleMarkerInput {
  crontabs: readonly string[];
  k: number;
  /** The parsed marker: when the earliest unended run began. */
  markerMs: number;
  nowMs: number;
}

export interface SinceInput {
  job: string;
  crontabs: readonly string[];
  /** The parsed `cron:sched:<job>` entry, or `null` when there is none. */
  entry: SchedEntry | null;
  /** The parsed `cron:watchdog:jobs`, or `null` when there is none. */
  storedJobs: readonly string[] | null;
  nowMs: number;
}

export interface SinceDecision {
  since: number;
  /** The new entry to write, or `null` when the stored one stands. */
  write: SchedEntry | null;
  /**
   * The stored entry's `since` is later than `nowMs`: a value that cannot be
   * real (corruption, or a clock gone backwards). It is replaced like any
   * other bad entry, and the caller logs it as malformed (item 3.1).
   */
  futureSince: boolean;
}

// =============================================================
// Reading what Upstash stores
// =============================================================

/**
 * A stored decimal number. Upstash parses JSON on read, so a stored number
 * usually comes back as a number, but a numeric string must read the same. Hex,
 * exponents and whitespace are not how a start time is stored: malformed.
 */
const DECIMAL = /^-?\d+(?:\.\d+)?$/;

/** The ECMAScript time-value limit, in ms: a time further from the epoch is no valid `Date`. */
const MAX_DATE_MS = 8.64e15;

/** A stored time the evaluator can turn into a `Date`; else it is malformed. */
const isStoredTime = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  Math.abs(value) <= MAX_DATE_MS;

function parseMs(raw: unknown): number | null {
  const value =
    typeof raw === 'string' && DECIMAL.test(raw) ? Number(raw) : raw;
  return isStoredTime(value) ? value : null;
}

/** A stored object, whether Upstash handed back the object or its JSON text. */
function storedStructure(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function schedEntryFrom(raw: unknown): SchedEntry | null {
  const value = storedStructure(raw);
  if (typeof value !== 'object' || value === null) return null;
  const { crontabs, since } = value as Record<string, unknown>;
  if (typeof crontabs !== 'string') return null;
  if (!isStoredTime(since)) return null;
  return { crontabs, since };
}

function jobsFrom(raw: unknown): string[] | null {
  const value = storedStructure(raw);
  if (!Array.isArray(value)) return null;
  if (!value.every((job): job is string => typeof job === 'string')) {
    return null;
  }
  return [...value];
}

/** Nothing stored is absent; a stored value that `read` cannot use is malformed. */
function readStored<T>(
  raw: unknown,
  read: (stored: unknown) => T | null,
): Parsed<T> {
  if (raw == null) return { value: null, malformed: false };
  const value = read(raw);
  return { value, malformed: value == null };
}

/**
 * The raw `LRANGE` values of `cron:runs:<job>` (item 3.1), as a sorted list of
 * start times, each value once. A value that is not a number or a decimal
 * string of one, or is further from the epoch than a `Date` can hold
 * (`MAX_DATE_MS`), is left out and counted in `skipped`: the caller logs each at
 * `warn`. Sorting and de-duplicating are needed because a retried
 * start pushes its value twice, and concurrent starts land out of order.
 */
export function parseRunHistory(raw: readonly unknown[]): ParsedHistory {
  const found = new Set<number>();
  let skipped = 0;
  for (const value of raw) {
    const ms = parseMs(value);
    if (ms == null) skipped++;
    else found.add(ms);
  }
  return { starts: [...found].sort((a, b) => a - b), skipped };
}

/**
 * The raw `cron:running:<job>` marker (item 3.5). No marker is not malformed:
 * it is the normal case, a job with no run in flight.
 */
export function parseMarker(raw: unknown): Parsed<number> {
  return readStored(raw, parseMs);
}

/**
 * The raw `cron:sched:<job>` entry (item 4): `{ crontabs: string, since:
 * number }` as an object or as JSON text, else malformed, which the caller
 * treats as no entry. Fields beyond those two are dropped.
 */
export function parseSchedEntry(raw: unknown): Parsed<SchedEntry> {
  return readStored(raw, schedEntryFrom);
}

/**
 * The raw `cron:watchdog:jobs` list (item 4): an array of names or its JSON
 * text, else malformed, which the caller treats as no list, so that every job
 * gets a new entry.
 */
export function parseJobList(raw: unknown): Parsed<string[]> {
  return readStored(raw, jobsFrom);
}

// =============================================================
// `since` (item 4)
// =============================================================

/** A job's crontabs sorted and joined with `|`: the `crontabs` of its entry. */
export function crontabsString(crontabs: readonly string[]): string {
  return [...crontabs].sort().join('|');
}

/**
 * The `since` to hold a job to, and the entry to write for it. A job gets a
 * new entry, `since = nowMs`, when it has none, when its stored `crontabs`
 * differ from the current ones (a schedule change), or when it is missing from
 * the stored job list (a new job, or one back after a rollback or re-add). Any
 * other job keeps its stored `since`: it stays exempt from its earlier ticks on
 * every later run, and a deploy never forgives a tick of a known job.
 *
 * A stored `since` later than `nowMs` is not kept, whatever else matches: the
 * entry never expires, so a future `since` would hide the job's misses until it
 * passed. It gets the new entry, and `futureSince` tells the caller to log it
 * as malformed. A `since` equal to `nowMs` is kept.
 */
export function resolveSince(input: SinceInput): SinceDecision {
  const { job, crontabs, entry, storedJobs, nowMs } = input;
  const current = crontabsString(crontabs);
  const known = storedJobs?.includes(job) === true;
  const futureSince = entry != null && entry.since > nowMs;
  if (entry != null && !futureSince && entry.crontabs === current && known) {
    return { since: entry.since, write: null, futureSince };
  }
  return {
    since: nowMs,
    write: { crontabs: current, since: nowMs },
    futureSince,
  };
}

// =============================================================
// Gaps and misses (items 3.2 to 3.4)
// =============================================================

function requireK(caller: string, k: number): void {
  if (!Number.isInteger(k) || k < 1) {
    throw new RangeError(`${caller}: k must be a whole number >= 1, got ${k}`);
  }
}

/**
 * The tick a start belongs to (item 3.1): the latest at or before the start
 * plus `TICK_SLOP_MS`. Callers pass a non-empty list, so a tick exists.
 */
function tickOf(crontabs: readonly string[], startMs: number): number {
  return previousTick(crontabs, new Date(startMs + TICK_SLOP_MS))!.getTime();
}

/** The ticks after `afterMs`, up to and including `upToMs`, and the starts around them. */
interface Gap {
  afterMs: number;
  upToMs: number;
  startBeforeMs: number | null;
  startAfterMs: number | null;
}

/**
 * The miss in a gap, or `null` when it holds fewer than `k` ticks. Only ticks
 * at or after `since` count: those strictly after `since - 1` ms.
 */
function missIn(input: MissInput, gap: Gap): CronMiss | null {
  const { crontabs, k, since } = input;
  const lowerMs = Math.max(gap.afterMs, since - 1);
  const missed = countTicks(crontabs, new Date(lowerMs), new Date(gap.upToMs));
  if (missed < k) return null;
  return {
    startBeforeMs: gap.startBeforeMs,
    missed,
    firstTickMs: nextTick(crontabs, new Date(lowerMs))!.getTime(),
    lastTickMs: previousTick(crontabs, new Date(gap.upToMs))!.getTime(),
    startAfterMs: gap.startAfterMs,
    open: gap.startAfterMs == null,
  };
}

/**
 * Every miss of one job: a gap of `k` or more ticks (item 3.2), oldest first,
 * the open gap last.
 *   - A closed gap lies between two consecutive starts: the ticks strictly
 *     between their two ticks. It is checked only when the later start is
 *     newer than `nowMs - GAP_LOOKBACK_MS`.
 *   - The open gap follows the newest start: the ticks after its tick, up to
 *     `nowMs - MISS_MARGIN_MS`. With an empty history it is the ticks from
 *     `since` up to the same bound.
 *   - Ticks earlier than `since` never count.
 * A miss is named by `startBeforeMs`, the start just before its gap. That does
 * not change as an open gap grows or closes, or when `since` moves, so one
 * outage keeps one name (item 3.4). The starts may come in any order, even
 * with a value twice: they are sorted first, on a copy (item 3.1). A repeated
 * value needs no removal, because two equal starts have the same tick and a
 * gap of no ticks between them. It returns `[]` for a job with no crontabs,
 * and throws a `RangeError` for a `k` that is not a whole number of at least 1
 * or for an invalid time.
 */
export function findMisses(input: MissInput): CronMiss[] {
  const { crontabs, k, since, nowMs } = input;
  requireK('findMisses', k);
  if (crontabs.length === 0) return [];

  const starts = [...input.starts].sort((a, b) => a - b);
  const ticks = starts.map((start) => tickOf(crontabs, start));
  const lookbackFromMs = nowMs - GAP_LOOKBACK_MS;
  const misses: CronMiss[] = [];
  for (let i = 1; i < starts.length; i++) {
    const startAfterMs = starts[i]!;
    if (startAfterMs <= lookbackFromMs) continue;
    const miss = missIn(input, {
      afterMs: ticks[i - 1]!,
      upToMs: ticks[i]! - 1, // strictly before the later start's tick
      startBeforeMs: starts[i - 1]!,
      startAfterMs,
    });
    if (miss != null) misses.push(miss);
  }

  const open = missIn(input, {
    afterMs: ticks.at(-1) ?? since - 1,
    upToMs: nowMs - MISS_MARGIN_MS,
    startBeforeMs: starts.at(-1) ?? null,
    startAfterMs: null,
  });
  if (open != null) misses.push(open);
  return misses;
}

// =============================================================
// The stale marker (item 3.5)
// =============================================================

/**
 * Whether a job's marker is a run that never finished: it is at least
 * `UNFINISHED_AFTER_MS` old and, when `k` is 2 or more, at least `k - 1` of
 * the job's ticks fall after the marker's tick and at or before
 * `nowMs - UNFINISHED_AFTER_MS`. While the marker holds `m`, no run of the job
 * has ended since, so each of those ticks had no start, or a start now past
 * every `maxDuration`: with `m`'s run, `k` failures in a row. `since` does not
 * apply: a dead run is real across a schedule change. It throws a `RangeError`
 * for a `k` that is not a whole number of at least 1, and for a `markerMs` or
 * `nowMs` that is not finite, as `findMisses` does for an invalid time: bad
 * input is not answered as "not stale".
 */
export function isMarkerStale(input: StaleMarkerInput): boolean {
  const { crontabs, k, markerMs, nowMs } = input;
  requireK('isMarkerStale', k);
  if (!Number.isFinite(markerMs) || !Number.isFinite(nowMs)) {
    throw new RangeError('isMarkerStale: invalid time');
  }
  if (nowMs - markerMs < UNFINISHED_AFTER_MS) return false;
  if (k < 2) return true;

  const tick = previousTick(crontabs, new Date(markerMs + TICK_SLOP_MS));
  return (
    tick != null &&
    countTicks(crontabs, tick, new Date(nowMs - UNFINISHED_AFTER_MS)) >= k - 1
  );
}
