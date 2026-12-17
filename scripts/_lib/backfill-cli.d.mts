/**
 * Types for the parts of scripts/_lib/backfill-cli.mjs that a TypeScript
 * script uses (scripts/backfill-strike-all.ts). Keep in step with the module.
 */

/** Every day ran and none failed. */
export const EXIT_OK: number;
/** A day failed, or a script's env is missing. */
export const EXIT_FAILED: number;
/** The flags did not parse. */
export const EXIT_BAD_ARGS: number;
/** The market-hours guard refused or stopped the run. */
export const EXIT_GUARD_STOP: number;

export interface RangeArgs {
  dryRun: boolean;
  allowMarketHours: boolean;
  limit: number | null;
  from: string | null;
  to: string | null;
}

/** --dry-run, --allow-market-hours, --limit N, and --from/--to together. Throws on a bad flag. */
export function parseRangeArgs(argv: string[]): RangeArgs;

/**
 * With --from/--to: the range's NYSE trading days (throws when it holds
 * none). Without: the last `lookbackDays` weekdays ending today.
 */
export function selectDates(
  args: { from: string | null; to: string | null },
  lookbackDays?: number,
): { mode: 'lookback' | 'range'; dates: string[] };

/**
 * True on a weekday from 08:15 up to 15:30 CT at `instant` (default now).
 * Holidays are not known.
 */
export function isMarketHoursCt(instant?: Date): boolean;

/**
 * The refusal to print 08:15-15:30 CT on a weekday without the flag, else
 * null. `offerFlag` (default true) says whether the text offers
 * --allow-market-hours; a script with no such flag passes false.
 */
export function marketHoursRefusal(args: {
  allowMarketHours: boolean;
  offerFlag?: boolean;
}): string | null;

/** Scrub the UW key, the database URL and its password from text before it is printed. */
export function redact(
  text: unknown,
  secrets: { uwKey?: string | undefined; databaseUrl?: string | undefined },
): string;

/** Rows per INSERT: the batching rule's 500. */
export const WRITE_BATCH: number;

/** `items` cut into lists of at most `size` (a whole number, at least 1), in order. */
export function chunk<T>(items: readonly T[], size: number): T[][];

/** UW requests a minute at most for a backfill: the live crons keep the rest of the key's cap. */
export const UW_REQUESTS_PER_MINUTE: number;

/**
 * A gate shared by every caller: each await resolves at least 60 s /
 * `perMinute` after the previous one. Await it before each UW request.
 */
export function createRequestThrottle(perMinute: number): () => Promise<void>;
