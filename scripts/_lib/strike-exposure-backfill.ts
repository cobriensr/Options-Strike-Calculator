/**
 * The plan and the day worker of scripts/backfill-strike-exposure.ts: what a
 * past ET trading day's `strike_exposures` rows are, and when they are
 * refused. The script keeps the flags, the environment and the printing.
 *
 * A row is the one the live cron (api/cron/fetch-strike-exposure.ts) would
 * have written for that day, built on the same pieces: the tickers
 * (`ZERO_GAMMA_TICKERS`: SPX, SPY, QQQ; NDX is gone), their expiries and ATM
 * windows and the request path (api/_lib/strike-exposure-request.ts, with
 * `date` added), the spot (`fetchUwSpot(key, ticker, date)`), the store-or-skip
 * decision (`judgeLadder`) and the 5-minute floor (`roundTo5Min`). The stored
 * `price` is that helper spot, and the `timestamp` is the NEWEST row time in
 * the ladder floored to 5 minutes, not `rows[0]`'s.
 *
 * It never writes a stray (F5, docs/superpowers/specs/live-data-integrity-
 * 2026-11-06.md): a ladder whose newest row is not on the ET day asked for,
 * earlier or later, is left out and counted, and so is a spot from another
 * day. A past date's `date=` can be ignored or served from a neighbouring
 * session, and a prior session's ladder filed under this date would be read as
 * this day's. SPX's 1DTE ladder is held to the same rule: the snapshot is
 * taken on the day asked for, whatever the expiry.
 *
 * Where it differs from the cron, on purpose:
 *   - a ladder is a skip (counted, listed, not a failure) for every reason the
 *     cron skips one: `stale`, `stale_spot`, `empty`, `outside_window`,
 *     `all_zero`, plus `wrong_day` for a ladder or spot from a later day. A
 *     backfill has no next poll, so the summary lists each one by ticker,
 *     expiry and date.
 *   - a failure (a UW error that survives withRetry, no usable spot, a
 *     ladder with no parseable time, a full page, a rejected write) fails the
 *     ticker-expiry, and through runDayItems the day, by kind. The other
 *     ticker-expiries of the day still run and write; the writes are
 *     idempotent, so a re-run completes the day.
 *   - a full page (500 rows inside the window) fails like the cron's does:
 *     the ladder may be cut off, so it is not stored, and no page is walked.
 *
 * Plan: docs/superpowers/plans/2026-11-05-summer-gap-phase3-retrofits.md (P3.5).
 */

import {
  ATM_RANGE_BY_TICKER,
  getExpiriesToFetch,
  strikeExposurePath,
  type StrikeExposureTicker,
} from '../../api/_lib/strike-exposure-request.js';
import type { StrikeAllRow as StrikeRow } from '../../api/_lib/strike-all-fetch.js';
import {
  UW_STRIKE_PAGE_LIMIT,
  isBeforeEtDay,
  judgeLadder,
  type LadderSkipKind,
} from '../../api/_lib/strike-ladder.js';
import {
  UwBodyReadError,
  UwHttpError,
  roundTo5Min,
  uwFetch,
  withRetry,
} from '../../api/_lib/uw-fetch.js';
import { fetchUwSpot, type UwSpot } from '../../api/_lib/uw-spot.js';
import { ZERO_GAMMA_TICKERS } from '../../api/_lib/zero-gamma-tickers.js';
import { getETDateStr } from '../../src/utils/timezone.js';
import {
  DayFailure,
  runDayItems,
  summarizeItemRun,
  storeRows,
  type DayValue,
  type QueryHandle,
  type RunResult,
  type WriteTarget,
} from './backfill-cli.mjs';

/**
 * Ticker-expiries in flight at once. 1: a day is at most seven requests, and
 * UW's cap is three concurrent.
 */
export const TASK_CONCURRENCY = 1;

// ── Plan ───────────────────────────────────────────────────

export interface StrikeTask {
  ticker: StrikeExposureTicker;
  expiry: string;
}

const taskLabel = (task: StrikeTask): string => `${task.ticker} ${task.expiry}`;

/**
 * What the live cron pulls on `date`, in its order: SPX's 0DTE and the next
 * trading day (holiday-aware), then SPY's and QQQ's primary expiry.
 */
export function planTasks(date: string): StrikeTask[] {
  return ZERO_GAMMA_TICKERS.flatMap((ticker) =>
    getExpiriesToFetch(ticker, date).map((expiry) => ({ ticker, expiry })),
  );
}

/**
 * A problem with the ticker list or the concurrency, in words, or null. The
 * script checks it before any day runs: an empty list would read as 32 empty
 * days with exit 0, and a bad concurrency would fail every day as `other`.
 */
export function validateTickerPlan(
  tickers: readonly string[],
  concurrency: number,
): string | null {
  if (tickers.length === 0) return 'no tickers to backfill';
  for (const ticker of tickers) {
    const range = (ATM_RANGE_BY_TICKER as Record<string, number | undefined>)[
      ticker
    ];
    if (range === undefined || !Number.isFinite(range) || range <= 0) {
      return `${ticker} has no ATM range in ATM_RANGE_BY_TICKER`;
    }
  }
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    return `concurrency must be a whole number ≥ 1, got ${concurrency}`;
  }
  return null;
}

// ── Store or refuse ────────────────────────────────────────

/** Why a spot or a ladder is left out: the cron's kinds, plus a later day. */
export type SkipKind = LadderSkipKind | 'wrong_day';

export type SpotPlan =
  | { action: 'use'; price: number }
  | { action: 'skip'; kind: 'stale_spot' | 'wrong_day'; message: string }
  | { action: 'fail'; message: string };

/**
 * Whether a ticker's spot for `date` can center its window. No usable spot is
 * a failure: the cron never guesses a window from a strike row. A spot from
 * another ET day would center the window on that day's level, so the ticker's
 * ladders are skipped.
 */
export function planSpot(
  spot: UwSpot | null,
  ticker: StrikeExposureTicker,
  date: string,
): SpotPlan {
  if (spot === null) {
    return {
      action: 'fail',
      message: `${date}: no usable ${ticker} spot from UW /spot-exposures, refusing to guess a strike window`,
    };
  }
  const spotDay = getETDateStr(new Date(spot.time));
  if (spotDay !== date) {
    return {
      action: 'skip',
      kind: isBeforeEtDay(spot.time, date) ? 'stale_spot' : 'wrong_day',
      message: `${date}: the ${ticker} spot row is from ${spotDay} (${spot.time}), not storing`,
    };
  }
  return { action: 'use', price: spot.price };
}

export interface StorePlan {
  action: 'store';
  /** The strikes to insert: inside spot ± the ticker's range, with gamma. */
  rows: StrikeRow[];
  /** Stored as `price`: the helper spot. */
  price: number;
  /** Stored as `timestamp`: the newest row time, floored to 5 minutes. */
  timestamp: string;
  strikeMin: number;
  strikeMax: number;
}

export type LadderPlan =
  | StorePlan
  | { action: 'skip'; kind: SkipKind; message: string }
  | { action: 'fail'; kind: 'malformed'; message: string };

/**
 * The store-or-refuse decision for one ticker-expiry's ladder on `date`, the
 * cron's `runOne` with `date` as the day the rows are stored under. Checked in
 * this order: a full page fails; then judgeLadder's order (no rows, no
 * parseable time, newest row from an earlier ET day, none inside the window,
 * no gamma); then a newest row from a LATER ET day, which judgeLadder lets
 * through.
 */
export function planLadder(
  rows: readonly StrikeRow[],
  price: number,
  ticker: StrikeExposureTicker,
  expiry: string,
  date: string,
): LadderPlan {
  const where = `${date} ${ticker} ${expiry}`;
  const range = ATM_RANGE_BY_TICKER[ticker];
  if (rows.length >= UW_STRIKE_PAGE_LIMIT) {
    return {
      action: 'fail',
      kind: 'malformed',
      message: `${where}: UW returned a full page of ${rows.length} rows inside a ±${range} window, the ladder may be cut off, not storing it`,
    };
  }

  const verdict = judgeLadder(rows, { spot: price, range, day: date });
  switch (verdict.kind) {
    case 'empty':
      return {
        action: 'skip',
        kind: 'empty',
        message: `${where}: UW returned no strike rows`,
      };
    case 'malformed':
      return {
        action: 'fail',
        kind: 'malformed',
        message: `${where}: no strike row carries a parseable time`,
      };
    case 'stale':
      return {
        action: 'skip',
        kind: 'stale',
        message: `${where}: UW answered with a ladder from ${verdict.dataEtDate} (${verdict.snapshotTime}), not storing it`,
      };
    case 'outside_window':
      return {
        action: 'skip',
        kind: 'outside_window',
        message: `${where}: none of ${verdict.total} strike rows is inside ${price} ± ${range}`,
      };
    case 'all_zero':
      return {
        action: 'skip',
        kind: 'all_zero',
        message: `${where}: all ${verdict.total} in-range strikes have zero gamma OI, not storing`,
      };
    case 'store':
      break;
  }

  // judgeLadder refuses an earlier day; a later one is as wrong for a past date.
  const ladderDay = getETDateStr(new Date(verdict.snapshotTime));
  if (ladderDay !== date) {
    return {
      action: 'skip',
      kind: 'wrong_day',
      message: `${where}: UW answered with a ladder from ${ladderDay} (${verdict.snapshotTime}), not storing it`,
    };
  }

  const strikes = verdict.rows.map((r) => Number.parseFloat(r.strike));
  return {
    action: 'store',
    rows: verdict.rows,
    price,
    timestamp: roundTo5Min(new Date(verdict.snapshotTime)).toISOString(),
    strikeMin: Math.min(...strikes),
    strikeMax: Math.max(...strikes),
  };
}

// ── Rows ───────────────────────────────────────────────────

const GREEK_COLUMNS = [
  'call_gamma_oi',
  'put_gamma_oi',
  'call_gamma_ask',
  'call_gamma_bid',
  'put_gamma_ask',
  'put_gamma_bid',
  'call_charm_oi',
  'put_charm_oi',
  'call_charm_ask',
  'call_charm_bid',
  'put_charm_ask',
  'put_charm_bid',
  'call_delta_oi',
  'put_delta_oi',
  'call_vanna_oi',
  'put_vanna_oi',
] as const satisfies readonly (keyof StrikeRow)[];

/**
 * Where the rows go: strike_exposures, UNIQUE (date, timestamp, ticker, strike,
 * expiry) (migration #8). DO NOTHING, as the cron: a re-run adds only what is
 * missing, and a day the cron half filled keeps its rows.
 */
export const STRIKE_EXPOSURE_TARGET: WriteTarget = {
  table: 'strike_exposures',
  columns: [
    'date',
    'timestamp',
    'ticker',
    'expiry',
    'strike',
    'price',
    ...GREEK_COLUMNS,
  ],
  conflictTarget: '(date, timestamp, ticker, strike, expiry)',
};

export type StrikeExposureRow = {
  date: string;
  timestamp: string;
  ticker: string;
  expiry: string;
  strike: string;
  price: number;
} & Record<(typeof GREEK_COLUMNS)[number], string>;

/**
 * The strike_exposures rows of a stored ladder: UW's strings as sent, under
 * `date`, with the plan's `price` (the helper spot) and `timestamp`. A row's
 * own `price` is from its last recalculation and can lag by hours, so it is not
 * stored.
 */
export function toStrikeExposureRows(
  plan: StorePlan,
  ticker: StrikeExposureTicker,
  expiry: string,
  date: string,
): StrikeExposureRow[] {
  return plan.rows.map((r) => {
    const greeks = {} as Record<(typeof GREEK_COLUMNS)[number], string>;
    for (const column of GREEK_COLUMNS) greeks[column] = r[column];
    return {
      date,
      timestamp: plan.timestamp,
      ticker,
      expiry,
      strike: r.strike,
      price: plan.price,
      ...greeks,
    };
  });
}

// ── The day worker ─────────────────────────────────────────

/** A ladder left out of a day's rows, for the end-of-run list. */
export interface SkippedLadder {
  date: string;
  ticker: StrikeExposureTicker;
  expiry: string;
  kind: SkipKind;
  message: string;
}

/**
 * What a day worker needs, from the script:
 *   apiKey       the UW key
 *   sql          a Neon `sql` (null on a dry run)
 *   dryRun       fetch and plan, write nothing
 *   waitForSlot  the UW throttle (createRequestThrottle), awaited before every
 *                request, retries included
 *   skips        the run's list of skipped ladders: the worker adds to it
 */
export interface DayContext {
  apiKey: string;
  sql: QueryHandle | null;
  dryRun: boolean;
  waitForSlot: () => Promise<void>;
  skips: SkippedLadder[];
}

/** A skip that is a prior or later session's data filed under this date. */
const STRAY_KINDS: ReadonlySet<SkipKind> = new Set([
  'stale',
  'stale_spot',
  'wrong_day',
]);

/**
 * UW's HTTP failures as a DayFailure of that kind, so a day's summary reads
 * `uw_http_503` and not `other`. A body cut off mid-stream is a network
 * failure. Anything else, a database error included, is returned as it is: its
 * label (db) follows the error object.
 */
function uwFailureOf(err: unknown): unknown {
  if (err instanceof UwHttpError) {
    return new DayFailure(`uw_http_${err.status}`, err.message);
  }
  if (err instanceof UwBodyReadError) {
    return new DayFailure('network', err.message);
  }
  return err;
}

type SpotOf = (ticker: StrikeExposureTicker) => Promise<UwSpot | null>;

/**
 * A ticker's spot for the day, read once: SPX serves two expiries. The answer
 * (or its failure) is kept for the day's other tasks.
 */
function spotReader(ctx: DayContext, date: string): SpotOf {
  const spots = new Map<StrikeExposureTicker, Promise<UwSpot | null>>();
  return (ticker) => {
    let spot = spots.get(ticker);
    if (spot === undefined) {
      spot = withRetry(async () => {
        await ctx.waitForSlot();
        return fetchUwSpot(ctx.apiKey, ticker, date);
      });
      spots.set(ticker, spot);
    }
    return spot;
  };
}

function skipped(
  ctx: DayContext,
  task: StrikeTask,
  date: string,
  kind: SkipKind,
  message: string,
  fetched: number,
): DayValue {
  ctx.skips.push({ date, ...task, kind, message });
  return {
    fetched,
    stored: 0,
    kept: 0,
    skipped: 1,
    ...(STRAY_KINDS.has(kind) ? { stray: 1 } : {}),
    ...(kind === 'empty' ? { emptyItems: 1 } : {}),
  };
}

async function ingestTaskRaw(
  task: StrikeTask,
  date: string,
  ctx: DayContext,
  spotOf: SpotOf,
): Promise<DayValue> {
  const { ticker, expiry } = task;

  const spotPlan = planSpot(await spotOf(ticker), ticker, date);
  if (spotPlan.action === 'fail') {
    throw new DayFailure('malformed', spotPlan.message);
  }
  if (spotPlan.action === 'skip') {
    return skipped(ctx, task, date, spotPlan.kind, spotPlan.message, 0);
  }

  const rows = await withRetry(async () => {
    await ctx.waitForSlot();
    return uwFetch<StrikeRow>(
      ctx.apiKey,
      strikeExposurePath(ticker, expiry, spotPlan.price, date),
    );
  });

  const plan = planLadder(rows, spotPlan.price, ticker, expiry, date);
  if (plan.action === 'fail') throw new DayFailure(plan.kind, plan.message);
  if (plan.action === 'skip') {
    return skipped(ctx, task, date, plan.kind, plan.message, rows.length);
  }

  const stored = await storeRows(
    ctx.sql,
    STRIKE_EXPOSURE_TARGET,
    toStrikeExposureRows(plan, ticker, expiry, date),
    { dryRun: ctx.dryRun },
  );
  return { fetched: rows.length, stored, kept: plan.rows.length };
}

async function ingestTask(
  task: StrikeTask,
  date: string,
  ctx: DayContext,
  spotOf: SpotOf,
): Promise<DayValue> {
  try {
    return await ingestTaskRaw(task, date, ctx, spotOf);
  } catch (err) {
    throw uwFailureOf(err);
  }
}

/**
 * One ET trading day of strike_exposures: SPX (0DTE and the next trading
 * day), SPY and QQQ, each read, planned and written. A runDays worker. Returns
 * `{ fetched, stored, kept }` summed over the ticker-expiries (`fetched` the
 * rows UW sent, `kept` the rows that passed the filters, so the would-be count
 * on a dry run, `stored` the rows the database took), plus, only where they
 * occurred, `skipped` (ladders left out), `stray` (the ones left out because
 * they were from another ET day) and `emptyItems` (ladders UW sent no rows
 * for).
 *
 * One ticker-expiry failing doesn't stop the others; the day then fails with
 * the first failure's kind (runDayItems), and its counts are lost. The writes
 * are idempotent, so a re-run completes the day.
 */
export async function processStrikeExposureDay(
  date: string,
  ctx: DayContext,
): Promise<DayValue> {
  const tasks = planTasks(date);
  const spotOf = spotReader(ctx, date);
  return runDayItems(
    tasks.map(taskLabel),
    (_label, index) => ingestTask(tasks[index]!, date, ctx, spotOf),
    { concurrency: TASK_CONCURRENCY, label: 'ticker-expiries' },
  );
}

// ── Report ─────────────────────────────────────────────────

/** Any run of whitespace as one space: one printed line. */
const oneLine = (text: string): string => text.replaceAll(/\s+/g, ' ').trim();

/**
 * The end-of-run report for a runDays result of processStrikeExposureDay:
 * backfill-cli's summary lines and exit code, plus the ladders that were left
 * out and the days where nothing was kept. A skipped ladder is a hole to look
 * at, not a failure: the exit code is the shared one (1 a day failed, 3 the
 * market-hours guard stopped the run, else 0). `itemCount` is how many
 * ticker-expiries a day has (planTasks).
 */
export function summarizeStrikeExposureRun(
  run: RunResult,
  skips: readonly SkippedLadder[],
  itemCount: number,
  dryRun: boolean,
): { lines: string[]; exitCode: number } {
  const { lines, exitCode } = summarizeItemRun(
    run,
    itemCount,
    'ticker-expiries',
    'rows',
  );

  if (skips.length > 0) {
    const byKind = new Map<SkipKind, SkippedLadder[]>();
    for (const skip of skips) {
      byKind.set(skip.kind, [...(byKind.get(skip.kind) ?? []), skip]);
    }
    lines.push(
      `skipped ladders (${skips.length}; nothing stored for them, not failures):`,
    );
    const kinds = [...byKind].sort(
      ([a, as], [b, bs]) => bs.length - as.length || a.localeCompare(b),
    );
    for (const [kind, list] of kinds) {
      const where = list
        .map((s) => `${s.date} ${s.ticker} ${s.expiry}`)
        .join(', ');
      lines.push(
        `  ${kind}: ${list.length} (${where}); first: ${oneLine(list[0]!.message)}`,
      );
    }
  }

  const nothingKept = run.days
    .filter((d) => d.ok && d.value.fetched > 0 && (d.value.kept ?? 0) === 0)
    .map((d) => d.date);
  if (nothingKept.length > 0) {
    lines.push(
      `days where nothing was kept: ${nothingKept.join(', ')} (UW answered, every ladder was left out)`,
    );
  }

  if (dryRun) {
    lines.push('(dry run: stored is 0 by design; kept is what would go in)');
  }
  return { lines, exitCode };
}
