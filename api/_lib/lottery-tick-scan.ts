/**
 * The tick scan behind detect-lottery-fires: the last 7 minutes of
 * ws_option_trades, read once and grouped by chain.
 *
 * The scan is 7 one-minute slices, run in parallel, anchored on one instant
 * the caller captures (`scanEnd`):
 *
 *   slice i = [scanEnd - 7 min + i min, scanEnd - 7 min + (i + 1) min)
 *
 * The last slice has no upper bound, as the single-window query it replaced
 * had none, so a print stamped after `scanEnd` is still read. The slices tile
 * the window with no gap and no overlap, so every row is read exactly once.
 * The old scan read each row three times: three hash partitions of `ticker`,
 * and each partition scanned the whole window by `executed_at` and discarded
 * two thirds of it on the hash. Each slice is one range scan on
 * `ws_option_trades_executed_idx (executed_at)`. Plan:
 * docs/superpowers/plans/2026-10-29-lottery-phase-b-e.md, B1.
 *
 * Neon's HTTP driver caps a response at 64 MiB (SENTRY-EMERALD-DESERT-CB,
 * 2026-05-22, the 08:30–09:00 CT spike). Volume at the open isn't uniform, so
 * a slice can still overflow: it is then split in half and each half is read
 * again, at most MAX_SPLIT_DEPTH levels down (down to 7.5 s pieces), and the
 * scan fails after that. Any other error fails the scan too. A failing scan
 * still waits for every other slice and split half to settle, then throws the
 * first failure in slice order, so no query is left running behind the caller.
 *
 * The slices are appended in time order, so each chain's ticks stay sorted by
 * `executed_at`; `ORDER BY executed_at, id` makes the order of prints in the
 * same millisecond deterministic. The old scan ordered by
 * `option_chain, executed_at`, which left same-millisecond ties unordered.
 */

import {
  CASH_OPEN_MIN_ET,
  cashSessionMinutes,
} from '../../src/data/marketHours.js';
import { etWallClockToUtcIso } from '../../src/utils/timezone.js';
import type { getDb } from './db.js';
import { withDbRetry } from './db.js';
import {
  LOTTERY_SPEC_V4,
  SCAN_WINDOW_MIN,
  type OptionTradeTick,
} from './lottery-finder.js';

type DbSql = ReturnType<typeof getDb>;

// The scan's length in minutes. It is defined with the detector, which reads
// the same length: importing it from here would pull the database layer into
// the detector.
export { SCAN_WINDOW_MIN };

// Per-chain print floor — matches the Python p14.py MIN_PRINTS / 14
// scaling for a 7-min slice. The cron applies it to each chain's grouped
// ticks (the scan SELECT has no print-count filter); the detector also
// gates on cntWindowMin (≥5 prints in the rolling window).
export const PER_CHAIN_MIN_PRINTS = 5;

// Prior-fires lookback for the cooldown seed, in minutes: the whole reach of
// the slice. Its first tick can be SCAN_WINDOW_MIN before the scan end, and a
// stored fire blocks that tick while it is less than the cooldown older, so a
// fire this far back can still block one.
export const PRIOR_FIRE_LOOKBACK_MIN =
  SCAN_WINDOW_MIN + LOTTERY_SPEC_V4.cooldownMin;

/**
 * How far past its minute a cron run's scan end is taken to fall, as the
 * study takes it (SCAN_OFFSET_MS in scripts/_cumvol_engine.py).
 */
export const SCAN_OFFSET_MS = 16_000;

// The cron runs from this long before the open to this long after the close:
// the two 5s of `isMarketHours` (api/_lib/cron-helpers.ts).
const CRON_MARGIN_MIN = 5;

/** How many times a slice that overflows Neon's response cap may be halved. */
export const MAX_SPLIT_DEPTH = 3;

const SLICE_MS = 60_000;

// Postgres reads 'infinity' as a timestamptz above every finite instant, so
// the last slice stays open-ended with the same query as the others.
const OPEN_END = 'infinity';

type DbNumeric = string | number;
type DbNullableNumeric = DbNumeric | null;
type DbTimestamp = string | Date;
type DbSide = 'ask' | 'bid' | 'mid' | 'no_side';

/** One ws_option_trades row as the scan SELECT returns it. */
export interface TickRow {
  ticker: string;
  option_chain: string;
  option_type: 'C' | 'P';
  strike: DbNumeric;
  // expiry is selected as `expiry::text` so the wire value is always a
  // YYYY-MM-DD string, bypassing any driver-side Date<->TIMESTAMPTZ
  // round-trip that could shift the date by a TZ offset.
  expiry: string;
  executed_at: DbTimestamp;
  price: DbNumeric;
  size: number;
  underlying_price: DbNullableNumeric;
  side: DbSide;
  implied_volatility: DbNullableNumeric;
  delta: DbNullableNumeric;
  // Gamma is extracted from raw_payload JSONB at SELECT time —
  // ws_option_trades' typed columns only carry implied_volatility and
  // delta; the full UW payload (which includes gamma) lives in
  // raw_payload. Migration #168 added the storage column on
  // lottery_finder_fires; this is the read side.
  gamma: DbNullableNumeric;
  open_interest: number | null;
}

export interface ChainGroup {
  ticker: string;
  optionChain: string;
  optionType: 'C' | 'P';
  strike: number;
  // YYYY-MM-DD string (read from SQL as ::text — see TickRow.expiry).
  expiry: string;
  ticks: OptionTradeTick[];
  oi: number;
}

export interface LotteryTickScan {
  /** Rows read: every non-canceled, positively priced print in the window. */
  scanned: number;
  /** One group per option chain, ticks in time order. */
  groups: Map<string, ChainGroup>;
}

interface Slice {
  fromMs: number;
  /** Where the slice ends; for the open slice, where it would end if closed. */
  toMs: number;
  open: boolean;
}

/**
 * The scan ends of the cron's runs on `date` (YYYY-MM-DD), as epoch ms in
 * ascending order: one a minute from 5 min before the open through 5 min after
 * the close, each SCAN_OFFSET_MS past its minute. [] on a weekend or holiday.
 * A `streaming` chain detector takes them as its `scanEndsMs`.
 */
export function cronScanEnds(date: string): number[] {
  // 0 on a day with no session.
  const sessionMin = cashSessionMinutes(date);
  if (sessionMin === 0) return [];
  // One conversion covers the day: the clocks never change within a session.
  const openMs = Date.parse(etWallClockToUtcIso(date, CASH_OPEN_MIN_ET)!);
  return Array.from(
    { length: sessionMin + 2 * CRON_MARGIN_MIN + 1 },
    (_, i) => openMs + (i - CRON_MARGIN_MIN) * SLICE_MS + SCAN_OFFSET_MS,
  );
}

/**
 * Whether Neon refused a response for its size. For a response that is not OK
 * and not a 400, the HTTP driver (@neondatabase/serverless) throws a
 * NeonDbError whose message is `Server error (HTTP status <status>): <body>`.
 * Other failures take other shapes: a 400 carries Neon's own message, a
 * failed fetch is `Error connecting to database: ...`, and a malformed 200 is
 * a driver error of its own. Neon answers 507 when a result passes the
 * 64 MiB cap (see also api/_lib/flow-regime-rows.ts and
 * docs/superpowers/specs/sentry-railway-triage-fixes-2026-06-08.md). Match
 * the status the driver writes, not Neon's wording of the body.
 */
export function isResponseTooLargeError(err: unknown): boolean {
  return err instanceof Error && /HTTP status 507\b/.test(err.message);
}

const iso = (ms: number): string => new Date(ms).toISOString();

function describeSlice(slice: Slice): string {
  return `[${iso(slice.fromMs)}, ${slice.open ? 'open end' : iso(slice.toMs)})`;
}

async function readSlice(
  db: DbSql,
  slice: Slice,
  depth: number,
): Promise<TickRow[]> {
  const from = iso(slice.fromMs);
  const to = slice.open ? OPEN_END : iso(slice.toMs);
  try {
    // Gamma is read from raw_payload (migration #168): uw-stream only
    // promotes delta to a typed column. NULLIF guards against UW's literal
    // empty-string payloads (~0.3%) before the ::numeric cast.
    //
    // withDbRetry covers transient Neon HTTP failures (ECONNRESET / fetch
    // failed / socket hang up) — see SENTRY-EMERALD-DESERT-8X (2026-05-18,
    // 2h Neon blip that silently zeroed out hours 18-20 UTC). A 507 is not
    // one: it passes through untouched and is split below.
    return (await withDbRetry(
      () => db`
        SELECT
          ticker, option_chain, option_type, strike, expiry::text AS expiry,
          executed_at, price, size, underlying_price, side,
          implied_volatility, delta,
          NULLIF(raw_payload->>'gamma', '')::numeric AS gamma,
          open_interest
        FROM ws_option_trades
        WHERE executed_at >= ${from}::timestamptz
          AND executed_at < ${to}::timestamptz
          AND canceled = FALSE
          AND price > 0
        ORDER BY executed_at, id
      `,
      2,
      10_000,
    )) as TickRow[];
  } catch (err) {
    if (!isResponseTooLargeError(err)) throw err;
    if (depth >= MAX_SPLIT_DEPTH) {
      throw new Error(
        `lottery tick scan: slice ${describeSlice(slice)} still too large after ${MAX_SPLIT_DEPTH} splits`,
        { cause: err },
      );
    }
    const midMs = slice.fromMs + (slice.toMs - slice.fromMs) / 2;
    // Lower half first, so the merged rows stay in time order.
    const halves = await settleAll([
      readSlice(
        db,
        { fromMs: slice.fromMs, toMs: midMs, open: false },
        depth + 1,
      ),
      readSlice(
        db,
        { fromMs: midMs, toMs: slice.toMs, open: slice.open },
        depth + 1,
      ),
    ]);
    return halves.flat();
  }
}

/**
 * Settle every promise before returning, so a failure doesn't leave the
 * others running behind the caller. Returns the values in order, or throws the
 * first rejection in input order (not in time order, so the error is the same
 * on every run of the same failure).
 */
async function settleAll<T>(promises: Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(promises);
  const values: T[] = [];
  for (const outcome of settled) {
    if (outcome.status === 'rejected') throw outcome.reason;
    values.push(outcome.value);
  }
  return values;
}

/**
 * Group scan rows by chain and normalise each into an OptionTradeTick. The
 * rows must already be in time order: a chain's ticks keep the order they
 * arrive in.
 */
export function groupTickRows(rows: readonly TickRow[]): LotteryTickScan {
  const groups = new Map<string, ChainGroup>();
  for (const r of rows) {
    let g = groups.get(r.option_chain);
    if (!g) {
      g = {
        ticker: r.ticker,
        optionChain: r.option_chain,
        optionType: r.option_type,
        strike: Number(r.strike),
        expiry: r.expiry,
        ticks: [],
        oi: 0,
      };
      groups.set(r.option_chain, g);
    }
    g.ticks.push({
      executedAt: new Date(r.executed_at),
      optionChain: r.option_chain,
      optionType: r.option_type,
      strike: Number(r.strike),
      // OptionTradeTick.expiry is typed as Date — the detector uses it
      // for parity with the parquet shape; a UTC midnight Date matches.
      expiry: new Date(`${r.expiry}T00:00:00Z`),
      price: Number(r.price),
      size: r.size,
      underlyingPrice:
        r.underlying_price != null ? Number(r.underlying_price) : null,
      side: r.side,
      impliedVolatility:
        r.implied_volatility != null ? Number(r.implied_volatility) : null,
      delta: r.delta != null ? Number(r.delta) : null,
      gamma: r.gamma != null ? Number(r.gamma) : null,
      openInterest: r.open_interest,
    });
    // Take the per-chain max OI — matches Python p14.py
    // `g['open_interest'].max()`.
    if (r.open_interest != null && r.open_interest > g.oi) {
      g.oi = r.open_interest;
    }
  }
  return { scanned: rows.length, groups };
}

/**
 * Read the trades of the last SCAN_WINDOW_MIN minutes before `scanEnd` and
 * group them by chain. `scanEnd` is the one instant the whole run is anchored
 * on: nothing here asks the database for the time.
 */
export async function scanLotteryTicks(
  db: DbSql,
  scanEnd: Date,
): Promise<LotteryTickScan> {
  const firstMs = scanEnd.getTime() - SCAN_WINDOW_MIN * SLICE_MS;
  const perSlice = await settleAll(
    Array.from({ length: SCAN_WINDOW_MIN }, (_, i) =>
      readSlice(
        db,
        {
          fromMs: firstMs + i * SLICE_MS,
          toMs: firstMs + (i + 1) * SLICE_MS,
          open: i === SCAN_WINDOW_MIN - 1,
        },
        0,
      ),
    ),
  );
  return groupTickRows(perSlice.flat());
}
