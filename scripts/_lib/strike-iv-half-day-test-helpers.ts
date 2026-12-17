/**
 * Fixtures for the strike-iv half-day repair tests: rows as the cron wrote them
 * before and after the Phase 1 fix. Shared by strike-iv-half-day.test.ts (pure
 * functions) and strike-iv-half-day-pglite.test.ts (the run, on pglite).
 *
 * Each run is built from a true volatility: the option price is the
 * Black-Scholes price at the expiry's real close, and the stored IV is that
 * price inverted with the time the cron's code used. Before the fix that was
 * 16:00 ET, so the stored IV reads `sigma * sqrt(T_true / T_16)` too low.
 */

import {
  blackScholesPrice,
  impliedVolatility,
} from '../../src/utils/black-scholes.js';
import { sessionCloseMs } from '../../src/utils/closed-session.js';
import { getETCloseUtcIso } from '../../src/utils/timezone.js';
import {
  STRIKE_IV_MIN_T_MS,
  STRIKE_IV_YEAR_MS,
  strikeIvTimeToExpiryYears,
} from '../../api/_lib/strike-iv-time.js';
import type { RawRow } from './strike-iv-half-day.js';

export const HALF_DAY = '2026-11-27';
export const CHRISTMAS_EVE = '2026-12-24';

/** 13:00 ET on the 2026-11-27 half day (EST: 18:00Z). */
export const CLOSE_13 = sessionCloseMs(HALF_DAY) as number;
/** 16:00 ET the same day: what the cron used before the fix. */
export const CLOSE_16 = Date.parse(getETCloseUtcIso(HALF_DAY) as string);
/** Epoch ms of a UTC instant, written `HH:MM:SS` on 2026-11-27. */
export const at1127 = (clock: string): number =>
  Date.parse(`${HALF_DAY}T${clock}Z`);

export type Code = 'old' | 'fixed';

export interface RunOptions {
  /** When the cron run started. */
  nowMs: number;
  /** `old`: the 16:00 ET close. `fixed`: the real close (Phase 1). */
  code: Code;
  expiry?: string;
  ticker?: string;
  /** When the insert landed (the stored `ts`); default 1.5 s after the run start. */
  tsMs?: number;
  /** Microseconds past the millisecond, 0 to 999. */
  tsMicros?: number;
  /** The volatility the quotes were priced with. */
  sigma?: number;
  spot?: number;
  /** Strikes on each side of the spot. */
  perSide?: number;
  /** Points between strikes; default 10, and 0.5 close to the expiry, where a far strike prices at zero. */
  step?: number;
}

/** A row ready to INSERT, with the texts the database would hold. */
export interface SeedRow {
  ticker: string;
  strike: string;
  side: 'call' | 'put';
  expiry: string;
  spot: string;
  ivMid: string | null;
  ivBid: string | null;
  ivAsk: string | null;
  midPrice: string;
  oi: number;
  volume: number;
  /** Microsecond UTC ISO, `2026-11-27T16:00:01.500123Z`. */
  ts: string;
}

const fixedOrNull = (value: number | null, digits: number): string | null =>
  value == null ? null : value.toFixed(digits);

/** The stored `ts` text: epoch ms plus microseconds, as `to_char(... US)` prints it. */
export function tsText(tsMs: number, micros = 0): string {
  const iso = new Date(tsMs).toISOString();
  return `${iso.slice(0, 23)}${String(micros).padStart(3, '0')}Z`;
}

/** One cron run's rows for an expiry, as the old or the fixed code stored them. */
export function seedRun(options: RunOptions): SeedRow[] {
  const {
    nowMs,
    code,
    expiry = HALF_DAY,
    ticker = 'SPXW',
    sigma = 0.18,
    spot = 6800,
    perSide = 5,
    step = 10,
  } = options;
  const tsMs = options.tsMs ?? nowMs + 1500;
  const close13 = sessionCloseMs(expiry) as number;
  const close16 = Date.parse(getETCloseUtcIso(expiry) as string);

  // The price is the real option's: time to the real close, floored like the cron.
  const tTrue =
    Math.max(close13 - nowMs, STRIKE_IV_MIN_T_MS) / STRIKE_IV_YEAR_MS;
  const tStored =
    code === 'old'
      ? Math.max(close16 - nowMs, STRIKE_IV_MIN_T_MS) / STRIKE_IV_YEAR_MS
      : strikeIvTimeToExpiryYears(expiry, nowMs);
  if (tStored == null) return [];

  const rows: SeedRow[] = [];
  const legs: Array<{ side: 'call' | 'put'; strike: number }> = [];
  for (let i = 1; i <= perSide; i += 1) {
    legs.push({ side: 'put', strike: spot - step * i });
    legs.push({ side: 'call', strike: spot + step * i });
  }
  for (const { side, strike } of legs) {
    const mid = Number(
      blackScholesPrice(spot, strike, sigma, tTrue, side).toFixed(4),
    );
    const bid = Number((mid * 0.95).toFixed(4));
    const ask = Number((mid * 1.05).toFixed(4));
    const stored = (price: number): number | null => {
      const iv = impliedVolatility(price, spot, strike, tStored, side);
      return iv == null ? null : Number(iv.toFixed(5));
    };
    const ivMid = stored(mid);
    // The cron drops a row whose mid IV does not solve; so does the fixture.
    if (ivMid == null) continue;
    rows.push({
      ticker,
      strike: strike.toFixed(2),
      side,
      expiry,
      spot: spot.toFixed(4),
      ivMid: fixedOrNull(ivMid, 5),
      ivBid: fixedOrNull(stored(bid), 5),
      ivAsk: fixedOrNull(stored(ask), 5),
      midPrice: mid.toFixed(4),
      oi: 100,
      volume: 10,
      ts: tsText(tsMs, options.tsMicros ?? 123),
    });
  }
  return rows;
}

/** The mids of an expiring run, per strike a side: on a 0.05 tick they sit on a 0.025 grid. */
const EXPIRING_MIDS = [0.175, 0.15, 0.125, 0.1, 0.075] as const;
/** Half a tick: the bid and ask sit this far either side of the mid. */
const HALF_TICK = 0.025;

export interface ExpiringRunOptions {
  /** When the cron run started. */
  nowMs: number;
  /** When the insert landed (the stored `ts`). */
  tsMs: number;
  expiry?: string;
  ticker?: string;
  spot?: number;
  /**
   * Scales the stored IVs by 1 + this. At 4 hours of T a 0.2% bias moves the
   * run start recovered from them by about a minute, which is the error the
   * recovery has near the close; 0 leaves it good to a few seconds.
   */
  ivBias?: number;
}

/**
 * One cron run of the old code a minute or so from the close, quoted the way a
 * near-expiry contract is: the mid is 0.075 to 0.175 on a 0.05 tick, and the
 * bid and ask sit a tick apart around it. The stored IV is the mid inverted
 * with the time to 16:00 ET, so it is small (about 0.012) and rounded to 5
 * places, which is what makes a recovered run start loose here. (With r = 0 any
 * price between intrinsic and the spot inverts, so the quotes need no
 * volatility behind them.)
 */
export function expiringRun(options: ExpiringRunOptions): SeedRow[] {
  const {
    nowMs,
    tsMs,
    expiry = HALF_DAY,
    ticker = 'SPXW',
    spot = 6800,
    ivBias = 0,
  } = options;
  const close16 = Date.parse(getETCloseUtcIso(expiry) as string);
  const tOld =
    Math.max(close16 - nowMs, STRIKE_IV_MIN_T_MS) / STRIKE_IV_YEAR_MS;

  const rows: SeedRow[] = [];
  for (const [i, mid] of EXPIRING_MIDS.entries()) {
    for (const side of ['put', 'call'] as const) {
      // Further from the spot, cheaper: 1.5 points out for 0.175, 2.3 for 0.075.
      const offset = 1.5 + i * 0.2;
      const strike = side === 'call' ? spot + offset : spot - offset;
      const stored = (price: number): string | null => {
        const iv = impliedVolatility(price, spot, strike, tOld, side);
        return iv == null ? null : (iv * (1 + ivBias)).toFixed(5);
      };
      const ivMid = stored(mid);
      // The cron drops a row whose mid IV does not solve; so does the fixture.
      if (ivMid == null) continue;
      rows.push({
        ticker,
        strike: strike.toFixed(2),
        side,
        expiry,
        spot: spot.toFixed(4),
        ivMid,
        ivBid: stored(Number((mid - HALF_TICK).toFixed(3))),
        ivAsk: stored(Number((mid + HALF_TICK).toFixed(3))),
        midPrice: mid.toFixed(4),
        oi: 100,
        volume: 10,
        ts: tsText(tsMs, 123),
      });
    }
  }
  return rows;
}

/** The raw row `readGroups` would return for a seeded row, with a given id. */
export function toRaw(row: SeedRow, id: number): RawRow {
  return {
    id: String(id),
    ts: row.ts,
    strike: row.strike,
    side: row.side,
    spot: row.spot,
    iv_mid: row.ivMid,
    iv_bid: row.ivBid,
    iv_ask: row.ivAsk,
    mid_price: row.midPrice,
    oi: row.oi,
    volume: row.volume,
  };
}

/** Raw rows for a whole run, ids counted up from `firstId`. */
export function rawRun(options: RunOptions, firstId = 1): RawRow[] {
  return seedRun(options).map((row, i) => toRaw(row, firstId + i));
}
