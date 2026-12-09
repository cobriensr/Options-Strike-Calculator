/**
 * GET /api/futures/snapshot
 *
 * Returns a futures snapshot for the frontend Futures Panel.
 *
 * Default mode (no `at`): reads from `futures_snapshots` (populated
 *   every 5 min by the fetch-futures-snapshot cron) and returns the
 *   rows at today's latest cron timestamp. The cron writes a row only
 *   for symbols with a fresh bar, so a symbol that was stale on that run
 *   (e.g. a quiet CL/ZN) is absent rather than shown at an old price.
 *
 * Historical mode (`?at=<ISO>`): derives a snapshot on the fly from
 *   the 1-minute `futures_bars` table, using the same `computeSnapshot`
 *   logic as the cron but with the caller-supplied moment. Nearest-bar
 *   snapping: the latest bar is the most recent bar closed by `at`
 *   (`ts <= at - 60 s`), and a symbol whose latest bar is more than
 *   MAX_BAR_AGE_MS (15 min) before `at` is omitted — so a pick inside a
 *   weekend / maintenance closure or a feed outage returns no snapshot
 *   for that symbol.
 *
 * ES-SPX basis is computed from whichever snapshot set is returned. The SPX
 * reference is the SPX of the latest `market_snapshots` slot at or before the
 * same moment (now, or the picked `at`) on that trade date; if no slot
 * qualifies, `esSpxBasis = null`. See `fetchSpxForDate`.
 *
 * `vixTermStructure` (spot VIX / VIX3M ratio + UW's VIX-futures label,
 * see vix-term-structure.ts) is live-only: neither source has history,
 * so it is null in historical mode. It replaces the VX1/VX2 spread,
 * which never had a data source.
 *
 * Owner-or-guest: Yes (matches ML Insights pattern).
 * Cache: private, s-maxage=60 (data updates every 5 min).
 */

import type { VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { getDb, withDbRetry } from '../_lib/db.js';
import { Sentry } from '../_lib/sentry.js';
import { guardOwnerOrGuestEndpoint } from '../_lib/api-helpers.js';
import { withRequestScope } from '../_lib/request-scope.js';
import { sendDbErrorResponse } from '../_lib/transient-db-response.js';
import logger from '../_lib/logger.js';
import { warnUnparseableEntryTimes } from '../_lib/db-snapshots.js';
import { slotMsOf } from '../_lib/quote-freshness.js';
import { getETDateStr } from '../../src/utils/timezone.js';
import {
  FUTURES_SYMBOLS,
  computeSnapshot,
  type SnapshotRow,
} from '../_lib/futures-derive.js';
import {
  fetchVixTermStructure,
  type VixTermStructure,
} from '../_lib/vix-term-structure.js';

// ── Types ───────────────────────────────────────────────────

interface FuturesSnapshotItem {
  symbol: string;
  price: number;
  change1hPct: number | null;
  changeDayPct: number | null;
  volumeRatio: number | null;
}

interface FuturesSnapshotResponse {
  snapshots: FuturesSnapshotItem[];
  /** Null in historical mode (no history for either source). */
  vixTermStructure: VixTermStructure | null;
  esSpxBasis: number | null;
  updatedAt: string | null;
  oldestTs: string | null;
  requestedAt: string | null;
}

// ── Query validation ────────────────────────────────────────

/**
 * Small tolerance for future-`at` values to accommodate client clock
 * skew without allowing the user to "see the future". Any actual bar
 * with `ts > Date.now()` can't exist anyway — this just prevents a
 * picker that's a few seconds ahead of the server from 400ing.
 */
const FUTURE_AT_TOLERANCE_MS = 60_000;

const querySchema = z.object({
  // UTC-only. The frontend picker is <input type="datetime-local"> (no
  // offset); we expect it to round-trip through new Date(...).toISOString()
  // before hitting the endpoint, producing a `Z`-suffixed value. Accepting
  // arbitrary offsets would create two representations of the same moment
  // and muddy the nearest-bar semantics.
  at: z
    .string()
    .datetime()
    .refine(
      (v) => new Date(v).getTime() <= Date.now() + FUTURE_AT_TOLERANCE_MS,
      'at must not be in the future',
    )
    .optional(),
});

// ── Helpers ─────────────────────────────────────────────────

function round2(v: number | null): number | null {
  return v != null ? Number.parseFloat(v.toFixed(2)) : null;
}

/**
 * Fetch `MIN(ts)` from futures_bars. Used to populate the picker's
 * minimum allowed datetime. Returns `null` if the table is empty.
 */
async function fetchOldestTs(): Promise<string | null> {
  const sql = getDb();
  const rows = await withDbRetry(
    () => sql`SELECT MIN(ts) AS oldest FROM futures_bars`,
    2,
    10_000,
  );
  const oldest = rows[0]?.oldest;
  if (!oldest) return null;
  return new Date(String(oldest)).toISOString();
}

interface SpxSnapshotRow {
  spx: string;
  entry_time: string;
  created_at: string | Date;
}

/**
 * The SPX to pair with the ES price at `at`: that of the latest
 * `market_snapshots` slot on `tradeDate` at or before `at`.
 *
 * A row's slot is the instant its `entry_time` label names on `tradeDate`
 * (`slotMsOf`). A row whose slot is after `at` is skipped, and so is one whose
 * label doesn't parse (reported through `warnUnparseableEntryTimes`, except
 * "pre-market", which has no slot by design). A tie on the slot, two labels
 * for one instant such as "1:00 PM CT" and "2:00 PM ET", goes to the newer
 * `created_at`. Null when no row qualifies, such as a pick before the day's
 * first snapshot. The row's SPX was read when the row was saved, up to a few
 * minutes after its slot (the 8:30 row is saved about 08:31:50 CT), so the
 * pairing is to the slot, not to the exact second.
 *
 * This replaces a read of the date's row with the newest `created_at`, which
 * paired the wrong SPX in two cases:
 * - Live: a same-day replay saved later carries an earlier slot's SPX, yet it
 *   is the newest save, so it was taken for the current one.
 * - A historical pick (`?at=`): ES at the picked moment was paired with the
 *   day's last SPX, so a day that rallied 30 points after the pick read about
 *   30 points off.
 *
 * No `created_at` bound: for a past day a replay is valid history of its
 * slot, and for the live view every row was saved before now. There is no
 * staleness bound either, by the owner's choice (2026-12-08): the live view
 * after the close pairs ES now with the day's 3:00 PM CT row. UNIQUE(date,
 * entry_time) caps the read at about 300 rows.
 */
async function fetchSpxForDate(
  tradeDate: string,
  at: Date,
): Promise<number | null> {
  const sql = getDb();
  const rows = (await withDbRetry(
    () => sql`
      SELECT spx, entry_time, created_at FROM market_snapshots
      WHERE date = ${tradeDate} AND spx IS NOT NULL
    `,
    2,
    10_000,
  )) as SpxSnapshotRow[];

  warnUnparseableEntryTimes(
    tradeDate,
    rows.map((row) => row.entry_time),
  );

  const atMs = at.getTime();
  let best: { slotMs: number; createdMs: number; spx: string } | null = null;
  for (const row of rows) {
    const slotMs = slotMsOf(tradeDate, row.entry_time);
    if (slotMs == null || slotMs > atMs) continue;
    const createdMs = new Date(row.created_at).getTime();
    const isLater =
      best == null ||
      slotMs > best.slotMs ||
      (slotMs === best.slotMs && createdMs > best.createdMs);
    if (isLater) best = { slotMs, createdMs, spx: row.spx };
  }
  if (best == null) return null;
  return Number.parseFloat(best.spx);
}

// ── Handler ─────────────────────────────────────────────────

export default withRequestScope(
  'GET',
  '/api/futures/snapshot',
  async (req, res, done) => {
    if (await guardOwnerOrGuestEndpoint(req, res, done)) return;

    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) {
      done({ status: 400 });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(400).json({
        error: 'Invalid query',
        details: z.flattenError(parsed.error),
      });
    }

    try {
      if (parsed.data.at) {
        const result = await handleHistorical(parsed.data.at, res);
        done({ status: 200 });
        return result;
      }
      const result = await handleLatest(res);
      done({ status: 200 });
      return result;
    } catch (err) {
      sendDbErrorResponse(res, err, {
        label: 'futures_snapshot',
        serverErrorBody: { error: 'Internal error' },
        done,
      });
      return;
    }
  },
);

// ── Latest (default) path ───────────────────────────────────

async function handleLatest(res: VercelResponse) {
  const sql = getDb();
  const now = new Date();
  const tradeDate = getETDateStr(now);

  // Runs alongside the DB reads. Never rejects, so if a DB read throws
  // first this promise is simply dropped.
  const vixTermPromise = fetchVixTermStructure();

  // Get all symbols at the latest snapshot timestamp for today
  // Uses inline MAX to avoid JS Date round-trip precision loss
  const rows = await withDbRetry(
    () => sql`
      SELECT symbol, price, change_1h_pct, change_day_pct, volume_ratio, ts
      FROM futures_snapshots
      WHERE trade_date = ${tradeDate}
        AND ts = (
          SELECT MAX(ts) FROM futures_snapshots
          WHERE trade_date = ${tradeDate}
        )
      ORDER BY symbol
    `,
    2,
    10_000,
  );

  const oldestTs = await fetchOldestTs();

  if (rows.length === 0) {
    // VIX term structure doesn't depend on futures bars — still return it.
    const vixTermStructure = await vixTermPromise;
    res.setHeader(
      'Cache-Control',
      'private, s-maxage=60, stale-while-revalidate=30',
    );
    return res.status(200).json({
      snapshots: [],
      vixTermStructure,
      esSpxBasis: null,
      updatedAt: null,
      oldestTs,
      requestedAt: null,
    } satisfies FuturesSnapshotResponse);
  }

  const latestTs = rows[0]!.ts
    ? new Date(String(rows[0]!.ts)).toISOString()
    : null;

  const snapshots: FuturesSnapshotItem[] = rows.map((r) => ({
    symbol: String(r.symbol),
    price: Number.parseFloat(String(r.price)),
    change1hPct:
      r.change_1h_pct != null
        ? Number.parseFloat(String(r.change_1h_pct))
        : null,
    changeDayPct:
      r.change_day_pct != null
        ? Number.parseFloat(String(r.change_day_pct))
        : null,
    volumeRatio:
      r.volume_ratio != null ? Number.parseFloat(String(r.volume_ratio)) : null,
  }));

  const esSpxBasis = await deriveEsSpxBasis(snapshots, tradeDate, now);
  const vixTermStructure = await vixTermPromise;

  const response: FuturesSnapshotResponse = {
    snapshots,
    vixTermStructure,
    esSpxBasis: round2(esSpxBasis),
    updatedAt: latestTs,
    oldestTs,
    requestedAt: null,
  };

  res.setHeader(
    'Cache-Control',
    'private, s-maxage=60, stale-while-revalidate=30',
  );
  return res.status(200).json(response);
}

// ── Historical path ─────────────────────────────────────────

async function handleHistorical(atIso: string, res: VercelResponse) {
  const pickedDate = new Date(atIso);
  const tradeDate = getETDateStr(pickedDate);

  // Derive each symbol's snapshot in parallel. We use Promise.allSettled
  // so a single failing symbol doesn't take down the whole response —
  // same pattern the cron uses.
  const results = await Promise.allSettled(
    FUTURES_SYMBOLS.map((sym) => computeSnapshot(sym, tradeDate, pickedDate)),
  );

  const derived: SnapshotRow[] = [];
  let anyRejected = false;
  for (const result of results) {
    if (result.status === 'rejected') {
      logger.warn(
        { err: result.reason },
        'historical computeSnapshot failed for one symbol',
      );
      Sentry.captureException(result.reason);
      anyRejected = true;
    } else if (result.value.kind === 'fresh') {
      // `stale` / `missing` symbols are omitted — no price at `at`.
      derived.push(result.value.snapshot);
    }
  }

  const oldestTs = await fetchOldestTs();

  if (derived.length === 0) {
    if (anyRejected) {
      Sentry.captureMessage('futures snapshot: all symbols failed', {
        level: 'error',
      });
    }
    res.setHeader(
      'Cache-Control',
      'private, s-maxage=60, stale-while-revalidate=30',
    );
    return res.status(200).json({
      snapshots: [],
      vixTermStructure: null,
      esSpxBasis: null,
      updatedAt: null,
      oldestTs,
      requestedAt: atIso,
    } satisfies FuturesSnapshotResponse);
  }

  const snapshots: FuturesSnapshotItem[] = derived.map((d) => ({
    symbol: d.symbol,
    price: d.price,
    change1hPct: d.change1hPct,
    changeDayPct: d.changeDayPct,
    volumeRatio: d.volumeRatio,
  }));

  // updatedAt = the newest actual bar ts across derived symbols
  let updatedAt: string | null = null;
  for (const d of derived) {
    if (!updatedAt || d.latestTs > updatedAt) {
      updatedAt = d.latestTs;
    }
  }

  const esSpxBasis = await deriveEsSpxBasis(snapshots, tradeDate, pickedDate);

  const response: FuturesSnapshotResponse = {
    snapshots,
    vixTermStructure: null,
    esSpxBasis: round2(esSpxBasis),
    updatedAt,
    oldestTs,
    requestedAt: atIso,
  };

  res.setHeader(
    'Cache-Control',
    'private, s-maxage=60, stale-while-revalidate=30',
  );
  return res.status(200).json(response);
}

// ── Cross-symbol derivations ────────────────────────────────

async function deriveEsSpxBasis(
  snapshots: FuturesSnapshotItem[],
  tradeDate: string,
  at: Date,
): Promise<number | null> {
  const es = snapshots.find((s) => s.symbol === 'ES');
  if (!es) return null;
  const spx = await fetchSpxForDate(tradeDate, at);
  if (spx == null) return null;
  return es.price - spx;
}
