/**
 * Types for the parts of scripts/_lib/backfill-cli.mjs that a TypeScript
 * script uses (scripts/backfill-strike-all.ts, scripts/backfill-strike-
 * exposure.ts). Keep in step with the module.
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

/**
 * The flags and the days of a backfill that has no lookback default: --from
 * and --to both required (`noDefaultReason` says why), --to a finished ET
 * day, --limit N the first N trading days. Throws a message naming the
 * problem; the scripts print it and exit EXIT_BAD_ARGS.
 */
export function planRangeDays(
  argv: string[],
  noDefaultReason: string,
): { args: RangeArgs; dates: string[] };

// ── Day loop ───────────────────────────────────────────────

/**
 * What a day worker returns: the rows UW sent (`fetched`) and the rows
 * written (`stored`, 0 on a dry run), whole numbers, plus any extra counts. A
 * runDayItems fan-out sums every numeric field over its items.
 */
export type DayValue = { fetched: number; stored: number } & Record<
  string,
  number
>;

/** A failed UW answer in the shape `fetchUwDayRows` returns it. */
export interface UwErrorOutcome {
  kind: 'error';
  status: string;
  detail?: string;
}

/**
 * A failure whose kind is stated, not read off an error: `uw_http_<n>`,
 * `network`, `timeout`, `malformed`, `db` or `other`. Throws a TypeError on
 * any other kind.
 */
export class DayFailure extends Error {
  readonly kind: string;
  constructor(kind: string, message: string);
}

/**
 * One day's fan-out over `items`: every item is tried, the counts are summed
 * when all succeed, and when any fails one DayFailure keeps the first
 * failure's kind. `perItem` returns counts, or throws.
 */
export function runDayItems<T>(
  items: readonly T[],
  perItem: (item: T, index: number) => Promise<DayValue | UwErrorOutcome>,
  options?: { concurrency?: number; label?: string },
): Promise<DayValue>;

/** One day of a run: its counts, or its first failure. */
export type DayResult =
  | { date: string; ok: true; value: DayValue }
  | { date: string; ok: false; failure: { kind: string; detail: string } };

/** What `runDays` returns: the days it ran, why it stopped early, the days it never started. */
export interface RunResult {
  days: DayResult[];
  stoppedBy: string | null;
  notRun: string[];
}

/**
 * `worker(date)` for each date, one at a time, the market-hours guard checked
 * before every day. A rejected worker is recorded as that day's failure and
 * the loop goes on; details are redacted with `secrets`.
 */
export function runDays(
  dates: readonly string[],
  options: {
    allowMarketHours: boolean;
    offerFlag?: boolean;
    secrets: { uwKey?: string | undefined; databaseUrl?: string | undefined };
  },
  worker: (date: string) => Promise<DayValue | UwErrorOutcome>,
): Promise<RunResult>;

/**
 * The printable summary of a runDays result whose worker fans out over items
 * (runDayItems) and returns `emptyItems`: the shared lines, one line naming
 * the days where only some items had rows, and the exit code (1 any failed
 * day, 3 guard stop, else 0).
 */
export function summarizeItemRun(
  run: RunResult,
  itemCount: number,
  itemLabel: string,
  rowNoun: string,
): { lines: string[]; exitCode: number };

// ── Writes ─────────────────────────────────────────────────

/** Where rows go: constants in the calling module, spliced into the SQL text. */
export interface WriteTarget {
  table: string;
  columns: readonly string[];
  conflictTarget: string;
}

/** The one Neon method `storeRows` uses. */
export interface QueryHandle {
  query(text: string, values: unknown[]): PromiseLike<unknown>;
}

/**
 * `rows` into `target` in statements of at most WRITE_BATCH rows, ON CONFLICT
 * DO NOTHING; returns how many rows the database took. A dry run, or no rows,
 * writes nothing and returns 0. A database error comes out labelled `db`.
 */
export function storeRows(
  sql: QueryHandle | null,
  target: WriteTarget,
  rows: readonly Record<string, unknown>[],
  options: { dryRun: boolean },
): Promise<number>;
