/**
 * Loads the two lottery score versions the weights store (migration #208)
 * points at: `active`, which the crons score the feed with and whose id the
 * scorer writes into `score_version`, and `takeit`, which no scorer reads.
 * Take-It was trained on the V1 formula (`computeLotteryScore`), not on a
 * version held here. Both come back in one result, each with its version id.
 *
 * Plan: docs/superpowers/plans/2026-11-05-nightly-pipeline-phase4.md (Task 4, D9)
 *
 * `loadLotteryWeights` never throws: the query, the parsing of its result and
 * the logging and alerting each have their own guard. When the store can't
 * give a valid pair it hands back the frozen seed in both slots and says why
 * in `fallback`:
 *
 *   - a transient database error (a Neon blip, the 5 s attempt timeout) with
 *     a loaded pair cached: the cached pair, `fallback: null`, one log warning.
 *     A stale version beats the seed. The cache entry is left as it was, so
 *     the next call queries again and the store is back in use as soon as it
 *     answers;
 *   - a transient error with nothing loaded cached: the seed, kind `transient`;
 *   - a row that fails the schema, a missing pointer, or any other database
 *     error (a table that isn't there): the seed, kind `error`, even when a
 *     pair is cached. Corrupt data is not hidden behind a stale copy.
 *
 * Every seed fallback is one Sentry `error` (a warning emails nobody, D9),
 * and the fallback is cached like a loaded pair, so a store that stays down
 * reports once per cache period, not once per call.
 *
 * Cache (R1): one module-level entry, so the state is bounded by construction.
 * Fluid Compute reuses the instance across requests, so a promotion reaches a
 * warm instance within `WEIGHTS_CACHE_TTL_MS`. One in-flight promise lets
 * concurrent callers share a query; it is dropped when the load settles. The
 * entry is shared by every caller, so a result is deep-frozen: a caller that
 * mutates it throws instead of corrupting the next caller's weights.
 */

import type { z } from 'zod';
import { getDb, isRetryableDbError, withDbRetry } from './db.js';
import logger from './logger.js';
import { LotteryWeightsSchema } from './lottery-weights-schema.js';
import type { DeepReadonly, LotteryWeights } from './lottery-weights-schema.js';
import {
  deepFreeze,
  SEED_LOTTERY_WEIGHTS,
  SEED_LOTTERY_WEIGHTS_VERSION,
} from './lottery-weights-seed.js';
import { Sentry } from './sentry.js';

export interface VersionedWeights {
  version: string;
  /**
   * Read-only in the type as well as at run time (the object is deep-frozen and
   * shared by every caller), so a write is a tsc error, not a TypeError in a cron.
   */
  weights: DeepReadonly<LotteryWeights>;
}

export interface WeightsFallback {
  reason: string;
  kind: 'transient' | 'error';
}

export interface LoadedLotteryWeights {
  active: VersionedWeights;
  takeit: VersionedWeights;
  /** Null when both slots came from the store; set when both are the seed. */
  fallback: WeightsFallback | null;
}

/**
 * How long a loaded pair, or a fallback, is served before the store is read
 * again. A staleness knob: a promotion reaches the crons within a minute.
 */
const WEIGHTS_CACHE_TTL_MS = 60_000;

interface PointerRow {
  name: string;
  version: string;
  weights: unknown;
}

interface CacheEntry {
  value: LoadedLotteryWeights;
  loadedAt: number;
}

type Attempt = { value: LoadedLotteryWeights } | WeightsFallback;

let cache: CacheEntry | null = null;
let inFlight: Promise<LoadedLotteryWeights> | null = null;

function describeError(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

type WeightsIssue = z.core.$ZodIssue;

/**
 * A validation issue's path as dotted text, with no key that is data in it. The
 * text goes to Sentry, and a ticker symbol in it would be market data in an
 * alert (the Python validator does the same):
 *
 * - an entry of `features.ticker_weights` is named `<ticker>` whatever its symbol.
 *
 * Every other segment is a name the schema defines, or an index.
 */
function describePath(issue: WeightsIssue | undefined): string {
  const path = issue?.path ?? [];
  const segments = path.map((segment, i) => {
    if (i === 2 && path[0] === 'features' && path[1] === 'ticker_weights') {
      return '<ticker>';
    }
    // A new z.record field would carry its own data keys in the path: it needs
    // its own redaction here, and an N2-style test that puts a symbol in it.
    return String(segment);
  });
  return segments.join('.') || 'the root';
}

/**
 * What the issue says, with no key in it. Zod words an `unrecognized_keys` issue
 * as `Unrecognized key: "MSFT"`, which would carry the key into the alert, so it
 * is reported as a count of the keys instead. Every other message names a type, a
 * bound, a format or a value the schema allows, never a value from the row.
 */
function describeIssue(issue: WeightsIssue | undefined): string {
  if (issue === undefined) return 'unknown issue';
  if (issue.code === 'unrecognized_keys') {
    const n = issue.keys.length;
    return `${n} unrecognized key${n === 1 ? '' : 's'}`;
  }
  return issue.message;
}

/** The named pointer's version, validated, or the reason it can't be used. */
function readPointer(
  rows: PointerRow[],
  name: 'active' | 'takeit',
): VersionedWeights | string {
  const row = rows.find((r) => r.name === name);
  if (!row) return `no ${name} pointer`;
  const parsed = LotteryWeightsSchema.safeParse(row.weights);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return `${name} version ${row.version} fails validation at ${describePath(issue)}: ${describeIssue(issue)}`;
  }
  return { version: row.version, weights: parsed.data };
}

/**
 * Logging and alerting are best effort: a logger or Sentry that throws must
 * not take the loader down with it, because the caller is a scoring cron.
 *
 * A report that throws is itself reported, once, as a fixed warning that names
 * the report and nothing of the exception: a Sentry or logger client's error
 * text can carry the host it could not reach. If the warning cannot be logged
 * either, the logger is the thing that is down and there is nothing left to tell.
 */
function bestEffort(report: string, send: () => void): void {
  try {
    send();
  } catch {
    try {
      logger.warn({ report }, 'lottery weights report failed');
    } catch {
      // The logger itself is down; the caller still gets its result.
    }
  }
}

/** Read the store. Never throws: every failure comes back as a `WeightsFallback`. */
async function attempt(): Promise<Attempt> {
  let result: unknown;
  try {
    const sql = getDb();
    // One retry and a 5 s attempt timeout: a cron waits at most ~11 s for the
    // store before it falls back.
    result = await withDbRetry(
      () => sql`
        SELECT p.name, v.version, v.weights
        FROM lottery_score_pointers p
        JOIN lottery_score_versions v ON v.version = p.version
        WHERE p.name IN ('active','takeit')
      `,
      1,
      5_000,
    );
  } catch (err) {
    return {
      kind: isRetryableDbError(err) ? 'transient' : 'error',
      reason: describeError(err),
    };
  }

  // The reason is fixed text on purpose: the result is not ours to echo.
  if (!Array.isArray(result)) {
    return { kind: 'error', reason: 'the pointer query did not return rows' };
  }
  try {
    const rows = result as PointerRow[];
    const active = readPointer(rows, 'active');
    if (typeof active === 'string') return { kind: 'error', reason: active };
    const takeit = readPointer(rows, 'takeit');
    if (typeof takeit === 'string') return { kind: 'error', reason: takeit };
    // The pair is cached and shared by every caller for up to a minute.
    return { value: deepFreeze({ active, takeit, fallback: null }) };
  } catch (err) {
    // A row that is not an object, say: not a database failure, so never transient.
    return { kind: 'error', reason: describeError(err) };
  }
}

function seedFallback(fallback: WeightsFallback): LoadedLotteryWeights {
  bestEffort('fallback log', () => {
    logger.error(fallback, 'lottery weights fallback to seed');
  });
  bestEffort('fallback alert', () => {
    Sentry.captureMessage('lottery weights fallback to seed', {
      level: 'error',
      fingerprint: ['lottery-weights-fallback', fallback.kind],
      tags: { kind: fallback.kind },
      extra: { reason: fallback.reason },
    });
  });
  // The seed is already frozen; this freezes the wrappers around it.
  return deepFreeze({
    active: {
      version: SEED_LOTTERY_WEIGHTS_VERSION,
      weights: SEED_LOTTERY_WEIGHTS,
    },
    takeit: {
      version: SEED_LOTTERY_WEIGHTS_VERSION,
      weights: SEED_LOTTERY_WEIGHTS,
    },
    fallback,
  });
}

async function refresh(
  previous: CacheEntry | null,
): Promise<LoadedLotteryWeights> {
  const outcome = await attempt();
  if ('value' in outcome) {
    cache = { value: outcome.value, loadedAt: Date.now() };
    return outcome.value;
  }
  if (outcome.kind === 'transient' && previous?.value.fallback === null) {
    bestEffort('stale-cache warning', () => {
      logger.warn(
        { reason: outcome.reason },
        'lottery weights reload failed; serving the cached version',
      );
    });
    return previous.value;
  }
  const value = seedFallback(outcome);
  cache = { value, loadedAt: Date.now() };
  return value;
}

export async function loadLotteryWeights(): Promise<LoadedLotteryWeights> {
  if (cache && Date.now() - cache.loadedAt < WEIGHTS_CACHE_TTL_MS) {
    return cache.value;
  }
  inFlight ??= refresh(cache).finally(() => {
    inFlight = null;
  });
  return inFlight;
}
