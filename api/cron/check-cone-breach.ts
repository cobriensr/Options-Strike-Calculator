/**
 * GET /api/cron/check-cone-breach
 *
 * Every minute during RTH, reads today's SPX 1-min bars, applies
 * `firstConeBreaches` (api/_lib/cone-math.ts) against today's
 * `cone_levels` row and records the FIRST breach per direction per session
 * into `cone_breach_events`. Cron repeats are idempotent via
 * UNIQUE (date, direction) — re-runs after a breach are no-ops.
 *
 * The rule, not the SQL, decides what counts: only regular-session bars
 * (`market_time = 'r'`) that closed after the cone's `calc_time`, in time
 * order. The cron reads every bar for the day, so a candle cron that caught
 * up several minutes in one batch still records the first breach rather than
 * judging only the newest bar, and the history rebuild, which applies the
 * same rule to stored bars, agrees with live by construction. `breach_time`
 * is the breaching bar's CLOSE time (its `timestamp`, the bar start, plus
 * 60 s): the moment the close was known.
 *
 * What it records is a fact: the first 1-minute close beyond each cone bound.
 * It claims nothing about what price does next. The earlier reading, that a
 * breach tends to extend rather than fade (short-vol sellers buying back their
 * shorts), was untested, and on the full-width cone at least 46% of breach
 * days closed back inside it (checked 2026-12-02). The Periscope block, the
 * trade plan and the skill state the breach as a fact for the same reason.
 *
 * Schedule: `* 13-21 * * 1-5` — every minute during the same RTH window
 * the rest of the cron fleet uses (DST-tuned UTC, M-F).
 *
 * Idempotency:
 *   - cone_breach_events has UNIQUE (date, direction). ON CONFLICT DO
 *     NOTHING means a breach in the same direction is recorded once.
 *   - The cron silently exits if today has no cone_levels row yet
 *     (compute-cone writes it at 09:32 ET in both DST regimes; this
 *     cron's market gate opens at 09:25 ET, so for the first few minutes
 *     it correctly does nothing).
 *
 * Errors: an unparseable cone bound, cone calc time or SPX close returns
 * `error` (a red check-in) and sends a fingerprinted Sentry warning, since
 * the wrapper captures only thrown errors.
 *
 * Spec: docs/superpowers/specs/periscope-html-ingestion-2026-05-07.md
 *       (Phase 1 — cone breach detection) and
 *       docs/superpowers/specs/2026-11-28-cone-width-fix-design.md
 *       (Phase 1c — the shared breach rule)
 */

import { getDb, withDbRetry } from '../_lib/db.js';
import {
  withCronInstrumentation,
  type CronResult,
} from '../_lib/cron-instrumentation.js';
import { firstConeBreaches, type ConeBar } from '../_lib/cone-math.js';
import { Sentry } from '../_lib/sentry.js';

const JOB = 'check-cone-breach';

interface ConeRow {
  cone_upper: string | number;
  cone_lower: string | number;
  calc_time: string | Date;
}

interface BarRow {
  close: string | number;
  timestamp: string | Date;
  market_time: string;
}

function num(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === 'number' ? v : Number.parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

export default withCronInstrumentation(
  JOB,
  async (ctx): Promise<CronResult> => {
    const { today, logger } = ctx;
    const sql = getDb();

    const coneRows = (await withDbRetry(
      () => sql`
        SELECT cone_upper, cone_lower, calc_time
        FROM cone_levels
        WHERE date = ${today}
        LIMIT 1
      `,
      2,
      10_000,
    )) as ConeRow[];

    if (coneRows.length === 0) {
      // compute-cone hasn't run yet today (or failed). Silent skip — the
      // pre-9:31 minutes legitimately have no cone to check against.
      return {
        status: 'skipped',
        metadata: { reason: 'no_cone_for_today' },
      };
    }

    const coneUpper = num(coneRows[0]!.cone_upper);
    const coneLower = num(coneRows[0]!.cone_lower);
    if (coneUpper == null || coneLower == null) {
      logger.warn({ today }, 'check-cone-breach: cone bounds unparseable');
      // The wrapper answers a returned `error` with a red check-in only; this
      // is the Sentry event. One fingerprint: the bad row stays all day and
      // this runs every minute.
      Sentry.captureMessage(`${JOB}: cone bounds unparseable`, {
        level: 'warning',
        fingerprint: [JOB, 'cone-bounds-unparseable'],
        tags: { 'cron.anomaly': 'cone-bounds-unparseable' },
        extra: {
          today,
          coneUpper: coneRows[0]!.cone_upper,
          coneLower: coneRows[0]!.cone_lower,
        },
      });
      return {
        status: 'error',
        metadata: { reason: 'cone_bounds_unparseable' },
      };
    }

    // calc_time is NOT NULL TIMESTAMPTZ, so this only fails on a driver or
    // schema surprise. Without it the rule can't tell a bar from before the
    // cone from one after it, so the rule must not run.
    const calcTime = new Date(coneRows[0]!.calc_time);
    if (Number.isNaN(calcTime.getTime())) {
      logger.warn({ today }, 'check-cone-breach: cone calc_time unparseable');
      Sentry.captureMessage(`${JOB}: cone calc_time unparseable`, {
        level: 'warning',
        fingerprint: [JOB, 'calc-time-unparseable'],
        tags: { 'cron.anomaly': 'calc-time-unparseable' },
        extra: { today, calcTime: coneRows[0]!.calc_time },
      });
      return {
        status: 'error',
        metadata: { reason: 'calc_time_unparseable' },
      };
    }

    // Every SPX bar stored for today, oldest first. The SQL leaves the
    // boundary to firstConeBreaches (regular session, after calc_time), so
    // the rule has one definition and one test. A trading day holds at most
    // about a thousand rows here, so this stays one small read per minute.
    const barRows = (await withDbRetry(
      () => sql`
        SELECT close, timestamp, market_time
        FROM index_candles_1m
        WHERE symbol = 'SPX'
          AND date = ${today}
        ORDER BY timestamp ASC
      `,
      2,
      10_000,
    )) as BarRow[];

    if (barRows.length === 0) {
      // No SPX bar yet for today — too early in the session, or the SPX
      // candle cron hasn't filled this minute yet. Silent skip; the next
      // tick will retry.
      return {
        status: 'skipped',
        metadata: { reason: 'no_spx_bar_for_today' },
      };
    }

    const bars: ConeBar[] = [];
    for (const row of barRows) {
      const close = num(row.close);
      if (close == null) {
        logger.warn({ today }, 'check-cone-breach: SPX close unparseable');
        Sentry.captureMessage(`${JOB}: SPX close unparseable`, {
          level: 'warning',
          fingerprint: [JOB, 'spx-close-unparseable'],
          tags: { 'cron.anomaly': 'spx-close-unparseable' },
          extra: { today, close: row.close, timestamp: row.timestamp },
        });
        return {
          status: 'error',
          metadata: { reason: 'spx_close_unparseable' },
        };
      }
      bars.push({
        timestamp: new Date(row.timestamp),
        market_time: row.market_time,
        close,
      });
    }

    // At most two events, one per side. The single-row INSERT keeps the
    // direction an interpolated value, so tests can read it from the call
    // args, and ON CONFLICT keeps the first row if a side already breached.
    const breaches = firstConeBreaches(bars, calcTime, {
      upper: coneUpper,
      lower: coneLower,
    });
    let recorded = 0;
    for (const breach of breaches) {
      const inserted = (await withDbRetry(
        () => sql`
          INSERT INTO cone_breach_events (
            date, direction, breach_time,
            spot_at_breach, cone_bound_at_breach, pts_past_bound
          )
          VALUES (
            ${today}, ${breach.side}, ${breach.breachTime.toISOString()},
            ${breach.spot}, ${breach.bound}, ${breach.ptsPast}
          )
          ON CONFLICT (date, direction) DO NOTHING
          RETURNING id
        `,
        2,
        10_000,
      )) as Array<{ id: number }>;
      if (inserted.length > 0) {
        recorded += 1;
        logger.info(
          {
            today,
            direction: breach.side,
            breachTime: breach.breachTime.toISOString(),
            spot: breach.spot,
            bound: breach.bound,
            ptsPast: breach.ptsPast,
          },
          'check-cone-breach: first breach recorded',
        );
      }
    }

    return {
      status: 'success',
      metadata: {
        date: today,
        coneUpper,
        coneLower,
        bars: bars.length,
        breaches: breaches.length,
        recorded,
      },
    };
  },
  { requireApiKey: false },
);
