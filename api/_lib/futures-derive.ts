/**
 * Shared helpers for derived 1-minute futures snapshots.
 *
 * Both the fetch-futures-snapshot cron and the /api/futures/snapshot
 * endpoint compute the same derived metrics (latest price, 1H change,
 * day change, volume ratio) from the `futures_bars` table. The
 * cron passes `new Date()`; the endpoint passes a user-supplied
 * historical timestamp. Behavior is otherwise identical.
 *
 * Key invariants:
 *   - The volume ratio compares like with like: today's volume from the
 *     9:30 ET cash open through the newest bar used, against the average over
 *     the same number of minutes after the open in the full cash sessions
 *     before the trade date. A trade date that is not a trading day (a
 *     weekend, a holiday) has no cash open, so it has no ratio, whatever
 *     Globex traded. Nor is there one when today has bars for under 90% of
 *     its cash-session minutes so far: a hole would read as light volume.
 *   - "Latest bar" is the most recent bar that has closed by `at`
 *     (`ts <= at - 60 s`), NOT the absolute latest bar for the symbol.
 *     This is what makes the historical picker correct — walking back in
 *     time must not leak future information, and neither may the minute
 *     `at` is still inside. uw-stream emits a minute's bar only once a
 *     print of a later minute has arrived (`_flush` in futures_trades.py),
 *     so a quiet root's previous bar can still be missing when the live
 *     cron reads; the cron sees at most this set (a bar that lands late is
 *     simply absent from what it saw). Reading this set for a past `at` is
 *     the closest reproduction of the row the cron wrote.
 *   - A bar only stands in for the price at a moment T if it printed
 *     within MAX_BAR_AGE_MS of T (see below). A symbol whose latest bar
 *     is older than that has no snapshot at all.
 *   - Percentages are clamped to ±999 as a defensive guard against
 *     NUMERIC(8,4) overflow.
 */
import { getDb } from './db.js';
import logger from './logger.js';
import { getETMarketOpenUtcIso } from '../../src/utils/timezone.js';
import {
  cashSessionMinutes,
  getEarlyCloseHourET,
  isTradingDay,
  priorTradingDay,
} from '../../src/data/marketHours.js';

// ── Constants ───────────────────────────────────────────────

// DX (ICE) and VX1/VX2 (Cboe CFE) are not carried by the UW futures feed
// and are not snapshotted: DX had no bars after 2026-03-05, VX none since
// April. The VIX term structure comes from spot VIX / VIX3M instead
// (vix-term-structure.ts).
export const FUTURES_SYMBOLS = ['ES', 'NQ', 'ZN', 'RTY', 'CL', 'GC'] as const;

/**
 * Oldest a 1-minute bar may be and still count as the price at a moment.
 *
 * Without this bound, "latest bar at or before `at`" happily returned
 * the 2026-09-03 ES close for four weeks after the feed stopped, and the
 * cron wrote it into every futures_snapshots row.
 *
 * Why 15 minutes:
 *   - The snapshot cron runs every 5 min; 15 min = three missed cron
 *     slots, so an outage stops producing rows within 15 minutes.
 *   - Healthy bars land within ~1-2 min (1m bars, written once the
 *     next minute starts printing).
 *   - Measured on futures_bars 2026-08-03..2026-09-03: outside the
 *     daily break, weekends and feed outages, ES/NQ/RTY never went more
 *     than 10 min between bars. CL/ZN are thinner (CL 16, ZN 31 gaps of
 *     15-55 min that month, ~80% overnight); those slots are dropped
 *     rather than showing a price nobody has traded at for 15+ minutes.
 *
 * Those gap counts are from the Databento era. uw-stream writes a
 * symbol's minute bar only once a print lands in a later minute, so a
 * thin symbol's newest bar lags by its next quiet stretch and the
 * UW-era drop rate for CL/ZN will be somewhat higher — re-measure after
 * the UW soak.
 *
 * Live runs that get no row for a symbol, besides real outages:
 *   - The first slot after each 17:00 CT reopen (Sunday and weekdays):
 *     the newest bar is the pre-break close (>= 60 min old). Rows resume
 *     at the next slot once post-reopen bars land. The 1H change is also
 *     null from ~17:15 to 18:00 CT, while its reference moment falls
 *     inside the break.
 *   - CME holiday halts and early closes. isFuturesMarketOpen knows only
 *     the weekly schedule, so the cron still runs then and now writes
 *     nothing instead of the pre-halt price.
 *   - Thin-symbol quiet stretches (CL/ZN above).
 * A historical pick (/api/futures/snapshot?at=) inside a closure returns
 * no snapshot for that symbol — the pre-close price is not the price
 * "at" a moment when nothing trades.
 */
const MAX_BAR_AGE_MS = 15 * 60 * 1000;

/**
 * A 1-minute bar stamped `ts` covers [ts, ts + 1 min), so it has closed, and
 * is visible, only once `at >= ts + 60 s`. Bars are minute-aligned, so
 * `ts <= at - 60 s` admits the bar of the previous minute and never the bar
 * of the minute `at` falls in.
 */
const BAR_CLOSE_LAG_MS = 60 * 1000;

/** The volume baseline looks at this many full cash sessions. */
const VOLUME_BASELINE_SESSIONS = 20;

/**
 * Fewest of those sessions with a bar in the stretch for a volume ratio: an
 * average of a few days says little.
 */
const VOLUME_MIN_SESSIONS = 10;

/**
 * Of today's cash-session minutes so far, the percent that need a bar for a
 * volume ratio. A bar exists only for a minute with a print, so a quiet minute
 * counts as missing. A cash session that ends under this has no ratio all
 * evening.
 */
const VOLUME_MIN_TODAY_BARS_PCT = 90;

export type FuturesSymbol = (typeof FUTURES_SYMBOLS)[number];

export interface SnapshotRow {
  symbol: FuturesSymbol;
  price: number;
  change1hPct: number | null;
  changeDayPct: number | null;
  volumeRatio: number | null;
  /** Timestamp of the latest bar actually used for `price`. */
  latestTs: string;
}

/**
 * Outcome of computeSnapshot for one symbol.
 *   - `fresh`: a snapshot from a bar within MAX_BAR_AGE_MS of `at`.
 *   - `stale`: bars exist but the newest is too old — a stopped feed.
 *     Both fields are null when the bar's ts is unparseable.
 *   - `missing`: no bar closed by `at` at all (e.g. a symbol never
 *     ingested).
 */
export type SnapshotResult =
  | { kind: 'fresh'; snapshot: SnapshotRow }
  | { kind: 'stale'; latestTs: string | null; ageMinutes: number | null }
  | { kind: 'missing' };

/** Defensive clamp against NUMERIC(8,4) overflow in futures_snapshots. */
function clampPct(v: number | null): number | null {
  return v != null ? Math.max(-999, Math.min(999, v)) : null;
}

/**
 * Epoch ms of a bar's `ts`. Neon returns TIMESTAMPTZ as an ISO string
 * or a Date depending on the driver path; null/unparseable → null.
 */
function barTsMs(ts: unknown): number | null {
  if (ts == null) return null;
  const ms = ts instanceof Date ? ts.getTime() : new Date(String(ts)).getTime();
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Close of a reference bar, or null when the row is missing, its ts is
 * unparseable, or it falls outside [fromMs, toMs]. Keeps a % change from
 * being computed against a bar that doesn't represent the reference
 * moment (e.g. a pre-outage bar standing in for "one hour ago").
 */
function closeWithin(
  row: Record<string, unknown> | undefined,
  fromMs: number,
  toMs: number,
): number | null {
  if (!row) return null;
  const tsMs = barTsMs(row.ts);
  if (tsMs == null || tsMs < fromMs || tsMs > toMs) return null;
  const close = Number.parseFloat(String(row.close));
  return Number.isFinite(close) ? close : null;
}

/** Percent change from `ref` to `price`; null when there's no usable ref. */
function pctChange(price: number, ref: number | null): number | null {
  return ref != null && ref !== 0 ? ((price - ref) / ref) * 100 : null;
}

/**
 * The 9:30 ET opens, as UTC instants, of the `n` full cash sessions before
 * `tradeDate`, nearest first. A full session is a trading day that is not an
 * early close, so the list reaches further back past holidays and half days.
 */
function fullSessionOpensBefore(tradeDate: string, n: number): string[] {
  const opens: string[] = [];
  let day = tradeDate;
  while (opens.length < n) {
    day = priorTradingDay(day);
    if (getEarlyCloseHourET(day) == null) {
      opens.push(getETMarketOpenUtcIso(day)!);
    }
  }
  return opens;
}

// ── computeSnapshot ─────────────────────────────────────────

/**
 * Compute a single symbol's snapshot as of `at`.
 *
 * @param symbol    Futures symbol (ES, NQ, ZN, etc.)
 * @param tradeDate ET calendar date used for "day change" and today's
 *                  volume; the volume baseline is the sessions before it
 *                  (typically `getETDateStr(at)`). When it is not a trading
 *                  day the volume ratio is null.
 * @param at        The "now" moment from the caller's perspective. The
 *                  latest bar is the most recent bar that has closed by
 *                  `at` (`ts <= at - 60 s`). Today's volume runs from the
 *                  open through that bar, and the baseline covers as many
 *                  minutes after each past open, so a late feed shortens both
 *                  sides alike. Too many missing cash-session minutes today
 *                  give no ratio (VOLUME_MIN_TODAY_BARS_PCT).
 * @returns         `fresh` with the snapshot, `stale` when the latest closed
 *                  bar is more than MAX_BAR_AGE_MS older than `at`, or
 *                  `missing` when there is no such bar. DB errors reject.
 */
export async function computeSnapshot(
  symbol: FuturesSymbol,
  tradeDate: string,
  at: Date,
): Promise<SnapshotResult> {
  const sql = getDb();
  const atMs = at.getTime();
  // Only bars that have closed by `at` count (see BAR_CLOSE_LAG_MS).
  const closedMs = atMs - BAR_CLOSE_LAG_MS;
  const closedIso = new Date(closedMs).toISOString();

  // Latest bar that has closed by `at`
  const latestRows = await sql`
    SELECT close, ts FROM futures_bars
    WHERE symbol = ${symbol}
      AND ts <= ${closedIso}
    ORDER BY ts DESC LIMIT 1
  `;
  if (latestRows.length === 0) return { kind: 'missing' };

  // Freshness gate. The age is checked here rather than in SQL so the
  // caller and the log can say how stale the feed is. An unparseable ts
  // can't be shown to be fresh, so it is treated as stale.
  const latestMs = barTsMs(latestRows[0]!.ts);
  if (latestMs == null || atMs - latestMs > MAX_BAR_AGE_MS) {
    const stale = {
      kind: 'stale',
      latestTs: latestMs == null ? null : new Date(latestMs).toISOString(),
      ageMinutes:
        latestMs == null ? null : Math.round((atMs - latestMs) / 60_000),
    } as const;
    logger.info(
      {
        symbol,
        at: at.toISOString(),
        latestTs: stale.latestTs,
        ageMinutes: stale.ageMinutes,
      },
      'latest futures bar is stale — skipping snapshot',
    );
    return stale;
  }

  const latestTs = new Date(latestMs).toISOString();
  const price = Number.parseFloat(String(latestRows[0]!.close));

  // 1H change: bar at or before (at - 60m), and no more than
  // MAX_BAR_AGE_MS before it — otherwise, after a feed gap, the
  // "hour-ago" bar would be from before the outage. Deliberately not shifted
  // by BAR_CLOSE_LAG_MS: it is the bound the cron has always used, so the 1h
  // change spans about 59 minutes.
  const oneHourAgoMs = atMs - 60 * 60 * 1000;
  const hourAgoRows = await sql`
    SELECT close, ts FROM futures_bars
    WHERE symbol = ${symbol}
      AND ts <= ${new Date(oneHourAgoMs).toISOString()}
    ORDER BY ts DESC LIMIT 1
  `;
  const change1hPct = pctChange(
    price,
    closeWithin(hourAgoRows[0], oneHourAgoMs - MAX_BAR_AGE_MS, oneHourAgoMs),
  );

  // Day change: earliest bar on the picked trade date at or after the
  // ET cash-session open (9:30 AM ET). The UTC offset is DST-aware —
  // 13:30Z during EDT, 14:30Z during EST — so we derive it from the
  // tradeDate itself rather than hardcoding a UTC hour.
  const dayOpenTs = getETMarketOpenUtcIso(tradeDate);
  if (!dayOpenTs) {
    // Malformed tradeDate — skip day-scoped metrics but keep the
    // latest-price + 1H-change computations above.
    return {
      kind: 'fresh',
      snapshot: {
        symbol,
        price,
        change1hPct: clampPct(change1hPct),
        changeDayPct: null,
        volumeRatio: null,
        latestTs,
      },
    };
  }
  const dayOpenRows = await sql`
    SELECT close, ts FROM futures_bars
    WHERE symbol = ${symbol}
      AND ts >= ${dayOpenTs}
    ORDER BY ts ASC LIMIT 1
  `;
  // The open bar must print within MAX_BAR_AGE_MS of 9:30 ET (a later
  // first bar means the feed was down at the open) and must have closed by
  // `at` (before the open, or a historical pick, it would be a future bar).
  // Days with no cash session (Sunday evening) therefore get null.
  const dayOpenMs = new Date(dayOpenTs).getTime();
  const changeDayPct = pctChange(
    price,
    closeWithin(
      dayOpenRows[0],
      dayOpenMs,
      Math.min(closedMs, dayOpenMs + MAX_BAR_AGE_MS),
    ),
  );

  // Baseline: the same stretch of each past session, from its own 9:30 ET open
  // to as many minutes after it as the newest bar used is after today's, both
  // ends included. One index range scan of (symbol, ts) per session. A session
  // with no bar in its stretch sums to NULL, which AVG and COUNT skip. Before
  // today's open each stretch ends before it starts, so no session counts.
  // A past session with a hole counts as it is: the gap repair
  // (backfill-futures-gaps) fills it by the next morning.
  const elapsedMs = latestMs - dayOpenMs;
  const opens = fullSessionOpensBefore(tradeDate, VOLUME_BASELINE_SESSIONS);
  const ends = opens.map((open) =>
    new Date(new Date(open).getTime() + elapsedMs).toISOString(),
  );
  const baselineRows = await sql`
    SELECT AVG(s.vol) AS avg_vol, COUNT(s.vol)::int AS sessions
    FROM unnest(${opens}::timestamptz[], ${ends}::timestamptz[])
      AS w(open_ts, end_ts)
    CROSS JOIN LATERAL (
      SELECT SUM(volume) AS vol
      FROM futures_bars
      WHERE symbol = ${symbol}
        AND ts >= w.open_ts
        AND ts <= w.end_ts
    ) s
  `;

  // Today's volume through that same bar (one that landed since the first query
  // would count on this side only), and how many of the cash-session minutes
  // have a bar.
  const cashMinutes = cashSessionMinutes(tradeDate);
  const cashEndTs = new Date(dayOpenMs + cashMinutes * 60_000).toISOString();
  const todayVolRows = await sql`
    SELECT SUM(volume) AS today_vol,
           COUNT(*) FILTER (WHERE ts < ${cashEndTs})::int AS cash_bars
    FROM futures_bars
    WHERE symbol = ${symbol}
      AND ts >= ${dayOpenTs}
      AND ts <= ${latestTs}
  `;
  // From the open through the newest bar used, both included. Capped at the
  // cash session: the 16:00-17:00 CT break must not blank the evening.
  const expectedBars = Math.min(cashMinutes, elapsedMs / 60_000 + 1);

  let volumeRatio: number | null = null;
  const baseline = baselineRows[0];
  const today = todayVolRows[0];
  // A day with no cash session has no open to count from: its overnight volume
  // would be set against stretches that hold whole cash sessions.
  if (
    isTradingDay(tradeDate) &&
    Number(baseline?.sessions) >= VOLUME_MIN_SESSIONS &&
    // Asked as "enough bars", so a missing count gives no ratio.
    Number(today?.cash_bars) * 100 >=
      expectedBars * VOLUME_MIN_TODAY_BARS_PCT &&
    today?.today_vol
  ) {
    const avgVol = Number.parseFloat(String(baseline!.avg_vol));
    const todayVol = Number.parseFloat(String(today.today_vol));
    if (avgVol > 0) {
      volumeRatio = todayVol / avgVol;
    }
  }

  return {
    kind: 'fresh',
    snapshot: {
      symbol,
      price,
      change1hPct: clampPct(change1hPct),
      changeDayPct: clampPct(changeDayPct),
      volumeRatio,
      latestTs,
    },
  };
}
