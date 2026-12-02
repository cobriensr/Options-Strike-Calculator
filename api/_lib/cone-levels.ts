/**
 * The stored 0DTE straddle cone, read from `cone_levels` (one row a session,
 * written by the compute-cone cron at about 08:32 CT).
 *
 * The analyze and Periscope readers of the cone go through here, so their
 * as-of gate is one statement. (check-cone-breach reads today's row directly
 * and holds `calc_time` itself, as the floor of the bars it judges.) A cone
 * exists only from its `calc_time`: a backtest at 08:15 CT, or a replay of a
 * Periscope slice from before the calc, must not be handed the 08:32 cone.
 * With `asOf` (an absolute instant, as `parseEntryTimeAsUtc` and the replay
 * read produce) the row is returned only when `calc_time <= asOf`. Without it
 * (a live run, or an entry time that did not parse) the row is returned
 * whenever it exists.
 *
 * A read that fails rejects. It does not return null, which means "no cone for
 * that date"; each caller decides how to degrade.
 */

import { getDb } from './db.js';

export interface ConeLevels {
  coneUpper: number;
  coneLower: number;
  coneWidth: number;
  asymmetryPts: number;
  spotAtCalc: number;
}

/**
 * The cone stored for `date` (YYYY-MM-DD), or null when there is no row, or
 * when `asOf` is before its `calc_time`.
 */
export async function fetchConeLevels(
  date: string,
  asOf?: string,
): Promise<ConeLevels | null> {
  const sql = getDb();
  // One statement for both cases: a NULL bound turns the gate off. Each use of
  // the parameter carries its own cast, so the planner types both.
  const bound = asOf ?? null;
  const rows = (await sql`
    SELECT cone_upper, cone_lower, cone_width, asymmetry_pts, spot_at_calc
    FROM cone_levels
    WHERE date = ${date}
      AND (${bound}::timestamptz IS NULL OR calc_time <= ${bound}::timestamptz)
  `) as Array<{
    cone_upper: string | number;
    cone_lower: string | number;
    cone_width: string | number;
    asymmetry_pts: string | number;
    spot_at_calc: string | number;
  }>;
  const r = rows[0];
  if (r == null) return null;
  return {
    coneUpper: Number(r.cone_upper),
    coneLower: Number(r.cone_lower),
    coneWidth: Number(r.cone_width),
    asymmetryPts: Number(r.asymmetry_pts),
    spotAtCalc: Number(r.spot_at_calc),
  };
}
