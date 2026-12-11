/**
 * Shared GEXBot decoder + panel constants used by the 10-min adapter
 * cron (`populate-periscope-from-gexbot`) and the two 1-min readers
 * (`/api/periscope-map`, `/api/gex-landscape`).
 *
 * Lives in _lib so endpoints don't have to reach into cron handlers
 * to import the decoder.
 */

export type PanelName = 'gamma' | 'charm' | 'vanna';

export const PANELS: PanelName[] = ['gamma', 'charm', 'vanna'];

export const PANEL_TO_CATEGORY: Record<PanelName, string> = {
  gamma: 'gamma_zero',
  charm: 'charm_zero',
  vanna: 'vanna_zero',
};

/** Single ticker covered today. NDX is on the roadmap; not yet wired. */
export const TICKER = 'SPX';

/** How old a GEXBot capture can be before we treat it as stale and
 *  refuse to serve / write it. Shared between cron and endpoint so
 *  the freshness contract is one number, not two. */
export const STALENESS_CUTOFF_MS = 5 * 60 * 1000;

/** Lookback used by the map endpoint to find a "prior" slice for
 *  sign-flip detection. Matches the 10-min slice cadence the
 *  detect-periscope-* crons compare against. */
export const PRIOR_LOOKBACK_MIN = 10;

/** Upper bound on how far back we'll hunt for a prior slice when the
 *  ideal 10-min lookback has no data (e.g. first session minutes). */
export const PRIOR_LOOKBACK_FLOOR_MIN = 30;

export interface GexbotStatePayload {
  spot?: number;
  ticker?: string;
  timestamp?: number;
  min_dte?: number;
  major_negative?: number;
  major_positive?: number;
  mini_contracts?: unknown[][];
}

export interface DecodedStrike {
  strike: number;
  value: number;
}

export interface DecodedStrikeWithHistory extends DecodedStrike {
  /**
   * Position-4 priors array: the strike's value at [t-5m, t-15m, t-30m]
   * (verified: vendor EOD history matches at exactly those lags, the
   * consumers probe fits at 5/15/30 with 0.017-0.020 relative error vs
   * 0.16-0.42 elsewhere, and three vendor integration docs list only the
   * 5, 15 and 30 minute lookback windows). null when sparse.
   */
  prev5m: number | null;
  prev15m: number | null;
  prev30m: number | null;
}

/**
 * Internal: the `mini_contracts` array of a stored capture, or `null` when
 * there is none to read. `gexbot_api_capture.raw_response` is a NOT NULL
 * jsonb column, and JSON `null` (or a string, or an array) satisfies that, so
 * the payload is typed `unknown` and checked here rather than trusted. An
 * array payload falls through to the `mini_contracts` check: it has no such
 * property.
 */
function readMiniContracts(payload: unknown): unknown[] | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const arr = (payload as GexbotStatePayload).mini_contracts;
  return Array.isArray(arr) ? arr : null;
}

/**
 * Internal: a `mini_contracts` row passes the strike/value gates that
 * both decoders share. Returns the parsed strike + value, or `null` if
 * the row is malformed / sparse (caller should `continue`).
 */
function parseRowCore(row: unknown): { strike: number; value: number } | null {
  if (!Array.isArray(row) || row.length < 4) return null;
  // Number(null) coerces to 0 — explicit null/undefined check.
  if (row[0] == null || row[3] == null) return null;
  const strike = Number(row[0]);
  const value = Number(row[3]);
  if (!Number.isFinite(strike) || !Number.isFinite(value)) return null;
  return { strike: Math.round(strike), value };
}

/**
 * Read a single prev-window slot from position-4. Returns `null` when
 * the slot is missing, non-finite, or position-4 itself isn't an array.
 */
function readPrev(row: unknown[], idx: number): number | null {
  const arr = row[4];
  if (!Array.isArray(arr) || idx >= arr.length) return null;
  const raw = arr[idx];
  if (raw == null) return null;
  const v = Number(raw);
  return Number.isFinite(v) ? v : null;
}

/**
 * Decode GEXBot's `mini_contracts` array. Per spec 2.13.0 each row is:
 *   [strike, call_ivol, put_ivol, greek value, priors array,
 *    put classified volume, put volume priors]
 * and in public API responses the last two are 0 and null, e.g.
 *   [7795, 0, 0, -68.8, [-25.62, -49.67, -48.69], 0, null]
 * Position-3 is the signed Greek value for the panel (gamma at the
 * gamma_zero endpoint, charm at charm_zero, etc.), a net taker
 * imbalance from GEXBot's orderflow classification engine, not a
 * dealer position: positive = traders (takers) are net long that Greek at
 * the strike. It is returned in that taker-side sign and never negated
 * (owner decision D1 revised, 2026-10-29: GEXBot flow and UW Periscope's
 * MM position estimate are different measurements, not mirror images).
 * Live priors arrays hold 3 entries: the strike's value at t-5,
 * t-15 and t-30 min (vendor-confirmed windows, not t-1/5/10).
 *
 * Rows with non-numeric position-0 or position-3 are dropped — the
 * payload occasionally includes sparse rows for far-OTM strikes with
 * no classified flow.
 *
 * Returns `[]` for any payload that is not an object holding a
 * `mini_contracts` array (see `readMiniContracts`).
 */
export function decodeStrikes(payload: unknown): DecodedStrike[] {
  const arr = readMiniContracts(payload);
  if (arr == null) return [];
  const out: DecodedStrike[] = [];
  for (const row of arr) {
    const parsed = parseRowCore(row);
    if (parsed == null) continue;
    out.push(parsed);
  }
  return out;
}

/**
 * Same row-validity gates as `decodeStrikes`, but also lifts position-4
 * (the priors array, `[t-5m, t-15m, t-30m]` per strike, vendor-confirmed) into the result so the
 * frontend can compute Δ% windows without a second DB read.
 *
 * Position-4 can be absent, shorter than 3, or contain null / NaN
 * entries — each missing slot maps to `null`. Position-3 staying valid
 * is what keeps the row; we never drop a row purely on missing history.
 *
 * Returns `[]` for any payload that is not an object holding a
 * `mini_contracts` array (see `readMiniContracts`).
 */
export function decodeStrikesWithHistory(
  payload: unknown,
): DecodedStrikeWithHistory[] {
  const arr = readMiniContracts(payload);
  if (arr == null) return [];
  const out: DecodedStrikeWithHistory[] = [];
  for (const row of arr) {
    const parsed = parseRowCore(row);
    if (parsed == null) continue;
    // `parseRowCore` confirmed `row` is an array with length >= 4.
    out.push({
      ...parsed,
      prev5m: readPrev(row as unknown[], 0),
      prev15m: readPrev(row as unknown[], 1),
      prev30m: readPrev(row as unknown[], 2),
    });
  }
  return out;
}

export interface DecodedStrikeIv {
  /**
   * Listed strike as the vendor sent it. Not rounded, unlike `DecodedStrike`:
   * ETF chains list half-dollar strikes, and the ATM pick needs the real one.
   */
  strike: number;
  /** Call implied vol as a fraction (0.126 = 12.6%); null when not quoted. */
  callIv: number | null;
  /** Put implied vol, same unit and rule. */
  putIv: number | null;
}

/** GEXBot's own EOD files write an IV above this (1000%) as 0. */
const MAX_IVOL = 10;

/**
 * One IV slot. The vendor sends 0 where it has no quote, so 0 means absent,
 * as does anything negative, non-finite or over `MAX_IVOL`.
 */
function readIvol(raw: unknown): number | null {
  if (raw == null) return null;
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 && v <= MAX_IVOL ? v : null;
}

/**
 * Decode the call and put implied vols GEXBot sends at positions 1 and 2 of
 * every `mini_contracts` row (the Options Profile "skew dots"). The vendor
 * documents the same row layout for every state Greek category
 * (docs.gexbot.com/apidocs/state/state-op), so the columns sit at the same
 * positions in any capture. It does not say the values match across
 * categories; callers read one category and do not fall back to another.
 *
 * A row is kept on a finite strike alone: unlike `decodeStrikes`, a null
 * Greek at position 3 does not drop it, because the IV does not depend on it.
 */
export function decodeStrikeIvs(
  payload: GexbotStatePayload,
): DecodedStrikeIv[] {
  const arr = payload.mini_contracts;
  if (!Array.isArray(arr)) return [];
  const out: DecodedStrikeIv[] = [];
  for (const row of arr) {
    if (!Array.isArray(row) || row.length < 3 || row[0] == null) continue;
    const strike = Number(row[0]);
    if (!Number.isFinite(strike)) continue;
    out.push({ strike, callIv: readIvol(row[1]), putIv: readIvol(row[2]) });
  }
  return out;
}
