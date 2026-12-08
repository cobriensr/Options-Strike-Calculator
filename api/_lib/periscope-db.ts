/**
 * Shared types and Neon-value coercers for the `periscope_analyses` table
 * (migration 103), used by the read endpoints (chat list and detail,
 * playbook, lesson list and update), `periscope-calibration.ts` and
 * `anchor-legs.ts`.
 *
 * The row writers that once lived here (`savePeriscopeAnalysis`,
 * `completePeriscopeAnalysis`) and the embedding-summary and parent-chain
 * readers went away with `/api/periscope-chat`: nothing called them.
 */

/**
 * The 3-mode lifecycle (Phase 6 of the periscope-chat overhaul):
 *   - `pre_trade` — one daily read at/before the open. No parent.
 *   - `intraday` — every 10-min slice during the session. Parent is
 *     today's pre_trade or the previous intraday read in the chain.
 *   - `debrief` — one end-of-day read. Parent is the last intraday.
 */
export type PeriscopeMode = 'pre_trade' | 'intraday' | 'debrief';

/** Allowed bias enum values (mirrors DB CHECK constraint). */
export type PeriscopeBias =
  | 'long-only'
  | 'short-only'
  | 'fade-only'
  | 'two-sided'
  | 'no-trade';

/** Allowed confidence enum values (mirrors DB CHECK constraint). */
export type PeriscopeConfidence = 'low' | 'medium' | 'high';

/**
 * Values of the `status` column (migration #142). Mirrors the DB CHECK on
 * `status`. The writers of these states are retired: the auto-playbook
 * endpoint, which inserted `'in_progress'` and updated to `'complete'` /
 * `'failed'` / `'truncated'` after the Claude call, and the manual chat
 * insert, which took the column's `'complete'` default. No code inserts a row
 * or writes `status` any more, so the column holds historical rows. The
 * writers that remain update other columns of existing rows:
 * `api/periscope-chat-update.ts` (`calibration_quality`, `regime_tag`) and
 * `ml/src/compute_realized_outcomes.py` (the `realized_*` columns).
 */
export type PeriscopeAnalysisStatus =
  | 'in_progress'
  | 'complete'
  | 'failed'
  | 'truncated';

/** Concrete level anchors lifted from the playbook JSON. */
export interface PeriscopeKeyLevels {
  gamma_floor: number | null;
  gamma_ceiling: number | null;
  magnet: number | null;
  charm_zero: number | null;
}

/**
 * Coerce a Postgres DATE column value to an ISO `YYYY-MM-DD` string.
 *
 * `@neondatabase/serverless` returns DATE columns as JavaScript `Date`
 * objects (midnight UTC of the stored date), not strings. Casting via
 * `as string` is a TypeScript lie — the runtime value is a Date, and
 * any subsequent string comparison (e.g. `tradingDate !== row.trading_date`)
 * fails because JS `!==` between a string and a Date is always true.
 * Template-literal interpolation then renders the Date via `.toString()`,
 * yielding "Wed May 06 2026 00:00:00 GMT+0000 (Coordinated Universal Time)"
 * which is what surfaced in the user-visible error message.
 *
 * Use this helper at every row-mapping site that exposes `trading_date`
 * to a downstream string consumer.
 */
export function toIsoDate(v: unknown): string {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v);
}

/**
 * Coerce a Postgres TIMESTAMPTZ column value to a full ISO 8601 string.
 *
 * Same `Date`-object-from-Neon-driver issue as `toIsoDate`. Use this at
 * every row-mapping site that exposes a TIMESTAMPTZ to a downstream
 * string consumer (or to a `new Date(...)` constructor that would
 * silently coerce but violate the typed contract).
 */
export function toIsoTimestamp(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return String(v);
}
