/**
 * The rebuild of the stored cone breach events, `cone_breach_events` (spec:
 * docs/superpowers/specs/2026-11-28-cone-width-fix-design.md, Phase 3). Logic
 * for scripts/rebuild-cone-breaches.ts; it lives here so vitest covers it
 * (scripts/_lib/**).
 *
 * Why. The stored events were found against the half-width cone, by a cron that
 * judged only the newest bar and counted pre-market bars. After the cone repair
 * (scripts/repair-cone-levels.ts) they would say a cone was breached that the
 * stored row says never was (2026-11-24: an upper breach at 7194.02 against a
 * repaired upper bound of 7228.65). This replays each session's SPX bars through
 * `firstConeBreaches` (api/_lib/cone-math.ts), the rule the live cron now uses,
 * against the repaired bounds and calc_time, so history and live agree by
 * construction. It also stamps `breach_time` with the bar's CLOSE time, which
 * restamps the old start-time rows, and fills the sessions the 2026-07-24 to
 * 09-04 candle-feed outage left without events.
 *
 * What it plans, for each `cone_levels` date before today, from the stored row
 * and that date's `index_candles_1m` SPX bars:
 * - the parity error is over CONE_PARITY_MAX_ERR_PTS (a stale-mark day, the
 *   rows the cone repair skipped or deleted): skipped and listed, never rebuilt
 *   against bounds that were not computed from sound marks.
 * - the stored bounds are not the repaired ones (the cone repair has not run on
 *   the date): skipped and listed, since the rule would judge the bars against
 *   the half-width cone.
 * - an input that is not a number, a bar with no readable close, a RangeError
 *   from the rule (an Invalid Date calc_time, a bound that is not finite), or no
 *   regular-session SPX bar after calc_time (a session the candle feed never
 *   filled: the rule finds no breach in no bars, and reading that as "no
 *   breach" would delete the date's stored events): the date is listed as an
 *   error and left alone, and the run goes on with the others. One bad stored
 *   row must not stop it after other dates are written. The run exits 1.
 * - otherwise the rule's events replace the date's stored ones, and a date whose
 *   events already are those is "same" and written no more. A date is replaced
 *   whole: its stored events deleted and its rebuilt ones inserted.
 * Today and any later date are never rebuilt: a live session's events belong to
 * the live cron.
 *
 * The run. A dry run is the default: it reads the database and writes a plan
 * file under the backup directory and nothing to the database. `--apply --plan F`
 * refuses at once on a weekday from 13:00 to 22:59 UTC, when the live cron
 * inserts into this table (the candle repair's window). It refuses if F was
 * written for another database, or if F's scope covers more than one date and
 * `--all` is not also given. It plans afresh and refuses unless every date's
 * stored and rebuilt events are the ones in F (a date F lists that already holds
 * F's rebuilt events is fine: a second apply writes nothing). It then writes a
 * backup file (with `wx`) and does the deletes, then the inserts, 500 rows to a
 * statement, in one transaction: not one per date. A stored event is deleted
 * only where it still holds the values the read found. `--undo-file F --apply`
 * deletes the rebuilt events (each only where it still holds its values) and
 * puts the stored ones back with their original ids and timestamps. It refuses a
 * backup written for another database, and the live window too.
 *
 * The tool prints or writes no name derived from DATABASE_URL (`host/name`, see
 * `databaseOf` in db-host.ts) until a query on it has succeeded.
 */

import { resolve } from 'node:path';
import { z } from 'zod';

import {
  CONE_PARITY_MAX_ERR_PTS,
  computeCone,
  conePassesParity,
  firstConeBreaches,
  regularBarsAfterCalc,
  type ConeBar,
  type FirstConeBreach,
} from '../../api/_lib/cone-math.js';
import { getDb, withDbRetry } from '../../api/_lib/db.js';
import { getETToday } from '../../src/utils/timezone.js';
import {
  EventSchema,
  ScopeSchema,
  arrayParams,
  checkDate,
  chunksOf,
  commit,
  coversManyDates,
  insertEventsStatement,
  listLine,
  readConeRows,
  readEvents,
  readFileAs,
  requireSameDatabase,
  requireUsableDatabase,
  scopeLabel,
  wasMoved,
  writeNewFile,
  type ConeRowText,
  type EventRowText,
  type Scope,
  type Stmt,
} from './cone-levels-repair.js';
import { databaseOf } from './db-host.js';

type Sql = ReturnType<typeof getDb>;

/** Where the plan and backup files go, relative to the working directory. */
export const BACKUP_DIR = 'docs/tmp/cone-breach-rebuild';
/** Dates of bars per read (R5): a session holds up to about a thousand rows. */
const BAR_DATES_PER_READ = 10;
/** The stored cone is the repaired one when it is within half a cent of it. */
const REPAIRED_TOLERANCE = 0.006;

// ── The window the live cron is writing in ──────────────────────────────────

/** First and last UTC hour of the crons' weekday window, as the candle repair's. */
const LIVE_FIRST_UTC_HOUR = 13;
const LIVE_LAST_UTC_HOUR = 22;

/**
 * The refusal to print when a write would start on a weekday from 13:00 to
 * 22:59 UTC (8:00 AM-5:59 PM CT in daylight time, 7:00 AM-4:59 PM CT
 * otherwise), else null. check-cone-breach inserts into `cone_breach_events`
 * every minute in that window, and a rebuild that deletes and inserts could race
 * it. Holidays are not known here: the guard is the cron's registered hours, not
 * the market's. A dry run writes nothing and is not refused.
 */
export function liveWindowRefusal(): string | null {
  const now = new Date();
  const weekday = now.getUTCDay();
  const hour = now.getUTCHours();
  const busy =
    weekday >= 1 &&
    weekday <= 5 &&
    hour >= LIVE_FIRST_UTC_HOUR &&
    hour <= LIVE_LAST_UTC_HOUR;
  if (!busy) return null;
  return `Refusing to write on a weekday ${String(LIVE_FIRST_UTC_HOUR).padStart(2, '0')}:00–${String(LIVE_LAST_UTC_HOUR).padStart(2, '0')}:59 UTC: the live check-cone-breach cron inserts into cone_breach_events then, and a rebuild could race it. That window is 8:00 AM-5:59 PM CT in daylight time, 7:00 AM-4:59 PM CT otherwise. Run after 23:00 UTC (6 PM CDT, 5 PM CST), or on a weekend. A dry run is not refused. Nothing was written.`;
}

// ── Instants and rows ───────────────────────────────────────────────────────

const PG_INSTANT =
  /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d+))?([+-]\d{2})(?::?(\d{2}))?$/;

/**
 * A Postgres `timestamptz::text` (`2026-11-27 14:32:21.123456+00`) as a Date, to
 * the millisecond. Invalid Date for anything else, `infinity` included, so the
 * rule refuses it: no reliance on the engine's reading of a non-ISO string.
 */
export function pgInstant(text: string): Date {
  const m = PG_INSTANT.exec(text.trim());
  if (m == null) return new Date(Number.NaN);
  const [, day, time, fraction = '', hh, mm = '00'] = m;
  const ms = `${fraction}000`.slice(0, 3);
  return new Date(`${day}T${time}.${ms}${hh}:${mm}`);
}

/** A SPX 1-minute bar as read: its start, its session and its close, as text. */
export interface BarText {
  timestamp: string;
  market_time: string;
  close: string;
}

/** An event the rule returned, as the text its columns store. */
export interface RebuiltEvent {
  date: string;
  direction: 'upper' | 'lower';
  /** ISO UTC, e.g. 2026-11-27T17:01:00.000Z. */
  breach_time: string;
  spot_at_breach: string;
  cone_bound_at_breach: string;
  pts_past_bound: string;
}

const REBUILT_KEYS = [
  'date',
  'direction',
  'breach_time',
  'spot_at_breach',
  'cone_bound_at_breach',
  'pts_past_bound',
] as const;

const rebuiltOf = (date: string, e: FirstConeBreach): RebuiltEvent => ({
  date,
  direction: e.side,
  breach_time: e.breachTime.toISOString(),
  spot_at_breach: e.spot.toFixed(2),
  cone_bound_at_breach: e.bound.toFixed(2),
  pts_past_bound: e.ptsPast.toFixed(2),
});

/** A stored event holds a rebuilt one's values (the time to the millisecond). */
function holds(stored: EventRowText, rebuilt: RebuiltEvent): boolean {
  return (
    stored.date === rebuilt.date &&
    stored.direction === rebuilt.direction &&
    pgInstant(stored.breach_time).getTime() ===
      new Date(rebuilt.breach_time).getTime() &&
    Number(stored.spot_at_breach) === Number(rebuilt.spot_at_breach) &&
    Number(stored.cone_bound_at_breach) ===
      Number(rebuilt.cone_bound_at_breach) &&
    Number(stored.pts_past_bound) === Number(rebuilt.pts_past_bound)
  );
}

/** The stored events are exactly the rebuilt ones, one for one by direction. */
export function sameEvents(
  stored: readonly EventRowText[],
  rebuilt: readonly RebuiltEvent[],
): boolean {
  return (
    stored.length === rebuilt.length &&
    rebuilt.every((r) =>
      stored.some((s) => s.direction === r.direction && holds(s, r)),
    )
  );
}

const sameRebuilt = (
  a: readonly RebuiltEvent[],
  b: readonly RebuiltEvent[],
): boolean =>
  a.length === b.length &&
  a.every((e, i) => {
    const other = b[i];
    return other != null && REBUILT_KEYS.every((k) => e[k] === other[k]);
  });

const sameStored = (
  a: readonly EventRowText[],
  b: readonly EventRowText[],
): boolean =>
  a.length === b.length &&
  a.every((e, i) => {
    const other = b[i];
    return (
      other != null &&
      (Object.keys(e) as Array<keyof EventRowText>).every(
        (k) => e[k] === other[k],
      )
    );
  });

// ── The plan ────────────────────────────────────────────────────────────────

export type DateStatus = 'same' | 'change' | 'stale' | 'unrepaired' | 'error';

export interface DateRebuild {
  date: string;
  status: DateStatus;
  /** Why a date is skipped or failed: the parity error, the bounds, the message. */
  note: string;
  /** The date's stored events. */
  before: EventRowText[];
  /** What the rule gives. Empty for a date that was skipped or failed. */
  after: RebuiltEvent[];
  /**
   * The regular-session bars after the calc the rule judged: a whole session
   * is about 390. 0 for a date that was skipped or failed.
   */
  bars: number;
}

/** A session with no regular bar after the calc is not a session with no breach. */
const NO_BAR_NOTE = 'no regular-session SPX bar after calc_time';

export interface RebuildPlan {
  dates: DateRebuild[];
  /** Today and later dates, never rebuilt. */
  excluded: string[];
}

type Eligibility =
  | { kind: 'ok'; upper: number; lower: number; calcTime: Date }
  | { kind: 'stale'; note: string }
  | { kind: 'unrepaired'; note: string }
  | { kind: 'error'; note: string };

/** Whether a stored row can be rebuilt against, and with which bounds. */
function eligibility(row: ConeRowText): Eligibility {
  const read = (name: string, text: string): number | string => {
    const value = Number(text);
    return text.trim() === '' || !Number.isFinite(value)
      ? `${name} ${JSON.stringify(text)} is not a number`
      : value;
  };
  const atmStrike = read('atm_strike', row.atm_strike);
  const callMark = read('call_premium', row.call_premium);
  const putMark = read('put_premium', row.put_premium);
  const spot = read('spot_at_calc', row.spot_at_calc);
  if (
    typeof atmStrike === 'string' ||
    typeof callMark === 'string' ||
    typeof putMark === 'string' ||
    typeof spot === 'string'
  ) {
    const why = [atmStrike, callMark, putMark, spot].find(
      (v) => typeof v === 'string',
    );
    return { kind: 'error', note: String(why) };
  }
  const cone = computeCone({ atmStrike, callMark, putMark, spot });
  if (!conePassesParity(cone.parityErrPts)) {
    return {
      kind: 'stale',
      note: `parity error ${(Math.round(cone.parityErrPts * 100) / 100).toFixed(2)}, over ${CONE_PARITY_MAX_ERR_PTS}`,
    };
  }
  const upper = Number(row.cone_upper);
  const lower = Number(row.cone_lower);
  // "Within", not "not past": a stored NaN is within nothing, and `>` on NaN is
  // false, so the comparison has to be the positive one.
  const within = (stored: number, computed: number): boolean =>
    Math.abs(stored - computed) <= REPAIRED_TOLERANCE;
  if (!within(upper, cone.coneUpper) || !within(lower, cone.coneLower)) {
    return {
      kind: 'unrepaired',
      note: `stored ${row.cone_lower} to ${row.cone_upper}, the repaired cone is ${cone.coneLower.toFixed(2)} to ${cone.coneUpper.toFixed(2)}`,
    };
  }
  return { kind: 'ok', upper, lower, calcTime: pgInstant(row.calc_time) };
}

/** The dates whose bars the plan needs: the ones it can rebuild, before today. */
export function barDatesOf(
  cones: readonly ConeRowText[],
  today: string,
): string[] {
  return cones
    .filter((row) => row.date < today && eligibility(row).kind === 'ok')
    .map((row) => row.date);
}

/**
 * Plan every stored cone date before `today`. Pure: the rows, the bars of the
 * dates `barDatesOf` names and the stored events are its only input. A problem
 * with one date is that date's status, never a throw.
 */
export function planRebuild(
  cones: readonly ConeRowText[],
  barsByDate: ReadonlyMap<string, readonly BarText[]>,
  eventsByDate: ReadonlyMap<string, readonly EventRowText[]>,
  today: string,
): RebuildPlan {
  const excluded: string[] = [];
  const dates: DateRebuild[] = [];
  for (const row of cones) {
    if (row.date >= today) {
      excluded.push(row.date);
      continue;
    }
    const before = [...(eventsByDate.get(row.date) ?? [])];
    const done = (
      status: DateStatus,
      note: string,
      after: RebuiltEvent[] = [],
      bars = 0,
    ) => dates.push({ date: row.date, status, note, before, after, bars });
    const e = eligibility(row);
    if (e.kind !== 'ok') {
      done(e.kind, e.note);
      continue;
    }
    try {
      const barList: ConeBar[] = [];
      for (const b of barsByDate.get(row.date) ?? []) {
        const timestamp = pgInstant(b.timestamp);
        const close = Number(b.close);
        if (Number.isNaN(timestamp.getTime()) || !Number.isFinite(close)) {
          throw new RangeError(
            `a SPX bar at ${JSON.stringify(b.timestamp)} has no readable start or close (${JSON.stringify(b.close)})`,
          );
        }
        barList.push({ timestamp, market_time: b.market_time, close });
      }
      // The rule first: it refuses an Invalid Date calc_time with its own
      // message, which says more than "no bars" would.
      const after = firstConeBreaches(barList, e.calcTime, {
        upper: e.upper,
        lower: e.lower,
      }).map((found) => rebuiltOf(row.date, found));
      // With no regular bar after the calc the rule returns no events, the
      // same as for a quiet session. A date whose feed never filled would then
      // look like one with no breach, and plan its stored events deleted. It
      // is an error instead, and its events stay.
      const regular = regularBarsAfterCalc(barList, e.calcTime).length;
      if (regular === 0) {
        done('error', NO_BAR_NOTE);
        continue;
      }
      done(sameEvents(before, after) ? 'same' : 'change', '', after, regular);
    } catch (err) {
      // The rule throws a RangeError for an Invalid Date calc_time or a bound
      // that is not finite. That is this date's problem, not the run's.
      done('error', err instanceof Error ? err.message : String(err));
    }
  }
  return { dates, excluded };
}

export const changesOf = (plan: RebuildPlan): DateRebuild[] =>
  plan.dates.filter((d) => d.status === 'change');

const countEvents = (events: ReadonlyArray<{ direction: string }>) => ({
  total: events.length,
  upper: events.filter((e) => e.direction === 'upper').length,
  lower: events.filter((e) => e.direction === 'lower').length,
});

/** Stored and rebuilt event counts over the dates the rule judged. */
export function tally(plan: RebuildPlan) {
  const judged = plan.dates.filter(
    (d) => d.status === 'same' || d.status === 'change',
  );
  return {
    dates: judged.length,
    stored: countEvents(judged.flatMap((d) => d.before)),
    storedDays: judged.filter((d) => d.before.length > 0).length,
    rebuilt: countEvents(judged.flatMap((d) => d.after)),
    rebuiltDays: judged.filter((d) => d.after.length > 0).length,
  };
}

// ── Reading the database ────────────────────────────────────────────────────

/** The SPX bars of these dates, as text, grouped by date, oldest first. */
async function readBars(
  sql: Sql,
  dates: readonly string[],
): Promise<Map<string, BarText[]>> {
  const byDate = new Map<string, BarText[]>();
  for (let i = 0; i < dates.length; i += BAR_DATES_PER_READ) {
    const chunk = dates.slice(i, i + BAR_DATES_PER_READ);
    const rows = (await withDbRetry(() =>
      sql.query(
        `SELECT to_char(date, 'YYYY-MM-DD') AS date, timestamp::text AS timestamp,
                market_time, close::text AS close
           FROM index_candles_1m
          WHERE symbol = 'SPX' AND date = ANY($1::date[])
          ORDER BY date, timestamp`,
        [chunk],
      ),
    )) as Array<BarText & { date: string }>;
    for (const r of rows) {
      byDate.set(r.date, [
        ...(byDate.get(r.date) ?? []),
        { timestamp: r.timestamp, market_time: r.market_time, close: r.close },
      ]);
    }
  }
  return byDate;
}

/** Read everything the plan needs, and plan. */
async function planFromDatabase(
  sql: Sql,
  scope: { since: string | null; until: string | null },
  today: string,
): Promise<RebuildPlan> {
  const cones = await readConeRows(sql, scope);
  if (cones.length === 0) throw new Error('no cone_levels rows in that range');
  const events = await readEvents(
    sql,
    cones.map((c) => c.date),
  );
  const bars = await readBars(sql, barDatesOf(cones, today));
  return planRebuild(cones, bars, events, today);
}

// ── Writes ──────────────────────────────────────────────────────────────────

const rowArrays = (rows: readonly RebuiltEvent[]): unknown[] =>
  REBUILT_KEYS.map((k) => rows.map((r) => r[k]));

/**
 * The guarded DELETE of stored events: each goes only where it still holds the
 * values the read found. Column names are code constants.
 */
function deleteStoredStatement(events: readonly EventRowText[]): Stmt {
  const text = `
    DELETE FROM cone_breach_events AS e
          USING unnest(${arrayParams(['bigint', 'date', ...Array<string>(5).fill('text')])})
                AS x(id, k, dir, bt, s, b, p)
     WHERE e.id = x.id AND e.date = x.k AND e.direction = x.dir
       AND e.breach_time IS NOT DISTINCT FROM x.bt::timestamptz
       AND e.spot_at_breach IS NOT DISTINCT FROM x.s::numeric
       AND e.cone_bound_at_breach IS NOT DISTINCT FROM x.b::numeric
       AND e.pts_past_bound IS NOT DISTINCT FROM x.p::numeric
    RETURNING 'event'::text AS kind, e.id::text AS key`;
  return {
    text,
    params: [
      events.map((e) => e.id),
      events.map((e) => e.date),
      events.map((e) => e.direction),
      events.map((e) => e.breach_time),
      events.map((e) => e.spot_at_breach),
      events.map((e) => e.cone_bound_at_breach),
      events.map((e) => e.pts_past_bound),
    ],
  };
}

/** The guarded DELETE of rebuilt events (an undo): where they still hold their values. */
function deleteRebuiltStatement(events: readonly RebuiltEvent[]): Stmt {
  const text = `
    DELETE FROM cone_breach_events AS e
          USING unnest(${arrayParams(['date', ...Array<string>(5).fill('text')])})
                AS x(k, dir, bt, s, b, p)
     WHERE e.date = x.k AND e.direction = x.dir
       AND e.breach_time IS NOT DISTINCT FROM x.bt::timestamptz
       AND e.spot_at_breach IS NOT DISTINCT FROM x.s::numeric
       AND e.cone_bound_at_breach IS NOT DISTINCT FROM x.b::numeric
       AND e.pts_past_bound IS NOT DISTINCT FROM x.p::numeric
    RETURNING 'new'::text AS kind,
              to_char(e.date, 'YYYY-MM-DD') || ' ' || e.direction AS key`;
  return { text, params: rowArrays(events) };
}

/** The INSERT of rebuilt events: the first row of a (date, direction) wins. */
function insertRebuiltStatement(events: readonly RebuiltEvent[]): Stmt {
  const text = `
    INSERT INTO cone_breach_events (date, direction, breach_time, spot_at_breach,
                                    cone_bound_at_breach, pts_past_bound)
    SELECT x.k, x.dir, x.bt::timestamptz, x.s::numeric, x.b::numeric, x.p::numeric
      FROM unnest(${arrayParams(['date', ...Array<string>(5).fill('text')])})
           AS x(k, dir, bt, s, b, p)
    ON CONFLICT (date, direction) DO NOTHING
    RETURNING 'new'::text AS kind,
              to_char(date, 'YYYY-MM-DD') || ' ' || direction AS key`;
  return { text, params: rowArrays(events) };
}

/** One date of a plan or a backup. */
export interface MoveDate {
  date: string;
  before: EventRowText[];
  after: RebuiltEvent[];
}

const movesOf = (plan: RebuildPlan): MoveDate[] =>
  changesOf(plan).map((d) => ({
    date: d.date,
    before: d.before,
    after: d.after,
  }));

/** The statements that write a plan: every delete, then every insert. */
function applyStatements(moves: readonly MoveDate[]): Stmt[] {
  return [
    ...chunksOf(moves.flatMap((m) => m.before)).map(deleteStoredStatement),
    ...chunksOf(moves.flatMap((m) => m.after)).map(insertRebuiltStatement),
  ];
}

/** The statements that undo a backup: delete the rebuilt, then put the stored back. */
function undoStatements(moves: readonly MoveDate[]): Stmt[] {
  return [
    ...chunksOf(moves.flatMap((m) => m.after)).map(deleteRebuiltStatement),
    ...chunksOf(moves.flatMap((m) => m.before)).map(insertEventsStatement),
  ];
}

/** What each kind should have moved, as the labels a report names. */
function expectedLabels(
  moves: readonly MoveDate[],
): Array<{ kind: 'event' | 'new'; key: string; label: string }> {
  return [
    ...moves.flatMap((m) =>
      m.before.map((e) => ({
        kind: 'event' as const,
        key: e.id,
        label: `${m.date} ${e.direction} event ${e.id}`,
      })),
    ),
    ...moves.flatMap((m) =>
      m.after.map((e) => ({
        kind: 'new' as const,
        key: `${m.date} ${e.direction}`,
        label: `${m.date} ${e.direction} (rebuilt)`,
      })),
    ),
  ];
}

// ── The files ───────────────────────────────────────────────────────────────

const Text = z.string();
const RebuiltSchema = z.strictObject({
  date: Text,
  direction: z.enum(['upper', 'lower']),
  breach_time: Text,
  spot_at_breach: Text,
  cone_bound_at_breach: Text,
  pts_past_bound: Text,
});
const MoveSchema = z.strictObject({
  date: Text,
  before: z.array(EventSchema),
  after: z.array(RebuiltSchema),
});
const PlanSchema = z.strictObject({
  note: Text,
  createdAt: Text,
  database: Text,
  scope: ScopeSchema,
  summary: Text,
  dates: z.array(MoveSchema),
});
const BackupSchema = z.strictObject({
  note: Text,
  createdAt: Text,
  database: Text,
  scope: Text,
  dates: z.array(MoveSchema),
});
type PlanFile = z.infer<typeof PlanSchema>;

const BACKUP_NOTE =
  'Backup of the cone_breach_events a rebuild replaced. `--undo-file <this file> --apply` deletes the rebuilt events (each only where it still holds its values) and puts these back with their original ids and timestamps.';
const PLAN_NOTE =
  'What a dry run would write. `--apply --plan <this file>` plans afresh and writes only if the file was written for this database and every date, the events it holds now and the rebuilt ones, is the same as here. A plan that covers more than one date also needs `--all`: apply one date first.';

// ── Run ─────────────────────────────────────────────────────────────────────

export interface RunOptions {
  /** `YYYY-MM-DD`: only this date. */
  date: string | null;
  since: string | null;
  until: string | null;
  /** Write. Needs `planFile`, whose scope replaces `date`, `since` and `until`. */
  apply: boolean;
  planFile: string | null;
  /** An apply of a plan that covers more than one date needs this. */
  all: boolean;
  backupDir: string;
}

export interface ApplyResult {
  backupFile: string | null;
  /** Stored events to delete plus rebuilt events to insert. */
  planned: number;
  written: number;
  /** Planned items no statement wrote: they changed since the read. */
  changedSinceRead: string[];
  /** Dates left alone (stale, unrepaired or failed): listed, and not written. */
  skipped: number;
}

export interface RunResult {
  apply: boolean;
  plan: RebuildPlan;
  scope: Scope;
  backupFile: string | null;
  planFile: string | null;
  applied: ApplyResult | null;
  /** The database it read, derived from DATABASE_URL only after the reads succeeded. */
  database: string;
}

function planSummary(plan: RebuildPlan): string {
  const by = (s: DateStatus) => plan.dates.filter((d) => d.status === s).length;
  const t = tally(plan);
  return `Planned ${by('change')} dates to rewrite, ${by('same')} already right, ${by('stale')} stale and ${by('unrepaired')} unrepaired skipped, ${by('error')} errors, ${plan.excluded.length} today or later left alone. Rebuilt: ${t.rebuilt.total} events on ${t.rebuiltDays} days (${t.rebuilt.upper} up, ${t.rebuilt.lower} down), stored now: ${t.stored.total} on ${t.storedDays} days.`;
}

const timesCT = (iso: string): string =>
  new Date(iso).toLocaleTimeString('en-US', {
    timeZone: 'America/Chicago',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

const storedLine = (e: EventRowText): string =>
  `${e.direction} ${timesCT(pgInstant(e.breach_time).toISOString())} CT spot ${e.spot_at_breach}`;
const rebuiltLine = (e: RebuiltEvent): string =>
  `${e.direction} ${timesCT(e.breach_time)} CT spot ${e.spot_at_breach}`;

/**
 * The problems that make a fresh plan differ from the file the owner reviewed:
 * a date planned now that the file did not list, a date whose rebuilt events
 * differ, a date whose stored events changed since, and a listed date no longer
 * planned (unless it already holds the file's rebuilt events: a second apply
 * writes nothing). Empty when the fresh plan writes exactly what the file says,
 * or what is left of it.
 */
export function comparePlan(
  file: Pick<PlanFile, 'dates'>,
  plan: RebuildPlan,
): string[] {
  const problems: string[] = [];
  const listed = new Map(file.dates.map((d) => [d.date, d]));
  const fresh = new Map(plan.dates.map((d) => [d.date, d]));
  for (const d of changesOf(plan)) {
    const was = listed.get(d.date);
    if (was == null) {
      problems.push(`${d.date} is planned now and is not in the file`);
      continue;
    }
    if (!sameRebuilt(was.after, d.after)) {
      problems.push(
        `${d.date}: the rebuilt events differ from the file's (${was.after.map(rebuiltLine).join('; ') || 'none'} then, ${d.after.map(rebuiltLine).join('; ') || 'none'} now)`,
      );
    }
    if (!sameStored(was.before, d.before)) {
      problems.push(
        `${d.date}: the stored events changed since the dry run (${was.before.map(storedLine).join('; ') || 'none'} then, ${d.before.map(storedLine).join('; ') || 'none'} now)`,
      );
    }
  }
  for (const was of file.dates) {
    const now = fresh.get(was.date);
    if (now != null && now.status === 'change') continue;
    if (
      now != null &&
      now.status === 'same' &&
      sameEvents(now.before, was.after)
    ) {
      continue;
    }
    let why = 'it is no longer read';
    if (now?.status === 'same')
      why = 'it holds other events than the file writes';
    else if (now != null) why = `it is ${now.status} now: ${now.note}`;
    problems.push(
      `${was.date} is in the file and is no longer planned (${why})`,
    );
  }
  return problems;
}

/**
 * Read, plan and, with `apply`, write. A dry run reads the database, writes a
 * plan file and nothing to the database. `--plan F` plans afresh with F's scope
 * and refuses unless the plan is F's; without `apply` it only says so.
 */
export async function runRebuild(opts: RunOptions): Promise<RunResult> {
  if (opts.apply && opts.planFile == null) {
    throw new Error(
      'Refusing to apply without --plan <dry-run file>: the dry run names what will be written.',
    );
  }
  const reviewed =
    opts.planFile == null
      ? null
      : readFileAs(opts.planFile, PlanSchema, 'dry-run plan');
  if (opts.apply) {
    const refusal = liveWindowRefusal();
    if (refusal != null) throw new Error(refusal);
  }
  if (reviewed == null) requireUsableDatabase();
  else requireSameDatabase(opts.planFile ?? '', reviewed.database);
  if (
    opts.apply &&
    reviewed != null &&
    !opts.all &&
    coversManyDates(reviewed.scope)
  ) {
    throw new Error(
      `${resolve(opts.planFile ?? '')} covers more than one date (${scopeLabel(reviewed.scope)}). Apply one date first: dry-run with --date <date> and apply that plan. To apply every date in this plan, add --all. Nothing was written.`,
    );
  }
  const scope: Scope = reviewed?.scope ?? {
    date: opts.date,
    since: opts.since,
    until: opts.until,
  };

  const sql = getDb();
  const plan = await planFromDatabase(
    sql,
    { since: scope.date ?? scope.since, until: scope.date ?? scope.until },
    getETToday(),
  );
  // Queries on this URL have succeeded (the reads): from here its name may be
  // printed and written, and not before.
  const database = databaseOf(process.env.DATABASE_URL);

  if (reviewed != null) {
    const problems = comparePlan(reviewed, plan);
    if (problems.length > 0) {
      const shown = problems.slice(0, 10).join('\n  ');
      const more =
        problems.length > 10 ? `\n  ... and ${problems.length - 10} more` : '';
      throw new Error(
        `A fresh plan is not the plan in ${resolve(opts.planFile ?? '')}. Nothing was written.\n  ${shown}${more}`,
      );
    }
    if (!opts.apply) {
      return {
        apply: false,
        plan,
        scope,
        backupFile: null,
        planFile: resolve(opts.planFile ?? ''),
        applied: null,
        database,
      };
    }
    const applied = await applyPlan(sql, plan, {
      backupDir: opts.backupDir,
      scope: scopeLabel(scope),
      database,
    });
    return {
      apply: true,
      plan,
      scope,
      backupFile: applied.backupFile,
      planFile: resolve(opts.planFile ?? ''),
      applied,
      database,
    };
  }

  const planFile = writeNewFile(
    opts.backupDir,
    'dry-run',
    scopeLabel(scope),
    {
      note: PLAN_NOTE,
      createdAt: new Date().toISOString(),
      database,
      scope,
      summary: planSummary(plan),
      dates: movesOf(plan),
    } satisfies PlanFile,
    new Date(),
  );
  return {
    apply: false,
    plan,
    scope,
    backupFile: null,
    planFile,
    applied: null,
    database,
  };
}

/**
 * The backup first, then every write in one transaction. Nothing to write
 * writes no backup. The writes are one transaction, which commits all of them
 * or none. A failure throws with the backup and the undo command, and says the
 * outcome is not known (the connection can drop after the commit), how a dry
 * run tells, and that running the apply again is safe.
 */
async function applyPlan(
  sql: Sql,
  plan: RebuildPlan,
  ctx: { backupDir: string; scope: string; database: string },
): Promise<ApplyResult> {
  const moves = movesOf(plan);
  const expected = expectedLabels(moves);
  const skipped = plan.dates.filter(
    (d) =>
      d.status === 'stale' || d.status === 'unrepaired' || d.status === 'error',
  ).length;
  if (expected.length === 0) {
    return {
      backupFile: null,
      planned: 0,
      written: 0,
      changedSinceRead: [],
      skipped,
    };
  }
  const backupFile = writeNewFile(
    ctx.backupDir,
    'backup',
    ctx.scope,
    {
      note: BACKUP_NOTE,
      createdAt: new Date().toISOString(),
      database: ctx.database,
      scope: ctx.scope,
      dates: moves,
    } satisfies z.infer<typeof BackupSchema>,
    new Date(),
  );
  let moved;
  try {
    moved = await commit(sql, applyStatements(moves));
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${why}. The apply's outcome is not known: its ${expected.length} planned writes are one transaction, which commits all of them or none, and this error does not say which (a connection can drop after the commit). Run the same command without --apply (and without --all, which only goes with --apply) to see: it plans nothing to write if the apply committed. Running the apply again is safe, since every write is guarded on the values it expects. Backup: ${backupFile}. To undo what was written: npx tsx scripts/rebuild-cone-breaches.ts --undo-file "${backupFile}" --apply`,
      { cause: err },
    );
  }
  const missing = expected.filter((e) => !wasMoved(moved, e.kind, e.key));
  return {
    backupFile,
    planned: expected.length,
    written: expected.length - missing.length,
    changedSinceRead: missing.map((m) => m.label),
    skipped,
  };
}

export interface UndoResult {
  apply: boolean;
  /** Rebuilt events to delete plus stored events to put back. */
  rows: number;
  restored: number;
  changedSince: string[];
  /** The database the backup was written for, as the file recorded it. */
  database: string;
}

/**
 * Undo a rebuild in one transaction: delete the rebuilt events where they still
 * hold their values, and put the stored ones back unless they are there again.
 * Without `apply` it only counts what the file holds. A backup written for
 * another database is refused, counting or not, and so is a write in the live
 * window.
 */
export async function runUndo(opts: {
  file: string;
  apply: boolean;
}): Promise<UndoResult> {
  const parsed = readFileAs(opts.file, BackupSchema, 'backup');
  if (opts.apply) {
    const refusal = liveWindowRefusal();
    if (refusal != null) throw new Error(refusal);
  }
  requireSameDatabase(opts.file, parsed.database);
  const expected = expectedLabels(parsed.dates);
  const base = {
    apply: opts.apply,
    rows: expected.length,
    database: parsed.database,
  };
  if (!opts.apply) return { ...base, restored: 0, changedSince: [] };
  let moved;
  try {
    moved = await commit(getDb(), undoStatements(parsed.dates));
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${why}. The undo's outcome is not known: its writes are one transaction, which commits all of them or none, and this error does not say which. Run the same command again: each restore is guarded, so one that already happened is not repeated (if the first run committed, this one restores 0).`,
      { cause: err },
    );
  }
  const missing = expected.filter((e) => !wasMoved(moved, e.kind, e.key));
  return {
    ...base,
    restored: expected.length - missing.length,
    changedSince: missing.map((m) => m.label),
  };
}

export function exitCodeOf(result: RunResult): 0 | 1 {
  const a = result.applied;
  // A date that errored or is not repaired yet, or a guarded write that
  // matched nothing, is a run that did not do what it planned. A stale-mark
  // date is the exception: the repair deliberately left it, and so do we.
  if (
    result.plan.dates.some(
      (d) => d.status === 'error' || d.status === 'unrepaired',
    )
  ) {
    return 1;
  }
  return a != null && (a.changedSinceRead.length > 0 || a.written < a.planned)
    ? 1
    : 0;
}

export function exitCodeOfUndo(result: UndoResult): 0 | 1 {
  return result.apply &&
    (result.changedSince.length > 0 || result.restored < result.rows)
    ? 1
    : 0;
}

// ── Arguments ───────────────────────────────────────────────────────────────

export interface CliArgs {
  apply: boolean;
  all: boolean;
  date: string | null;
  since: string | null;
  until: string | null;
  planFile: string | null;
  undoFile: string | null;
  backupDir: string;
  envFile: string | null;
  help: boolean;
}

export const USAGE = `Usage: npx tsx scripts/rebuild-cone-breaches.ts [--date D | --since D --until D]
       npx tsx scripts/rebuild-cone-breaches.ts --plan <dry-run file> [--apply] [--all]
       npx tsx scripts/rebuild-cone-breaches.ts --undo-file <backup> [--apply]

Rebuilds cone_breach_events from the SPX 1-minute bars, one session at a time,
with the rule the live check-cone-breach cron uses: the first regular-session
close past each repaired cone bound, after the cone's calc_time. breach_time is
the breaching bar's close time. Run it right after scripts/repair-cone-levels.ts,
so no event says a cone was breached that its stored row says never was, and run
it again once the SPX candle history is re-mapped.

A date is skipped and listed when its cone is stale (a parity error over ${CONE_PARITY_MAX_ERR_PTS} pts) or
is not the repaired one yet, and listed as an error, with the run going on, when
its stored data cannot be read. Today and later dates are never rebuilt. A date
whose events are already the rebuilt ones is left alone, so a second apply
writes nothing.

The dry run is the default: it reads the database DATABASE_URL points at
(production, in .env.local) and writes nothing to it. It prints the counts, a
per-date table, and the stored and the rebuilt events side by side, and writes a
plan file under ${BACKUP_DIR}/. --apply needs --plan <that file>: it plans
afresh, refuses unless every date, the events it holds now and the rebuilt ones,
is the file's (and the file was written for this database, host and name),
writes a backup file under ${BACKUP_DIR}/ first (never overwriting one), then
every delete and insert in one transaction (500 to a statement). It refuses to
write on a weekday from 13:00 to 22:59 UTC, when the live cron is inserting; a
dry run is never refused. --undo-file restores a backup: it deletes the rebuilt
events and puts the stored ones back with their original ids.

One date first: a plan whose scope covers more than one date (a dry run with no
--date, or a --since and --until range of more than one day) is applied only
with --all as well. Dry-run one date with --date, apply that plan, then the rest.

Files: the plan and the backup are written under --backup-dir, and every report
and error prints their absolute paths. The default is relative to the working
directory and git ignores it, so pass --backup-dir <a durable folder> for a
production run: the backup is what an undo reads.

Undo order: if scripts/repair-cone-levels.ts has also been applied, undo this
rebuild first, then the repair. The events written here were found against the
repaired bounds, so undoing the repair first leaves them judged against a cone
that is no longer there.

Exit code: 1 for a date listed as an error or as not repaired yet (a stale-mark
date is skipped without one), and for an apply or undo that wrote fewer than it
planned.

Options:
  --date <D>         only this date, YYYY-MM-DD
  --since <D>        first date to cover, YYYY-MM-DD
  --until <D>        last date to cover, YYYY-MM-DD
  --plan <f>         a dry-run file: check it, or with --apply write it
  --apply            write the plan named by --plan
  --all              with --apply --plan: confirm a plan that covers more than
                     one date (apply one date first, then this)
  --dry-run          the default, said aloud; contradicts --apply
  --undo-file <f>    restore a backup (with --apply; without it, only counts)
  --backup-dir <d>   where the plan and the backup go (default ${BACKUP_DIR})
  --env-file <path>  .env.local to load (default: the nearest one up the tree)
  --help, -h         print this and exit`;

export function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    apply: false,
    all: false,
    date: null,
    since: null,
    until: null,
    planFile: null,
    undoFile: null,
    backupDir: BACKUP_DIR,
    envFile: null,
    help: false,
  };
  let dryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    switch (flag) {
      case '--help':
      case '-h':
        args.help = true;
        break;
      case '--apply':
        args.apply = true;
        break;
      case '--dry-run':
        dryRun = true;
        break;
      case '--all':
        args.all = true;
        break;
      case '--date':
        args.date = checkDate(flag, next);
        i += 1;
        break;
      case '--since':
        args.since = checkDate(flag, next);
        i += 1;
        break;
      case '--until':
        args.until = checkDate(flag, next);
        i += 1;
        break;
      case '--plan':
      case '--undo-file':
      case '--backup-dir':
      case '--env-file': {
        if (next == null || next.startsWith('--')) {
          throw new Error(`${flag} needs a value`);
        }
        if (flag === '--plan') args.planFile = next;
        else if (flag === '--undo-file') args.undoFile = next;
        else if (flag === '--backup-dir') args.backupDir = next;
        else args.envFile = next;
        i += 1;
        break;
      }
      default:
        throw new Error(`unknown argument ${flag ?? ''}. Try --help.`);
    }
  }
  if (args.help) return args;
  if (dryRun && args.apply) {
    throw new Error('--dry-run and --apply contradict each other');
  }
  if (args.date != null && (args.since != null || args.until != null)) {
    throw new Error('--date cannot be combined with --since or --until');
  }
  if (
    args.planFile != null &&
    (args.date != null ||
      args.since != null ||
      args.until != null ||
      args.undoFile != null)
  ) {
    throw new Error(
      '--plan names its own scope: it contradicts --date, --since, --until and --undo-file',
    );
  }
  if (
    args.undoFile != null &&
    (args.date != null || args.since != null || args.until != null)
  ) {
    throw new Error(
      '--undo-file restores a backup: it contradicts --date, --since and --until',
    );
  }
  if (args.apply && args.undoFile == null && args.planFile == null) {
    throw new Error(
      'Refusing to apply without --plan <dry-run file>: the dry run names what will be written',
    );
  }
  if (args.all && !(args.apply && args.planFile != null)) {
    throw new Error(
      '--all only confirms --apply --plan <dry-run file>: it lets a plan that covers more than one date be applied. Apply one date first',
    );
  }
  return args;
}

// ── The report ──────────────────────────────────────────────────────────────

/**
 * A session with fewer regular bars after the calc than this is listed apart:
 * a full day has about 388 after an 08:32 calc and a half day about 208, so a
 * date below it had a feed gap, and its rebuilt events rest on part of a day.
 */
const THIN_SESSION_BARS = 200;

const regularBars = (n: number): string =>
  `${n} regular bar${n === 1 ? '' : 's'}`;

export function formatReport(
  result: Pick<RunResult, 'plan' | 'scope' | 'planFile'>,
): string {
  const { plan } = result;
  const by = (s: DateStatus) => plan.dates.filter((d) => d.status === s);
  const t = tally(plan);
  const lines: string[] = [
    `Scope: ${scopeLabel(result.scope)}`,
    `cone_levels dates read: ${plan.dates.length + plan.excluded.length} (${plan.excluded.length} today or later, never rebuilt)`,
    `Planned: ${by('change').length} dates to rewrite, ${by('same').length} already right, ${by('stale').length} stale and ${by('unrepaired').length} unrepaired skipped, ${by('error').length} errors`,
    `Over the ${t.dates} dates the rule judged: stored ${t.stored.total} events on ${t.storedDays} days (${t.stored.upper} up, ${t.stored.lower} down); rebuilt ${t.rebuilt.total} on ${t.rebuiltDays} days (${t.rebuilt.upper} up, ${t.rebuilt.lower} down)`,
    '',
    'Per date (times are the bar close, CT):',
  ];
  for (const d of plan.dates) {
    const detail =
      d.status === 'change'
        ? `  stored [${d.before.map(storedLine).join('; ') || 'none'}] -> rebuilt [${d.after.map(rebuiltLine).join('; ') || 'none'}]  (${regularBars(d.bars)} after the calc)`
        : d.status === 'same'
          ? ''
          : `  ${d.note}`;
    lines.push(`  ${d.date}  ${d.status}${detail}`);
  }
  const skipped = [...by('stale'), ...by('unrepaired')];
  if (skipped.length > 0) {
    lines.push(
      '',
      'Skipped, not rebuilt (their events are left as they are):',
      ...skipped.map((d) => `  ${d.date}: ${d.status}, ${d.note}`),
    );
  }
  if (by('error').length > 0) {
    lines.push(
      '',
      'Errors (the date is left alone; the run went on):',
      ...by('error').map((d) => `  ${d.date}: ${d.note}`),
    );
  }
  // Only the dates about to be rewritten: a skipped or failed date writes
  // nothing, and a date already right is not changed by its bars.
  const thin = by('change').filter((d) => d.bars < THIN_SESSION_BARS);
  if (thin.length > 0) {
    lines.push(
      '',
      `Thin sessions (fewer than ${THIN_SESSION_BARS} regular bars after the calc; a full day has about 388, a half day about 208), planned all the same:`,
      ...thin.map((d) => `  ${d.date}: ${regularBars(d.bars)}`),
    );
  }
  if (plan.excluded.length > 0) {
    lines.push(
      ...listLine('Today or later, left alone', plan.excluded).map(
        (l) => `\n${l}`,
      ),
    );
  }
  if (result.planFile != null) lines.push('', `Plan file: ${result.planFile}`);
  return lines.join('\n');
}

export function formatApplyReport(applied: ApplyResult): string {
  if (applied.planned === 0) {
    // "Already right" is only true of the dates it did not skip.
    return applied.skipped > 0
      ? `Nothing to write; ${applied.skipped} dates skipped (listed above).`
      : 'Nothing to write: every date is already right.';
  }
  const lines = [
    `Wrote ${applied.written} of ${applied.planned} planned writes.`,
    `Backup: ${applied.backupFile ?? 'none'}`,
  ];
  if (applied.skipped > 0) {
    lines.push(
      `${applied.skipped} dates skipped and left as they are (listed above).`,
    );
  }
  if (applied.changedSinceRead.length > 0) {
    lines.push(
      ...listLine(
        'Changed since the read, not written',
        applied.changedSinceRead,
      ),
    );
  }
  return lines.join('\n');
}

export function formatUndoReport(result: UndoResult): string {
  if (!result.apply) {
    return `The backup holds ${result.rows} writes. Add --apply to undo them: the rebuilt events are deleted where they still hold their values, the stored ones put back.`;
  }
  const lines = [`Restored ${result.restored} of ${result.rows} writes.`];
  if (result.changedSince.length > 0) {
    lines.push(
      ...listLine(
        'Changed since the rebuild, not restored',
        result.changedSince,
      ),
    );
  }
  return lines.join('\n');
}
