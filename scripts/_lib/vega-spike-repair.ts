/**
 * The rebuild of `vega_spike_events` under the rule monitor-vega-spike runs
 * now (spec: docs/superpowers/specs/2026-12-30-vega-spike-finished-minutes.md,
 * Phase 2). Logic for scripts/repair-vega-spikes.ts; it lives here so vitest
 * covers it (scripts/_lib/**).
 *
 * Why. The live cron judged a minute a few seconds old and counted pre-market
 * minutes, so since 2026-04-29 the table holds about a sixth of what the rule
 * finds. For each session the rule (findSpikes) reads the regular-session
 * all-expiries bars, open to before the close, and the table is made to hold
 * exactly what it finds: rows it doesn't find are deleted, missing ones are
 * inserted, others are corrected in place (`id` and `inserted_at` stay) and
 * `confluence` is set both ways.
 *
 * A session where either ticker lacks more than 5 of its minutes is left alone
 * and named: no row of it is added, dropped or corrected, and the same goes for
 * a stored row dated on a day with no session. A row there that lacks a forward
 * return has its returns worked out again, as on every other date of the range.
 * Nothing outside the range is read for change, deleted or updated.
 *
 * The four modes (each refuses 08:15-15:30 CT on a weekday, when the crons
 * run, and 18:00-05:00 CT, when Neon sleeps and a query would wake it):
 *
 * 1. Dry run. Writes a plan file and nothing to the database: for each date
 *    that changes, the rows to delete and to correct as they are now, the ones
 *    kept, the rows to insert, the corrected figures and `confluence` for each
 *    row left at the end; the dates left alone; the totals; the database.
 * 2. Apply. Writes a backup of every row of the range, then one transaction
 *    for each date: a DO block raises unless the date's rows are the ones the
 *    dry run read (the Neon driver's transaction is not interactive, so the
 *    check runs inside the database), then the delete, the corrections, the
 *    inserts and the flags. A date that already holds the result is passed
 *    over, so a second run finishes a half-done one. Then a second step works
 *    out the forward returns with the cron's own enrichRow, for every row of
 *    the range that lacks at least one. enrichRow writes all four from the
 *    stored candles, so a return such a row already holds can change; each one
 *    that does is listed.
 * 3. Check. Recomputes from the bars and compares with the table.
 * 4. Undo. Puts the backed-up rows of the range back, in one transaction.
 *
 * The tool prints or writes no name derived from DATABASE_URL until a query on
 * it has succeeded (see databaseOf in db-host.ts).
 */

import { resolve } from 'node:path';
import { z } from 'zod';

import { VEGA_SPIKE_CONFLUENCE_WINDOW_SEC } from '../../api/_lib/constants.js';
import { getDb, withDbRetry } from '../../api/_lib/db.js';
import { findSpikes, type VegaFlowBar } from '../../api/_lib/vega-spike.js';
import {
  enrichRow,
  sessionCloseIso,
} from '../../api/_lib/vega-spike-returns.js';
import {
  CASH_OPEN_MIN_ET,
  getMarketCloseHourET,
  isTradingDay,
} from '../../src/data/marketHours.js';
import { etWallClockToUtcIso, getCTTime } from '../../src/utils/timezone.js';
import { isMarketHoursCt } from './backfill-cli.mjs';
import {
  databaseOf,
  requireSameDatabase,
  requireUsableDatabase,
} from './db-host.js';
import { tradingDays } from './etf-tide-repair.js';
import { neonAsleep } from './flow-sign-repair.js';
import { DateText, readFileAs, writeNewFileAt } from './repair-files.js';

type Sql = ReturnType<typeof getDb>;

// ── The constants ───────────────────────────────────────────────────────────

/**
 * The first session with all-expiries bars. The rows before it were written by
 * the old replay from finished regular-session minutes (spec decision 9).
 */
export const FIRST_SESSION = '2026-04-29';
/**
 * The last session before Phase 1 went live (before the open of 2026-12-31).
 * From then on the live rows stay as they are, so a later revision by UW can't
 * delete an alert the owner saw or add one they didn't (spec decision 7).
 */
export const LAST_SESSION = '2026-12-30';

const TICKERS = ['SPY', 'QQQ'] as const;
type Ticker = (typeof TICKERS)[number];
/** A ticker missing more minutes of a session than this leaves it alone. */
const MAX_MISSING_MINUTES = 5;
/** Two figures this close, relatively, are equal: they differ in how they print. */
const REL_TOLERANCE = 1e-9;
/** Sessions of bars per read (R5): about 23,000 rows. */
const READ_SESSIONS = 30;
const RETURN_MINUTES = [5, 15, 30] as const;
/** A time as the files hold it: UTC, to the microsecond. */
const ISO_US = 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"';
const TICKER_LIST = TICKERS.map((t) => `'${t}'`).join(', ');

/**
 * Every column of a row: the SQL that reads it as text, and the cast that puts
 * that text back.
 */
const utc = (column: string): string =>
  `to_char(${column} AT TIME ZONE 'UTC', '${ISO_US}')`;
const COLUMN_SQL = {
  id: { read: 'id::text', cast: '::bigint' },
  ticker: { read: 'ticker', cast: '' },
  date: { read: "to_char(date, 'YYYY-MM-DD')", cast: '::date' },
  timestamp: { read: utc('timestamp'), cast: '::timestamptz' },
  dir_vega_flow: { read: 'dir_vega_flow::text', cast: '::numeric' },
  z_score: { read: 'z_score::text', cast: '::numeric' },
  vs_prior_max: { read: 'vs_prior_max::text', cast: '::numeric' },
  prior_max: { read: 'prior_max::text', cast: '::numeric' },
  baseline_mad: { read: 'baseline_mad::text', cast: '::numeric' },
  bars_elapsed: { read: 'bars_elapsed::text', cast: '::int' },
  confluence: { read: 'confluence::text', cast: '::boolean' },
  fwd_return_5m: { read: 'fwd_return_5m::text', cast: '::numeric' },
  fwd_return_15m: { read: 'fwd_return_15m::text', cast: '::numeric' },
  fwd_return_30m: { read: 'fwd_return_30m::text', cast: '::numeric' },
  fwd_return_eod: { read: 'fwd_return_eod::text', cast: '::numeric' },
  inserted_at: { read: utc('inserted_at'), cast: '::timestamptz' },
} as const;
type Column = keyof typeof COLUMN_SQL;
const COLUMNS = Object.keys(COLUMN_SQL) as Column[];
const ROW_SELECT = COLUMNS.map((c) => `${COLUMN_SQL[c].read} AS ${c}`).join(
  ', ',
);

// ── The files ───────────────────────────────────────────────────────────────

/**
 * Every value of a plan or backup is checked against these shapes, so the one
 * statement that takes no parameters (the guard) can hold them as literals.
 */
const Instant = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
/** A NUMERIC as text, or a number as JavaScript prints it. */
const Figure = z.union([
  z.string().regex(/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/),
  z.enum(['Infinity', '-Infinity', 'NaN']),
]);
const Whole = z.string().regex(/^\d+$/);
const Return = Figure.nullable();
const TickerSchema = z.enum(TICKERS);
const RangeDate = DateText.refine(
  (d) => d >= FIRST_SESSION && d <= LAST_SESSION,
  'a date outside the range',
);

const RowSchema = z.strictObject({
  id: Whole,
  ticker: z.string().regex(/^[A-Z.]+$/),
  date: RangeDate,
  timestamp: Instant,
  dir_vega_flow: Figure,
  z_score: Figure,
  vs_prior_max: Figure,
  prior_max: Figure,
  baseline_mad: Figure,
  bars_elapsed: Whole,
  confluence: z.enum(['true', 'false']),
  fwd_return_5m: Return,
  fwd_return_15m: Return,
  fwd_return_30m: Return,
  fwd_return_eod: Return,
  inserted_at: Instant,
});
export type StoredRow = z.infer<typeof RowSchema>;

/** What the rule finds in one bar: a row without its id, date and flag. */
const HitSchema = z.strictObject({
  ticker: TickerSchema,
  timestamp: Instant,
  dir_vega_flow: Figure,
  z_score: Figure,
  vs_prior_max: Figure,
  prior_max: Figure,
  baseline_mad: Figure,
  bars_elapsed: Whole,
});
type Hit = z.infer<typeof HitSchema>;

const FlagSchema = z.strictObject({
  ticker: TickerSchema,
  timestamp: Instant,
  confluence: z.boolean(),
});

const DaySchema = z
  .strictObject({
    date: RangeDate,
    /** Stored rows the rule finds with the same figures. */
    keep: z.array(RowSchema),
    /** Stored rows the rule doesn't find. */
    delete: z.array(RowSchema),
    /** Stored rows of a minute the rule finds with other figures. */
    correct: z.array(z.strictObject({ row: RowSchema, figures: HitSchema })),
    /** Minutes the rule finds that aren't stored. */
    insert: z.array(HitSchema),
    /** `confluence` of every row left at the end, which is what the rule finds. */
    confluence: z.array(FlagSchema),
  })
  .refine(
    (day) =>
      [...day.keep, ...day.delete, ...day.correct.map((c) => c.row)].every(
        (row) => row.date === day.date,
      ),
    'a row of another date',
  );
type PlanDay = z.infer<typeof DaySchema>;

const LeftAloneSchema = z.strictObject({
  date: DateText,
  /** The stored rows there. --apply writes only returns, on those lacking one. */
  rows: z.number().int().nonnegative(),
  /** The tickers short of minutes; none on a day with no session. */
  short: z.array(
    z.strictObject({
      ticker: TickerSchema,
      bars: z.number().int().nonnegative(),
      minutes: z.number().int().positive(),
    }),
  ),
});
export type LeftAlone = z.infer<typeof LeftAloneSchema>;

const Count = z.number().int().nonnegative();
const PlanSchema = z.strictObject({
  note: z.string(),
  createdAt: z.string(),
  database: z.string(),
  first: z.literal(FIRST_SESSION),
  last: z.literal(LAST_SESSION),
  totals: z.strictObject({
    kept: Count,
    corrected: Count,
    dropped: Count,
    added: Count,
    /** SPY and QQQ rows within the confluence window of each other. */
    pairs: Count,
  }),
  leftAlone: z.array(LeftAloneSchema),
  days: z.array(DaySchema),
});
type PlanFile = z.infer<typeof PlanSchema>;

const BackupSchema = z
  .strictObject({
    note: z.string(),
    database: z.string(),
    first: z.literal(FIRST_SESSION),
    last: z.literal(LAST_SESSION),
    total: Count,
    rows: z.array(RowSchema),
  })
  .refine((b) => b.rows.length === b.total, {
    message: 'it holds a different number of rows than its header says',
  });
type BackupFile = z.infer<typeof BackupSchema>;

const PLAN_NOTE =
  'What the dry run would change in vega_spike_events. `--apply --plan <this file> --backup-out <new file>` backs the range up, then writes each date in one transaction that rolls back unless the date still holds the rows read here.';
const BACKUP_NOTE =
  'Backup of every vega_spike_events row of the range, every column as text. `--undo-file <this file> --apply` puts these rows back, id, inserted_at and returns included, in place of what the range holds then.';

// ── The clock ───────────────────────────────────────────────────────────────

/**
 * Refuse a run during the crons' hours (isMarketHoursCt; weekdays only,
 * holidays are not known) and from 18:00 to 05:00 CT (neonAsleep).
 */
export function refuseWindow(now: Date): void {
  if (isMarketHoursCt(now)) {
    throw new Error(
      'Refusing to run 08:15–15:30 CT on a weekday: the vega spike crons write this table then. Run it after the close. Nothing was read or written.',
    );
  }
  if (neonAsleep(now)) {
    throw new Error(
      'Refusing to run between 18:00 and 05:00 CT: Neon sleeps overnight and a query would wake it. Run it in daytime. Nothing was read or written.',
    );
  }
}

// ── The sessions and the rule ───────────────────────────────────────────────

interface Session {
  date: string;
  openIso: string;
  closeIso: string;
  /** 390 on a full day, 210 on a half day. */
  minutes: number;
}

/** The session of a date, or null when the market is closed that day. */
function sessionOf(date: string): Session | null {
  // getMarketCloseHourET knows holidays but not weekends.
  const closeHour = isTradingDay(date) ? getMarketCloseHourET(date) : null;
  if (closeHour === null) return null;
  const openIso = etWallClockToUtcIso(date, CASH_OPEN_MIN_ET);
  const closeIso = etWallClockToUtcIso(date, closeHour * 60);
  if (openIso === null || closeIso === null) {
    throw new Error(`malformed ET date "${date}"`);
  }
  const minutes = closeHour * 60 - CASH_OPEN_MIN_ET;
  return { date, openIso, closeIso, minutes };
}

/** What the rule finds in a whole day's bars of one ticker: every bar judged. */
function hitsOf(ticker: Ticker, bars: VegaFlowBar[]): Hit[] {
  return findSpikes(ticker, bars, bars.length).map((spike) => ({
    ticker,
    timestamp: String(spike.timestamp),
    dir_vega_flow: String(spike.dirVegaFlow),
    z_score: String(spike.score),
    vs_prior_max: String(spike.vsPriorMax),
    prior_max: String(spike.priorMax),
    baseline_mad: String(spike.baselineMad),
    bars_elapsed: String(spike.barsElapsed),
  }));
}

const keyOf = (r: { ticker: string; timestamp: string }): string =>
  `${r.ticker} ${r.timestamp}`;

const FIGURES = [
  'dir_vega_flow',
  'z_score',
  'vs_prior_max',
  'prior_max',
  'baseline_mad',
] as const;

type Compared = Pick<Hit, (typeof FIGURES)[number] | 'bars_elapsed'>;

/**
 * Two figures are the same within the relative tolerance. One that is not
 * finite matches only itself: against an infinite figure the tolerance is
 * infinite too, and would take any number.
 */
function sameFigure(a: number, b: number): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Object.is(a, b);
  return Math.abs(a - b) <= REL_TOLERANCE * Math.max(Math.abs(a), Math.abs(b));
}

/** The columns whose stored value is not the rule's. */
function differing(row: Compared, hit: Compared): Array<keyof Compared> {
  const out: Array<keyof Compared> = FIGURES.filter(
    (column) => !sameFigure(Number(row[column]), Number(hit[column])),
  );
  if (Number(row.bars_elapsed) !== Number(hit.bars_elapsed)) {
    out.push('bars_elapsed');
  }
  return out;
}

/** True when a SPY and a QQQ time are within the confluence window, inclusive. */
const near = (a: Hit, b: Hit): boolean =>
  a.ticker !== b.ticker &&
  Math.abs(Date.parse(a.timestamp) - Date.parse(b.timestamp)) <=
    VEGA_SPIKE_CONFLUENCE_WINDOW_SEC * 1000;

/** What one date needs, given its stored rows and what the rule finds. */
function dayOf(date: string, stored: StoredRow[], hits: Hit[]): PlanDay {
  const byKey = new Map(hits.map((h) => [keyOf(h), h]));
  const day: PlanDay = {
    date,
    keep: [],
    delete: [],
    correct: [],
    insert: [],
    confluence: hits.map((h) => ({
      ticker: h.ticker,
      timestamp: h.timestamp,
      confluence: hits.some((other) => near(h, other)),
    })),
  };
  for (const row of stored) {
    const hit = byKey.get(keyOf(row));
    if (hit === undefined) day.delete.push(row);
    else if (differing(row, hit).length > 0) {
      day.correct.push({ row, figures: hit });
    } else day.keep.push(row);
  }
  const storedKeys = new Set(stored.map(keyOf));
  day.insert = hits.filter((h) => !storedKeys.has(keyOf(h)));
  return day;
}

/** The stored rows (kept or corrected) whose flag is not the rule's. */
function wrongFlags(day: PlanDay): Array<{ row: StoredRow; rule: boolean }> {
  const rule = new Map(day.confluence.map((f) => [keyOf(f), f.confluence]));
  return [...day.keep, ...day.correct.map((c) => c.row)].flatMap((row) => {
    const flag = rule.get(keyOf(row)) ?? false;
    return row.confluence === String(flag) ? [] : [{ row, rule: flag }];
  });
}

const changes = (day: PlanDay): boolean =>
  day.delete.length + day.correct.length + day.insert.length > 0 ||
  wrongFlags(day).length > 0;

// ── Reading the database ────────────────────────────────────────────────────

/**
 * Every row of the range, every column. The table holds a few rows a session,
 * so the range is small.
 */
async function readRange(sql: Sql): Promise<StoredRow[]> {
  return (await withDbRetry(() =>
    sql.query(
      `SELECT ${ROW_SELECT} FROM vega_spike_events
        WHERE date >= $1::date AND date <= $2::date
        ORDER BY vega_spike_events.timestamp, vega_spike_events.ticker`,
      [FIRST_SESSION, LAST_SESSION],
    ),
  )) as StoredRow[];
}

/** A row's four forward returns, with the owner's words for each. */
const RETURN_COLUMNS = [
  ['fwd_return_5m', '5 minute'],
  ['fwd_return_15m', '15 minute'],
  ['fwd_return_30m', '30 minute'],
  ['fwd_return_eod', 'end of day'],
] as const;

const lacksReturn = (row: StoredRow): boolean =>
  RETURN_COLUMNS.some(([column]) => row[column] === null);

/** True when a return that was empty is not any more. */
const gainedReturn = (before: StoredRow, after: StoredRow): boolean =>
  RETURN_COLUMNS.some(
    ([column]) => before[column] === null && after[column] !== null,
  );

/** A stored return, which is a fraction, as a percentage: `+0.0833%`. */
function percent(value: string): string {
  const pct = Number(value) * 100;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(4)}%`;
}

/** Each return a row held that came out different: `name old -> new`. */
function changedReturns(before: StoredRow, after: StoredRow): string[] {
  return RETURN_COLUMNS.flatMap(([column, name]) => {
    const held = before[column];
    const now = after[column];
    if (held === null) return [];
    if (now !== null && sameFigure(Number(held), Number(now))) return [];
    const was = percent(held);
    const came = now === null ? 'empty' : percent(now);
    const alike = was === came ? ' (differ past the digits shown)' : '';
    return [`${name} ${was} -> ${came}${alike}`];
  });
}

/** The stored rows the rule judges, by date. */
function byDate(rows: readonly StoredRow[]): Map<string, StoredRow[]> {
  const out = new Map<string, StoredRow[]>();
  for (const row of rows) {
    if (!(TICKERS as readonly string[]).includes(row.ticker)) continue;
    const day = out.get(row.date) ?? [];
    day.push(row);
    out.set(row.date, day);
  }
  return out;
}

/** Each session's regular-session all-expiries bars, by `date ticker`. */
async function readBars(
  sql: Sql,
  sessions: readonly Session[],
): Promise<Map<string, VegaFlowBar[]>> {
  const out = new Map<string, VegaFlowBar[]>();
  for (let i = 0; i < sessions.length; i += READ_SESSIONS) {
    const chunk = sessions.slice(i, i + READ_SESSIONS);
    const rows = (await withDbRetry(() =>
      sql.query(
        `SELECT to_char(f.date, 'YYYY-MM-DD') AS date, f.ticker,
                ${utc('f.timestamp')} AS timestamp,
                f.dir_vega_flow::text AS dir_vega_flow
           FROM vega_flow_etf f
           JOIN unnest($1::date[], $2::timestamptz[], $3::timestamptz[])
                  AS s(date, open_at, close_at)
             ON f.date = s.date AND f.timestamp >= s.open_at
            AND f.timestamp < s.close_at
          WHERE f.expiry IS NULL AND f.ticker = ANY($4::text[])
          ORDER BY f.timestamp`,
        [
          chunk.map((s) => s.date),
          chunk.map((s) => s.openIso),
          chunk.map((s) => s.closeIso),
          [...TICKERS],
        ],
      ),
    )) as Array<VegaFlowBar & { date: string; ticker: string }>;
    for (const row of rows) {
      const key = `${row.date} ${row.ticker}`;
      const bars = out.get(key) ?? [];
      bars.push(row);
      out.set(key, bars);
    }
  }
  return out;
}

// ── The rebuild ─────────────────────────────────────────────────────────────

interface Rebuild {
  /** The sessions judged: the range less the dates left alone. */
  sessions: number;
  totals: PlanFile['totals'];
  leftAlone: LeftAlone[];
  /** The dates that need a write. */
  days: PlanDay[];
}

/** Judge every session of the range from the bars and compare with `stored`. */
async function rebuild(
  sql: Sql,
  stored: readonly StoredRow[],
): Promise<Rebuild> {
  const rows = byDate(stored);
  const dates = [
    ...new Set([...tradingDays(FIRST_SESSION, LAST_SESSION), ...rows.keys()]),
  ].sort();
  const sessions = dates.flatMap((date) => sessionOf(date) ?? []);
  const bars = await readBars(sql, sessions);
  const sessionByDate = new Map(sessions.map((s) => [s.date, s]));

  const out: Rebuild = {
    sessions: 0,
    totals: { kept: 0, corrected: 0, dropped: 0, added: 0, pairs: 0 },
    leftAlone: [],
    days: [],
  };
  for (const date of dates) {
    const mine = rows.get(date) ?? [];
    const session = sessionByDate.get(date);
    if (session === undefined) {
      out.leftAlone.push({ date, rows: mine.length, short: [] });
      continue;
    }
    const short = TICKERS.flatMap((ticker) => {
      const found = bars.get(`${date} ${ticker}`)?.length ?? 0;
      return session.minutes - found > MAX_MISSING_MINUTES
        ? [{ ticker, bars: found, minutes: session.minutes }]
        : [];
    });
    if (short.length > 0) {
      out.leftAlone.push({ date, rows: mine.length, short });
      continue;
    }
    const hits = TICKERS.flatMap((ticker) =>
      hitsOf(ticker, bars.get(`${date} ${ticker}`) ?? []),
    );
    const day = dayOf(date, mine, hits);
    out.sessions += 1;
    out.totals.kept += day.keep.length;
    out.totals.corrected += day.correct.length;
    out.totals.dropped += day.delete.length;
    out.totals.added += day.insert.length;
    out.totals.pairs += hits.reduce(
      (n, a) =>
        a.ticker === 'SPY' ? n + hits.filter((b) => near(a, b)).length : n,
      0,
    );
    if (changes(day)) out.days.push(day);
  }
  return out;
}

// ── Dry run ─────────────────────────────────────────────────────────────────

export interface DryRunResult {
  database: string;
  planFile: string;
  plan: PlanFile;
  /** Stored rows of the range that stay and lack a forward return now. */
  lackingReturns: number;
}

/** Read the database and write the plan file; nothing is written to it. */
export async function runDryRun(opts: {
  planOut: string;
}): Promise<DryRunResult> {
  const now = new Date();
  refuseWindow(now);
  requireUsableDatabase();
  const sql = getDb();
  const stored = await readRange(sql);
  // A query on this URL has succeeded: from here its name may be printed.
  const database = databaseOf(process.env.DATABASE_URL);
  const { totals, leftAlone, days } = await rebuild(sql, stored);
  const plan: PlanFile = {
    note: PLAN_NOTE,
    createdAt: now.toISOString(),
    database,
    first: FIRST_SESSION,
    last: LAST_SESSION,
    totals,
    leftAlone,
    days,
  };
  const planFile = writeNewFileAt(opts.planOut, plan);
  const dropped = new Set(days.flatMap((day) => day.delete.map((r) => r.id)));
  const lackingReturns = stored.filter(
    (row) => lacksReturn(row) && !dropped.has(row.id),
  ).length;
  return { database, planFile, plan, lackingReturns };
}

// ── Apply ───────────────────────────────────────────────────────────────────

/** A row as the guard compares it: every column as text, `~` for NULL. */
const ROW_TEXT = `concat_ws(',', ${COLUMNS.map(
  (c) => `coalesce(${COLUMN_SQL[c].read}, '~')`,
).join(', ')})`;

/**
 * The guard of one date's transaction: it raises, and so rolls the date back,
 * unless the date holds exactly the rows the dry run read. A DO block takes no
 * parameters, so those rows are a literal; every value in it has passed the
 * plan's schema.
 */
function guardBlock(day: PlanDay): string {
  const expected = [
    ...day.keep,
    ...day.delete,
    ...day.correct.map((c) => c.row),
  ]
    .sort((a, b) => Number(a.id) - Number(b.id))
    .map((row) => COLUMNS.map((c) => row[c] ?? '~').join(','))
    .join(';');
  return `DO $vega$
BEGIN
  IF (SELECT coalesce(string_agg(${ROW_TEXT}, ';' ORDER BY id), '')
        FROM vega_spike_events
       WHERE date = DATE '${day.date}' AND ticker IN (${TICKER_LIST}))
     <> '${expected}' THEN
    RAISE EXCEPTION 'vega spikes of ${day.date}: the stored rows are not the ones the dry run read, rolled back';
  END IF;
END
$vega$`;
}

/** The rows of the date the rule doesn't find. */
const DELETE_SQL = `DELETE FROM vega_spike_events AS e
 WHERE e.date = $1::date AND e.ticker = ANY($2::text[])
   AND NOT EXISTS (
     SELECT 1 FROM unnest($3::text[], $4::timestamptz[]) AS t(ticker, ts)
      WHERE t.ticker = e.ticker AND t.ts = e.timestamp)`;

/** The parameters of a list of hits, in the order of `v(...)` below. */
const hitParams = (hits: readonly Hit[]): string[][] => [
  hits.map((h) => h.ticker),
  hits.map((h) => h.timestamp),
  hits.map((h) => h.dir_vega_flow),
  hits.map((h) => h.z_score),
  hits.map((h) => h.vs_prior_max),
  hits.map((h) => h.prior_max),
  hits.map((h) => h.baseline_mad),
  hits.map((h) => h.bars_elapsed),
];
const HIT_VALUES = `unnest($2::text[], $3::timestamptz[], $4::text[], $5::text[],
              $6::text[], $7::text[], $8::text[], $9::text[])
         AS v(ticker, ts, flow, z, vs, pm, mad, bars)`;

const CORRECT_SQL = `UPDATE vega_spike_events AS e
   SET dir_vega_flow = v.flow::numeric, z_score = v.z::numeric,
       vs_prior_max = v.vs::numeric, prior_max = v.pm::numeric,
       baseline_mad = v.mad::numeric, bars_elapsed = v.bars::int
  FROM ${HIT_VALUES}
 WHERE e.date = $1::date AND e.ticker = v.ticker AND e.timestamp = v.ts`;

// No ON CONFLICT: the guard has refused any other state, so a conflict here is
// a fault and must roll the date back.
const INSERT_SQL = `INSERT INTO vega_spike_events (ticker, date, timestamp, dir_vega_flow, z_score,
  vs_prior_max, prior_max, baseline_mad, bars_elapsed, confluence)
SELECT v.ticker, $1::date, v.ts, v.flow::numeric, v.z::numeric, v.vs::numeric,
       v.pm::numeric, v.mad::numeric, v.bars::int, false
  FROM ${HIT_VALUES}`;

const FLAG_SQL = `UPDATE vega_spike_events AS e
   SET confluence = v.flag
  FROM unnest($2::text[], $3::timestamptz[], $4::boolean[])
         AS v(ticker, ts, flag)
 WHERE e.date = $1::date AND e.ticker = v.ticker AND e.timestamp = v.ts
   AND e.confluence <> v.flag`;

/** The statements of one date's transaction, the guard first. */
function statementsOf(day: PlanDay): Array<[string, unknown[]]> {
  const tickers = day.confluence.map((f) => f.ticker);
  const times = day.confluence.map((f) => f.timestamp);
  return [
    [guardBlock(day), []],
    [DELETE_SQL, [day.date, [...TICKERS], tickers, times]],
    [CORRECT_SQL, [day.date, ...hitParams(day.correct.map((c) => c.figures))]],
    [INSERT_SQL, [day.date, ...hitParams(day.insert)]],
    [
      FLAG_SQL,
      [day.date, tickers, times, day.confluence.map((f) => f.confluence)],
    ],
  ];
}

/**
 * True when the date's stored rows are already the plan's result: the rows the
 * rule finds, with its figures and flags. Ids and returns are not compared.
 */
function holdsResult(current: readonly StoredRow[], day: PlanDay): boolean {
  const figures = new Map(
    [...day.correct.map((c) => c.figures), ...day.insert].map((h) => [
      keyOf(h),
      h,
    ]),
  );
  const kept = new Map(day.keep.map((r) => [keyOf(r), r]));
  const byKey = new Map(current.map((r) => [keyOf(r), r]));
  return (
    current.length === day.confluence.length &&
    day.confluence.every((flag) => {
      const row = byKey.get(keyOf(flag));
      const want = figures.get(keyOf(flag)) ?? kept.get(keyOf(flag));
      return (
        row !== undefined &&
        want !== undefined &&
        differing(row, want).length === 0 &&
        row.confluence === String(flag.confluence)
      );
    })
  );
}

export interface Failed {
  row: string;
  why: string;
}

export interface Returns {
  /** Rows that gained at least one return. */
  filled: number;
  /** A line for each row whose already held returns came out different. */
  changed: string[];
  /** Rows still lacking a return their candles can't give. */
  empty: string[];
  failed: Failed[];
}

export interface ApplyResult {
  database: string;
  backupFile: string;
  /** Dates this run wrote. */
  changed: string[];
  /** Dates of the plan that already held the result. */
  passedOver: string[];
  counts: { deleted: number; inserted: number; corrected: number };
  returns: Returns;
}

const why = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/** `SPY 2026-05-01 09:30 CT`. */
function rowName(row: {
  ticker: string;
  date: string;
  timestamp: string;
}): string {
  const { hour, minute } = getCTTime(new Date(row.timestamp));
  const clock = [hour, minute].map((n) => String(n).padStart(2, '0')).join(':');
  return `${row.ticker} ${row.date} ${clock} CT`;
}

/**
 * Why the rows that lack a return lack it: `empty` where the candles can't give
 * it, `fillable` where they can and nobody has written it.
 */
async function explainEmpty(
  sql: Sql,
  rows: readonly StoredRow[],
): Promise<{
  empty: string[];
  fillable: Array<{ row: StoredRow; missing: string[] }>;
}> {
  const lacking = rows.filter(lacksReturn);
  const wanted = lacking.flatMap((row) =>
    [0, ...RETURN_MINUTES].map((minutes) => ({
      ticker: row.ticker,
      ms: Date.parse(row.timestamp) + minutes * 60_000,
    })),
  );
  const candles = (await withDbRetry(() =>
    sql.query(
      `SELECT c.ticker, ${utc('c.timestamp')} AS timestamp
         FROM unnest($1::text[], $2::timestamptz[]) AS w(ticker, ts)
         JOIN etf_candles_1m c ON c.ticker = w.ticker AND c.timestamp = w.ts`,
      [
        wanted.map((w) => w.ticker),
        wanted.map((w) => new Date(w.ms).toISOString()),
      ],
    ),
  )) as Array<{ ticker: string; timestamp: string }>;
  const have = new Set(
    candles.map((c) => `${c.ticker} ${Date.parse(c.timestamp)}`),
  );

  const empty: string[] = [];
  const fillable: Array<{ row: StoredRow; missing: string[] }> = [];
  for (const row of lacking) {
    const at = Date.parse(row.timestamp);
    if (!have.has(`${row.ticker} ${at}`)) {
      empty.push(`${rowName(row)}: no candle at the minute`);
      continue;
    }
    const missing: string[] = [];
    const none: number[] = [];
    for (const minutes of RETURN_MINUTES) {
      if (row[`fwd_return_${minutes}m`] !== null) continue;
      if (have.has(`${row.ticker} ${at + minutes * 60_000}`)) {
        missing.push(`${minutes}m`);
      } else none.push(minutes);
    }
    const reasons =
      none.length > 0 ? [`no candle ${none.join(', ')} minutes later`] : [];
    if (row.fwd_return_eod === null) {
      // The minute's own candle gives an end of day return inside a session.
      const close = sessionCloseIso(new Date(at));
      if (close !== null && at < Date.parse(close)) missing.push('end of day');
      else reasons.push('the minute is outside the session');
    }
    if (reasons.length > 0) {
      empty.push(`${rowName(row)}: ${reasons.join('; ')}`);
    }
    if (missing.length > 0) fillable.push({ row, missing });
  }
  return { empty, fillable };
}

/**
 * The second step of an apply: the cron's enrichRow for every row of the range
 * that lacks a return, dates left alone included. It writes all four returns,
 * so the ones a row already held are compared and each change is kept. About
 * 140 rows the first time, each a few small queries on one row's candles, so
 * one at a time. One row's failure is kept and the others go on.
 */
async function fillReturns(sql: Sql): Promise<Returns> {
  const pending = (await readRange(sql)).filter(lacksReturn);
  const failed: Failed[] = [];
  for (const row of pending) {
    try {
      await enrichRow({
        id: Number(row.id),
        ticker: row.ticker,
        timestamp: row.timestamp,
      });
    } catch (err) {
      failed.push({ row: rowName(row), why: why(err) });
    }
  }
  const after = await readRange(sql);
  // enrichRow reports a write even when it adds nothing, so compare the rows.
  const now = new Map(after.map((row) => [row.id, row]));
  let filled = 0;
  const changed: string[] = [];
  for (const before of pending) {
    const row = now.get(before.id);
    if (row === undefined) continue;
    if (gainedReturn(before, row)) filled += 1;
    const columns = changedReturns(before, row);
    if (columns.length > 0) {
      changed.push(`${rowName(before)}: ${columns.join(', ')}`);
    }
  }
  const { empty } = await explainEmpty(sql, after);
  return { filled, changed, empty, failed };
}

/**
 * Refuse a backup that undo could not read back, before it is written and
 * before anything changes.
 */
function requireReadableBackup(backup: BackupFile): void {
  const issue = BackupSchema.safeParse(backup).error?.issues[0];
  if (issue === undefined) return;
  const [, index, column] = issue.path;
  const id = typeof index === 'number' ? backup.rows[index]?.id : undefined;
  throw new Error(
    `Nothing was written to the database: the backup could not be read back by an undo (row id ${id ?? 'unknown'}, ${String(column)}: ${issue.message}).`,
  );
}

/**
 * Back the range up, write each date of the plan in its own transaction, then
 * fill the forward returns.
 */
export async function runApply(opts: {
  planFile: string;
  backupOut: string;
}): Promise<ApplyResult> {
  refuseWindow(new Date());
  const planPath = resolve(opts.planFile);
  const plan = readFileAs(planPath, PlanSchema, 'dry-run plan');
  requireSameDatabase(planPath, plan.database);

  const sql = getDb();
  const stored = await readRange(sql);
  const database = databaseOf(process.env.DATABASE_URL);
  const backup: BackupFile = {
    note: BACKUP_NOTE,
    database,
    first: FIRST_SESSION,
    last: LAST_SESSION,
    total: stored.length,
    rows: stored,
  };
  requireReadableBackup(backup);
  const backupFile = writeNewFileAt(opts.backupOut, backup);

  const current = byDate(stored);
  const changed: string[] = [];
  const passedOver: string[] = [];
  const counts = { deleted: 0, inserted: 0, corrected: 0 };
  for (const day of plan.days) {
    if (holdsResult(current.get(day.date) ?? [], day)) {
      passedOver.push(day.date);
      continue;
    }
    try {
      await sql.transaction((txn) =>
        statementsOf(day).map(([text, params]) => txn.query(text, params)),
      );
    } catch (err) {
      throw new Error(
        `${why(err)}. Stopped at ${day.date}. Dates done before it (${changed.length}) stay done; that date is as it was, unless the connection dropped after it committed. If its rows changed since the dry run, dry-run again. Otherwise run --apply again with this plan and a new --backup-out: dates already done are passed over. Keep ${backupFile}, the rows as they were before this run.`,
        { cause: err },
      );
    }
    changed.push(day.date);
    counts.deleted += day.delete.length;
    counts.inserted += day.insert.length;
    counts.corrected += day.correct.length;
  }

  let returns: Returns;
  try {
    returns = await fillReturns(sql);
  } catch (err) {
    throw new Error(
      `${why(err)}. Every date was written, and the forward returns step did not finish: run --apply again with this plan and a new --backup-out. Keep ${backupFile}, the rows as they were before this run. That step may already have changed returns that rows held; the next run will not list those, and their old values are in this backup.`,
      { cause: err },
    );
  }
  return { database, backupFile, changed, passedOver, counts, returns };
}

/** 1 when a row's returns failed, else 0. */
export function exitCodeOfApply(result: ApplyResult): 0 | 1 {
  return result.returns.failed.length > 0 ? 1 : 0;
}

// ── Check ───────────────────────────────────────────────────────────────────

export interface CheckResult {
  database: string;
  /** Sessions judged. */
  sessions: number;
  failures: string[];
  /** Returns still empty that the candles can't give. */
  empty: string[];
  leftAlone: LeftAlone[];
}

/** A date's differences from the rule, by kind: missing, extra, figures, flags. */
function failuresOf(day: PlanDay): string[] {
  const figures = day.correct.flatMap(({ row, figures: hit }) =>
    differing(row, hit).map(
      (column) =>
        `differs: ${rowName(row)} ${column} ${row[column]}, the rule gives ${hit[column]}`,
    ),
  );
  return [
    ...day.insert.map(
      (h) =>
        `missing: ${rowName({ ...h, date: day.date })}, which the rule finds`,
    ),
    ...day.delete.map(
      (row) => `extra: ${rowName(row)}, which the rule does not find`,
    ),
    ...figures,
    ...wrongFlags(day).map(
      ({ row, rule }) =>
        `confluence: ${rowName(row)} is ${row.confluence}, the rule gives ${rule}`,
    ),
  ];
}

/** Recompute from the bars and compare with the table. Reads only. */
export async function runCheck(): Promise<CheckResult> {
  refuseWindow(new Date());
  requireUsableDatabase();
  const sql = getDb();
  const stored = await readRange(sql);
  const database = databaseOf(process.env.DATABASE_URL);
  const { sessions, leftAlone, days } = await rebuild(sql, stored);
  const { empty, fillable } = await explainEmpty(sql, stored);
  const byDay = new Map(days.map((day) => [day.date, failuresOf(day)]));
  for (const { row, missing } of fillable) {
    const lines = byDay.get(row.date) ?? [];
    lines.push(
      `empty: ${rowName(row)} has no ${missing.join(', ')} return though its candles are there; run --apply again`,
    );
    byDay.set(row.date, lines);
  }
  return {
    database,
    sessions,
    failures: [...byDay.keys()].sort().flatMap((d) => byDay.get(d) ?? []),
    empty,
    leftAlone,
  };
}

/** 1 when the check found any failure, else 0. */
export function exitCodeOfCheck(result: CheckResult): 0 | 1 {
  return result.failures.length > 0 ? 1 : 0;
}

// ── Undo ────────────────────────────────────────────────────────────────────

export interface UndoResult {
  database: string;
  apply: boolean;
  /** Rows the backup holds. */
  rows: number;
  /** Rows of the range deleted, or (without apply) that would be. */
  deleted: number;
  restored: number;
}

const COUNT_RANGE_SQL = `SELECT count(*)::int AS n FROM vega_spike_events
  WHERE date >= $1::date AND date <= $2::date`;

const DELETE_RANGE_SQL = `DELETE FROM vega_spike_events
  WHERE date >= $1::date AND date <= $2::date RETURNING id`;

/** The backup's rows back with their ids, one text array a column. */
const RESTORE_SQL = `INSERT INTO vega_spike_events (${COLUMNS.join(', ')})
SELECT ${COLUMNS.map((c, i) => `v.c${i}${COLUMN_SQL[c].cast}`).join(', ')}
  FROM unnest(${COLUMNS.map((_, i) => `$${i + 1}::text[]`).join(', ')})
         AS v(${COLUMNS.map((_, i) => `c${i}`).join(', ')})
RETURNING id`;

/**
 * Put the range back as the backup holds it, in one transaction: delete the
 * range's rows, then insert the backup's. Without `apply` it only counts.
 */
export async function runUndo(opts: {
  file: string;
  apply: boolean;
}): Promise<UndoResult> {
  refuseWindow(new Date());
  const backup = readFileAs(opts.file, BackupSchema, 'backup');
  requireSameDatabase(opts.file, backup.database);
  const sql = getDb();
  const bounds = [FIRST_SESSION, LAST_SESSION];
  const counted = (await withDbRetry(() =>
    sql.query(COUNT_RANGE_SQL, bounds),
  )) as Array<{ n: number }>;
  const base = {
    database: backup.database,
    apply: opts.apply,
    rows: backup.rows.length,
  };
  if (!opts.apply) {
    return { ...base, deleted: Number(counted[0]?.n ?? 0), restored: 0 };
  }

  let results: unknown[][];
  try {
    results = (await sql.transaction((txn) => [
      txn.query(DELETE_RANGE_SQL, bounds),
      txn.query(
        RESTORE_SQL,
        COLUMNS.map((c) => backup.rows.map((row) => row[c])),
      ),
    ])) as unknown as unknown[][];
  } catch (err) {
    throw new Error(
      `${why(err)}. The undo did not report success, and the state is unknown: it is one transaction, but a connection lost after the server commits reads the same as a rollback. Run --check or a dry run before anything else, and keep the backup ${opts.file}.`,
      { cause: err },
    );
  }
  const [deleted, restored] = results;
  return {
    ...base,
    deleted: deleted?.length ?? 0,
    restored: restored?.length ?? 0,
  };
}

// ── Arguments ───────────────────────────────────────────────────────────────

export interface CliArgs {
  planOut: string | null;
  apply: boolean;
  planFile: string | null;
  backupOut: string | null;
  undoFile: string | null;
  check: boolean;
  envFile: string | null;
  help: boolean;
}

export type Mode = 'dry-run' | 'apply' | 'undo' | 'check';

type TextField = 'planOut' | 'planFile' | 'backupOut' | 'undoFile' | 'envFile';

export const USAGE = `Usage: npx tsx scripts/repair-vega-spikes.ts --plan-out <new file>
       npx tsx scripts/repair-vega-spikes.ts --apply --plan <dry-run file> --backup-out <new file>
       npx tsx scripts/repair-vega-spikes.ts --check
       npx tsx scripts/repair-vega-spikes.ts --undo-file <backup> [--apply]

Rebuilds vega_spike_events from ${FIRST_SESSION} to ${LAST_SESSION} under the rule
monitor-vega-spike runs now: each session's regular-session all-expiries bars,
every bar judged. A session where a ticker lacks more than ${MAX_MISSING_MINUTES} of its
minutes is left alone and named: no row of it is added, dropped or corrected,
and a row there that lacks a forward return has its returns worked out again.

Modes:
  dry run   reads the database DATABASE_URL points at (production, in
            .env.local), writes nothing to it, and writes the plan file.
  --apply   backs up every row of the range, then writes each date in one
            transaction that rolls back unless the date holds the rows the dry
            run read; a date that already holds the result is passed over. Then
            works out all four forward returns again for every row lacking at
            least one, and lists each held value that changed. Exits 1 if a row
            failed.
  --check   recomputes from the bars and compares with the table. Exits 1 on a
            missing or extra row, a different figure or flag, or a return that
            its candles can give.
  --undo-file  with --apply, puts the backed-up rows of the range back, ids,
            inserted_at and returns included. Without it, only says what it
            would do.

It refuses 08:15-15:30 CT on a weekday and 18:00-05:00 CT.

Options:
  --plan-out <f>     where the dry run writes the plan (never overwrites)
  --plan <f>         the plan file, for --apply
  --apply            write: with --plan and --backup-out, or with --undo-file
  --backup-out <f>   where --apply writes the backup (never overwrites)
  --undo-file <f>    restore a backup
  --check            compare the table with the rule
  --env-file <path>  .env.local to load (default: the nearest one up the tree)
  --help, -h         print this and exit`;

/** The flags each mode needs and refuses, by field. */
const MODE_RULES: Record<
  Mode,
  { needs: Array<keyof CliArgs>; refuses: Array<keyof CliArgs> }
> = {
  'dry-run': { needs: ['planOut'], refuses: ['planFile', 'backupOut'] },
  apply: { needs: ['planFile', 'backupOut'], refuses: ['planOut'] },
  undo: { needs: [], refuses: ['planOut', 'planFile', 'backupOut'] },
  check: {
    needs: [],
    refuses: ['planOut', 'planFile', 'backupOut', 'undoFile', 'apply'],
  },
};

const FLAG_OF: Partial<Record<keyof CliArgs, string>> = {
  planOut: '--plan-out',
  apply: '--apply',
  planFile: '--plan',
  backupOut: '--backup-out',
  undoFile: '--undo-file',
};

export function modeOf(args: CliArgs): Mode {
  if (args.check) return 'check';
  if (args.undoFile != null) return 'undo';
  return args.apply ? 'apply' : 'dry-run';
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    planOut: null,
    apply: false,
    planFile: null,
    backupOut: null,
    undoFile: null,
    check: false,
    envFile: null,
    help: false,
  };
  const textFlags: Record<string, TextField> = {
    '--plan-out': 'planOut',
    '--plan': 'planFile',
    '--backup-out': 'backupOut',
    '--undo-file': 'undoFile',
    '--env-file': 'envFile',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i] ?? '';
    const next = argv[i + 1];
    const field = textFlags[flag];
    if (field !== undefined) {
      if (next == null || next.startsWith('--')) {
        throw new Error(`${flag} needs a value`);
      }
      args[field] = next;
      i += 1;
    } else if (flag === '--apply') args.apply = true;
    else if (flag === '--check') args.check = true;
    else if (flag === '--help' || flag === '-h') args.help = true;
    else throw new Error(`unknown argument ${flag}. Try --help.`);
  }
  if (args.help) return args;

  const mode = modeOf(args);
  const rules = MODE_RULES[mode];
  for (const field of rules.needs) {
    if (args[field] == null) {
      throw new Error(`${mode} needs ${FLAG_OF[field] ?? field}. Try --help.`);
    }
  }
  for (const field of rules.refuses) {
    if (args[field] != null && args[field] !== false) {
      throw new Error(
        `${FLAG_OF[field] ?? field} does not go with ${mode}. Try --help.`,
      );
    }
  }
  return args;
}

// ── The reports ─────────────────────────────────────────────────────────────

const NUMBER = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

const counted = (n: number, what: string): string =>
  `${n} ${what}${n === 1 ? '' : 's'}`;

/** The figures a row's line prints. */
type Printed = Pick<Hit, 'dir_vega_flow' | 'z_score' | 'vs_prior_max'>;
const flowText = (r: Printed): string => NUMBER.format(Number(r.dir_vega_flow));
const scoreText = (r: Printed): string => Number(r.z_score).toFixed(1);
const peakText = (r: Printed): string =>
  `${Number(r.vs_prior_max).toFixed(1)}x`;

/** A dropped or added row, as the owner reads it. */
function spikeLine(
  row: Printed & { ticker: string; date: string; timestamp: string },
): string {
  return `  ${rowName(row)}  flow ${flowText(row)}  score ${scoreText(row)}  ${peakText(row)} the day's earlier peak`;
}

/** The compared columns in the owner's words. */
const PLAIN: Record<keyof Compared, string> = {
  dir_vega_flow: 'the flow',
  z_score: 'the score',
  vs_prior_max: 'the multiple',
  prior_max: "the day's earlier peak",
  baseline_mad: 'the size of a usual minute',
  bars_elapsed: 'the count of earlier minutes',
};

/** `pair mark: yes -> no`, the stored mark and the rule's. */
const markChange = (row: StoredRow, rule: boolean): string =>
  `pair mark: ${row.confluence === 'true' ? 'yes' : 'no'} -> ${rule ? 'yes' : 'no'}`;

/** The compared columns a corrected row's line prints, rounded. */
const PRINTED: ReadonlySet<keyof Compared> = new Set([
  'dir_vega_flow',
  'z_score',
  'vs_prior_max',
]);

/** Why a line can show the same figures on both sides. */
function hiddenReason(columns: ReadonlyArray<keyof Compared>): string {
  const rounded = columns.filter((column) => PRINTED.has(column));
  const unseen = columns.filter((column) => !PRINTED.has(column));
  const reasons: string[] = [];
  const words = (list: typeof rounded) => list.map((c) => PLAIN[c]).join(', ');
  if (rounded.length > 0) {
    reasons.push(`differs past the digits shown: ${words(rounded)}`);
  }
  if (unseen.length > 0) {
    reasons.push(`what differs is not shown here: ${words(unseen)}`);
  }
  return `(${reasons.join('; ')})`;
}

/** A corrected row: each printed figure as stored, then as the rule gives it. */
function correctedLine(
  row: StoredRow,
  hit: Hit,
  mark: boolean | undefined,
): string {
  const parts = [
    `  ${rowName(row)}`,
    `flow ${flowText(row)} -> ${flowText(hit)}`,
    `score ${scoreText(row)} -> ${scoreText(hit)}`,
    `${peakText(row)} -> ${peakText(hit)} the day's earlier peak`,
  ];
  if (mark !== undefined) parts.push(markChange(row, mark));
  // Otherwise a line could show the same figures on both sides and no reason.
  if ([flowText, scoreText, peakText].every((t) => t(row) === t(hit))) {
    parts.push(hiddenReason(differing(row, hit)));
  }
  return parts.join('  ');
}

function leftAloneLine(left: LeftAlone): string {
  const rows = counted(left.rows, 'stored row');
  if (left.short.length === 0) {
    return `  ${left.date}: not a trading day; ${rows}`;
  }
  const short = left.short
    .map((s) => `${s.ticker} ${s.bars} of ${s.minutes} minutes`)
    .join(', ');
  return `  ${left.date}: ${short}; ${rows}`;
}

const orNone = (lines: string[]): string[] =>
  lines.length > 0 ? lines : ['  none'];

export function formatDryRun(result: DryRunResult): string {
  const { plan, lackingReturns } = result;
  const t = plan.totals;
  const dropped = plan.days.flatMap((day) => day.delete.map(spikeLine));
  const added = plan.days.flatMap((day) =>
    day.insert.map((h) => spikeLine({ ...h, date: day.date })),
  );
  const corrected = plan.days.flatMap((day) => {
    const marks = new Map(wrongFlags(day).map((f) => [f.row.id, f.rule]));
    return day.correct.map(({ row, figures }) =>
      correctedLine(row, figures, marks.get(row.id)),
    );
  });
  // The kept rows whose mark flips: nothing else of them changes.
  const markOnly = plan.days
    .flatMap((day) => wrongFlags({ ...day, correct: [] }))
    .map(({ row, rule }) => `  ${rowName(row)}  ${markChange(row, rule)}`);
  const changesMark =
    markOnly.length === 1 ? 'changes only its' : 'change only their';
  const stays = lackingReturns === 1 ? 'stays' : 'stay';
  const staying = `${counted(lackingReturns, 'stored row')} that ${stays}`;
  const window = `SPY and QQQ within ${VEGA_SPIKE_CONFLUENCE_WINDOW_SEC} seconds of each other`;
  return [
    'Dry run: nothing was written to the database.',
    `Would rebuild ${plan.first} to ${plan.last}: keep ${counted(t.kept, 'row')} (${markOnly.length} of them ${changesMark} pair mark, the amber ring on the panel), correct ${t.corrected}, drop ${t.dropped}, add ${t.added}. Pairs on the rebuilt dates after that (${window}): ${t.pairs}.`,
    `Sessions where rows or pair marks change: ${plan.days.length}.`,
    `--apply also works out the forward returns (the price move after a spike) again from the price candles, for every row that lacks at least one: ${staying}, ${counted(t.added, 'added row')}. A return such a row already holds can change.`,
    'Left alone: no row is added, dropped or corrected on these dates. Each line says why (not a trading day, or too few minutes of flow data). A row there that lacks a forward return has its returns worked out again.',
    ...orNone(plan.leftAlone.map(leftAloneLine)),
    'Dropped (stored now, the rule does not find them):',
    ...orNone(dropped),
    'Added (the rule finds them, not stored):',
    ...orNone(added),
    'Corrected (stored now with other figures, shown as old -> new):',
    ...orNone(corrected),
    `Only the pair mark changes (the amber ring: ${window}):`,
    ...orNone(markOnly),
    `Plan file: ${result.planFile}`,
  ].join('\n');
}

export function formatApply(result: ApplyResult): string {
  const { counts, returns } = result;
  const lines = [
    `Wrote ${result.changed.length} dates (${result.passedOver.length} already held the result, passed over): deleted ${counts.deleted}, added ${counts.inserted}, corrected ${counts.corrected} rows.`,
    `Backup: ${result.backupFile} (the rows as they were when this run started; if an earlier run stopped, keep its backup too)`,
    `Forward returns: filled ${returns.filled} rows.`,
  ];
  if (returns.changed.length === 0) {
    lines.push('Returns a row already held that changed in this run: none.');
  } else {
    lines.push(
      'Returns a row already held that changed in this run (old -> new):',
      ...returns.changed.map((c) => `  ${c}`),
    );
  }
  if (returns.empty.length > 0) {
    lines.push(
      'Still empty, no candle to give them:',
      ...returns.empty.map((e) => `  ${e}`),
    );
  }
  if (returns.failed.length > 0) {
    lines.push(
      'Forward returns that failed (run --apply again):',
      ...returns.failed.map((f) => `  ${f.row}: ${f.why}`),
    );
  }
  return lines.join('\n');
}

export function formatCheck(result: CheckResult): string {
  const lines = [`Checked ${result.sessions} sessions.`];
  if (result.failures.length === 0) {
    lines.push('The table holds what the rule finds.');
  } else {
    lines.push(
      `${result.failures.length} failures:`,
      ...result.failures.map((f) => `  ${f}`),
    );
  }
  if (result.empty.length > 0) {
    lines.push(
      'Still empty, no candle to give them:',
      ...result.empty.map((e) => `  ${e}`),
    );
  }
  if (result.leftAlone.length > 0) {
    lines.push(
      'Left alone, rows not compared with the rule (a missing forward return there is still reported):',
      ...result.leftAlone.map(leftAloneLine),
    );
  }
  return lines.join('\n');
}

export function formatUndo(result: UndoResult): string {
  if (!result.apply) {
    return `The backup holds ${result.rows} rows. --apply would delete the ${result.deleted} rows now in the range and put back ${result.rows}.`;
  }
  return `Deleted ${result.deleted} rows of the range and put back ${result.restored} of ${result.rows}, in one transaction.`;
}
