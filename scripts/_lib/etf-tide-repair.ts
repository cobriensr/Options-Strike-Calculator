/**
 * The replacement of every ETF tide row stored before the live cron's label fix
 * (plan: docs/superpowers/plans/2026-12-16-etf-tide-history-repair.md, Phase C).
 * Logic for scripts/repair-etf-tide.ts; it lives here so vitest covers it
 * (scripts/_lib/**).
 *
 * Why. Every `spy_etf_tide` / `qqq_etf_tide` row of `flow_data` dated on or
 * before 2026-11-06 was written before the P0.1 deploy and carries window-START
 * labels; for 04-02 to 11-06 each day also holds a zero grid and, under the same
 * date, a copy of the previous session. The rows are deleted and refilled from
 * UW by scripts/backfill-etf-tide.mjs, which stamps the window END (09:35 to
 * 16:00 ET, to 13:00 on an early close). This tool is the delete, its undo and
 * the check of the result; it never calls UW and never refills.
 *
 * Protected days. UW cannot serve some days cleanly (the Phase B list), so they
 * keep their rows. Protection is per DATE and covers both sources, because the
 * refill always writes both tickers of a day. For a protected date X the tool
 * keeps every row dated X and, dated on the trading day after X, the rows whose
 * timestamp's ET date is X (the wrong-day copy: the only stored copy of X's
 * session). Everything else dated on or before 2026-11-06 goes.
 *
 * The four modes (each refuses 08:15-15:30 CT on a weekday, when the crons run,
 * and 18:00-05:00 CT, when Neon sleeps and a query would wake it, unless
 * `--allow-night` is given for an owner-approved overnight run):
 *
 * 1. Dry run. Counts what would be deleted, per date and kind (same-day or
 *    wrong-day, zero or real), and what is kept; writes a plan file: the
 *    database (host/name), the total, the protected dates, the next-day pairs,
 *    the shortfalls (buckets UW cannot serve) and the EXPECTED KEY SET for each
 *    (date, source) of every trading day from 2026-02-11 to `--until` (the
 *    session's END labels minus that day's shortfalls; protected dates have
 *    none).
 * 2. Apply. Refuses a plan written for another database or a fresh count that
 *    differs from the plan's total. Reads the database's own `now()`, writes the
 *    backup (every column of every row it will delete, with the database and
 *    that start time in the header; an existing file is never overwritten), then
 *    deletes in one transaction whose only statement is a DO block that deletes
 *    and raises unless the count is the plan's and the deleted ids hash to the
 *    backup's ids (md5 of the sorted ids), so the HTTP driver's non-interactive
 *    transaction rolls back inside the database. If the transaction throws, the
 *    table is counted again to say whether the delete rolled back, committed or
 *    is in an unknown state: a connection lost after a commit looks like a
 *    rollback.
 * 3. Undo. In one transaction: deletes every ETF tide row dated on or before
 *    2026-11-06 created after the backup's start time (the refill's rows), then
 *    restores the backup's rows exactly, id and created_at included, 500 to an
 *    INSERT. A second undo fails on the primary key and changes nothing.
 * 4. Check. For every trading day and source: the stored keys are the plan's
 *    expected set exactly, no all-zero row, no wrong-day row, and no row dated
 *    on or before 2026-11-06 created before the backup's start time; the
 *    protected rows are exempt. Exits non-zero, listing each failure.
 *
 * Revision log. The delete and the undo's restore write no flow_data_revisions
 * rows. They are exempt one-shot repairs: the seed revisions already hold every
 * deleted value, and the restore writes those same rows back. A refill's own
 * revisions stay after an undo (the log is append-only).
 *
 * The tool prints or writes no name derived from DATABASE_URL until a query on
 * it has succeeded (see databaseOf in db-host.ts).
 */

import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';

import { getDb, withDbRetry } from '../../api/_lib/db.js';
import {
  CASH_OPEN_MIN_ET,
  getMarketCloseHourET,
  isTradingDay,
  parseIsoDate,
} from '../../src/data/marketHours.js';
import { etWallClockToUtcIso, getETDateStr } from '../../src/utils/timezone.js';
import { isMarketHoursCt } from './backfill-cli.mjs';
import {
  databaseOf,
  requireSameDatabase,
  requireUsableDatabase,
} from './db-host.js';
import { neonAsleep } from './flow-sign-repair.js';
import {
  DateText,
  checkDate,
  readFileAs,
  writeNewFileAt,
} from './repair-files.js';

type Sql = ReturnType<typeof getDb>;

// ── The constants ───────────────────────────────────────────────────────────

export const SOURCES = ['spy_etf_tide', 'qqq_etf_tide'] as const;
export type Source = (typeof SOURCES)[number];
const SourceSchema = z.enum(SOURCES);

/** The last date written under the old rule: rows dated on or before it go. */
export const CUTOFF_DATE = '2026-11-06';
/** The first day the refill covers (the first day with ETF tide rows). */
export const FIRST_DATE = '2026-02-11';
/** Rows per INSERT in an undo (R5). */
export const WRITE_CHUNK = 500;
/** Rows per page of the backup read, keyed on id (R5). */
const READ_PAGE = 5000;
/** Calendar days per read of the check, so no read is unbounded (R5). */
const CHECK_WINDOW_DAYS = 31;
const BUCKET_MIN = 5;
/** A report line names at most this many keys or dates. */
const LISTED = 6;
/** The database's time as the files hold it: UTC, to the microsecond. */
const ISO_US = 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"';
const IsoDate = /^\d{4}-\d{2}-\d{2}$/;
/** The two sources as an SQL list. */
const SOURCE_LIST = SOURCES.map((s) => `'${s}'`).join(', ');

// ── The calendar ────────────────────────────────────────────────────────────

/** `date` shifted by `days` calendar days (the ETF feature repair shares it). */
export function addDays(date: string, days: number): string {
  const parsed = parseIsoDate(date);
  if (parsed === null) throw new Error(`not a calendar date: "${date}"`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

/** The trading day after `date`, from src/data/marketHours.ts's calendar. */
export function nextTradingDay(date: string): string {
  // A run of non-trading days is at most four long; ten is a generous bound.
  for (let step = 1; step <= 10; step += 1) {
    const day = addDays(date, step);
    if (isTradingDay(day)) return day;
  }
  throw new Error(`no trading day within 10 days after ${date}`);
}

/** The trading days from `from` to `to`, both inclusive. */
export function tradingDays(from: string, to: string): string[] {
  const days: string[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) {
    if (isTradingDay(day)) days.push(day);
  }
  return days;
}

/**
 * The END labels of a day's session, as UTC ISO strings: 09:35 ET up to 16:00
 * ET (13:00 ET on an early close), every five minutes. Empty on a day that is
 * not a trading day. These are the timestamps the refill stores.
 */
export function sessionKeys(date: string): string[] {
  const closeHour = getMarketCloseHourET(date);
  if (closeHour === null || !isTradingDay(date)) return [];
  const openIso = etWallClockToUtcIso(date, CASH_OPEN_MIN_ET);
  if (openIso === null) throw new Error(`malformed ET date "${date}"`);
  // ET's offset is fixed within a trading day (DST changes on a Sunday), so the
  // labels are the open plus whole buckets.
  const openMs = Date.parse(openIso);
  const buckets = (closeHour * 60 - CASH_OPEN_MIN_ET) / BUCKET_MIN;
  return Array.from({ length: buckets }, (_, i) =>
    new Date(openMs + (i + 1) * BUCKET_MIN * 60_000).toISOString(),
  );
}

// ── The two input files ─────────────────────────────────────────────────────

/** A date and the END labels of its buckets UW cannot serve, by source. */
export type Shortfalls = Record<string, Partial<Record<Source, string[]>>>;

const ProtectedFileSchema = z.array(z.looseObject({ date: DateText }));
const ShortfallsSchema = z.record(
  DateText,
  z.partialRecord(SourceSchema, z.array(z.string())),
);

/**
 * The owner-approved protected dates, sorted and without repeats. The file is
 * a JSON array of `{ "date": "YYYY-MM-DD" }`; other fields (`source`,
 * `reasons`) are ignored, because protection is per date for both sources.
 */
export function readProtectedDates(file: string): string[] {
  const entries = readFileAs(file, ProtectedFileSchema, 'protected-days file');
  const dates = [...new Set(entries.map((e) => e.date))].sort();
  for (const date of dates) {
    if (!isTradingDay(date)) {
      throw new Error(
        `${resolve(file)}: ${date} is not a trading day, so it cannot be a protected day.`,
      );
    }
  }
  return dates;
}

/**
 * The buckets UW cannot serve: `{ "<date>": { "<source>": ["<END label ISO>"] } }`.
 * Each label is read as a timestamp and written back as `toISOString()`, so a
 * label without milliseconds matches the key the refill stores.
 */
export function readShortfalls(file: string): Shortfalls {
  const raw = readFileAs(file, ShortfallsSchema, 'shortfalls file');
  const out: Shortfalls = {};
  for (const [date, bySource] of Object.entries(raw)) {
    const normalized: Partial<Record<Source, string[]>> = {};
    for (const source of SOURCES) {
      const labels = bySource[source];
      if (labels === undefined) continue;
      normalized[source] = [
        ...new Set(
          labels.map((label) => {
            const ms = Date.parse(label);
            if (Number.isNaN(ms)) {
              throw new Error(
                `${resolve(file)}: ${date} ${source}: "${label}" is not a timestamp.`,
              );
            }
            return new Date(ms).toISOString();
          }),
        ),
      ].sort();
    }
    out[date] = normalized;
  }
  return out;
}

// ── The expected key sets ───────────────────────────────────────────────────

/** For each date and source, the END labels the refilled table must hold. */
export type KeySets = Record<string, Record<Source, string[]>>;

/**
 * The expected key set of every trading day from `since` to `until` that is
 * not protected: the session's END labels minus that day's shortfalls for the
 * source. A protected date has none. A shortfall that names a bucket the
 * session does not have (a typo, or a date outside the range) is an error: it
 * would silently subtract nothing and hide a missing key from the check.
 */
export function expectedKeySets(opts: {
  since: string;
  until: string;
  protectedDates: readonly string[];
  shortfalls: Shortfalls;
}): KeySets {
  const protectedSet = new Set(opts.protectedDates);
  const sets: KeySets = {};
  for (const date of tradingDays(opts.since, opts.until)) {
    if (protectedSet.has(date)) continue;
    const keys = sessionKeys(date);
    const missing = (source: Source): Set<string> =>
      new Set(opts.shortfalls[date]?.[source] ?? []);
    sets[date] = {
      spy_etf_tide: keys.filter((k) => !missing('spy_etf_tide').has(k)),
      qqq_etf_tide: keys.filter((k) => !missing('qqq_etf_tide').has(k)),
    };
  }
  for (const [date, bySource] of Object.entries(opts.shortfalls)) {
    if (date < opts.since || date > opts.until) {
      throw new Error(
        `Shortfalls name ${date}, outside the plan's days ${opts.since} to ${opts.until}: it would subtract nothing and hide a missing key. Nothing was read or written.`,
      );
    }
    if (protectedSet.has(date)) continue;
    const session = new Set(sessionKeys(date));
    for (const source of SOURCES) {
      for (const label of bySource[source] ?? []) {
        if (!session.has(label)) {
          throw new Error(
            `Shortfall ${date} ${source} ${label} is not an END label of that day's session (a trading day from ${opts.since} to ${opts.until}). Nothing was read or written.`,
          );
        }
      }
    }
  }
  return sets;
}

// ── The clock ───────────────────────────────────────────────────────────────

/**
 * Refuse a run during the crons' hours, and from 18:00 to 05:00 CT unless the
 * owner approved an overnight run (`--allow-night`): Neon sleeps then, and a
 * query wakes it. The crons' hours are `isMarketHoursCt`'s (backfill-cli.mjs;
 * weekdays only, holidays are not known) and the night's are `neonAsleep`'s.
 * The ETF feature repair (etf-feature-repair.ts) takes both windows from here.
 */
export function refuseWindow(now: Date, allowNight: boolean): void {
  if (isMarketHoursCt(now)) {
    throw new Error(
      'Refusing to run 08:15–15:30 CT on a weekday: the live crons write flow_data and training_features then. Run it after the close. Nothing was read or written.',
    );
  }
  if (!allowNight && neonAsleep(now)) {
    throw new Error(
      'Refusing to run between 18:00 and 05:00 CT: Neon sleeps overnight and a query would wake it. Run it in daytime, or pass --allow-night for an owner-approved overnight run. Nothing was read or written.',
    );
  }
}

// ── The SQL ─────────────────────────────────────────────────────────────────

/** Which rows a run may touch: the two sources, dated on or before the cutoff. */
const SCOPE_SQL = `source IN (${SOURCE_LIST}) AND date <= DATE '${CUTOFF_DATE}'`;

/** The rows to keep: protected dates, and their next day's wrong-day copy. */
function keptSql(
  protectedDates: string,
  nextDays: string,
  days: string,
): string {
  // The ET date is read off the timestamp, never from `date AT TIME ZONE`.
  return `(date = ANY(${protectedDates})
       OR EXISTS (
         SELECT 1 FROM unnest(${nextDays}, ${days}) AS k(next_day, kept_day)
          WHERE k.next_day = flow_data.date
            AND (flow_data.timestamp AT TIME ZONE 'America/New_York')::date = k.kept_day))`;
}

/** What the plan says to keep, as three date lists (protected date, then pairs). */
interface Lists {
  protectedDates: string[];
  nextDays: Array<{ date: string; next: string }>;
}

const listsOf = (lists: Lists): [string[], string[], string[]] => [
  lists.protectedDates,
  lists.nextDays.map((n) => n.next),
  lists.nextDays.map((n) => n.date),
];

/** The kept clause with the three lists as the parameters $1, $2 and $3. */
const KEPT_PARAMS_SQL = keptSql('$1::date[]', '$2::date[]', '$3::date[]');

/**
 * A list of dates as an SQL literal, for the one statement that takes no
 * parameters (a DO block). Each date is checked against the date shape first.
 */
function dateArrayLiteral(dates: readonly string[]): string {
  for (const date of dates) {
    if (!IsoDate.test(date)) throw new Error(`not a date for SQL: "${date}"`);
  }
  const items = dates.map((d) => `'${d}'`).join(', ');
  return `ARRAY[${items}]::date[]`;
}

/**
 * The fingerprint of a set of row ids: md5 of the ids in ascending order,
 * joined by commas, as hex. It is the text the delete's DO block builds with
 * `md5(coalesce(string_agg(id::text, ',' ORDER BY id), ''))`, so an empty set
 * is the md5 of the empty string on both sides. md5 is a checksum here, not a
 * secret or a signature.
 */
export function idDigest(ids: readonly string[]): string {
  const sorted = ids.map((id) => Number(id)).sort((a, b) => a - b);
  // A checksum that detects a changed id set, as in flow-sign-repair's pinOf:
  // it guards nothing against an attacker, and the database's md5() matches it.
  // eslint-disable-next-line sonarjs/hashing
  return createHash('md5').update(sorted.join(',')).digest('hex');
}

/**
 * The delete, as one DO block: DELETE the rows, then RAISE unless their count
 * is the backup's and their ids are the backup's ids, so a row swapped out
 * and another swapped in since the backup was read cannot commit. The HTTP
 * driver's transaction is non-interactive, so the check has to run inside the
 * database; the raise aborts the statement and the delete with it. A DO block
 * takes no parameters, so the dates, the count and the digest are literals:
 * each is validated or computed here.
 */
export function deleteBlock(
  lists: Lists,
  backupIds: readonly string[],
): string {
  for (const id of backupIds) {
    if (!/^\d+$/.test(id)) throw new Error(`not a row id for SQL: "${id}"`);
  }
  const expected = backupIds.length;
  const digest = idDigest(backupIds);
  const [protectedDates, nextDays, days] = listsOf(lists);
  const kept = keptSql(
    dateArrayLiteral(protectedDates),
    dateArrayLiteral(nextDays),
    dateArrayLiteral(days),
  );
  return `DO $etf_tide$
DECLARE n integer; h text;
BEGIN
  WITH d AS (DELETE FROM flow_data WHERE ${SCOPE_SQL} AND NOT ${kept} RETURNING id)
  SELECT count(*), md5(coalesce(string_agg(id::text, ',' ORDER BY id), ''))
    INTO n, h FROM d;
  IF n <> ${expected} THEN
    RAISE EXCEPTION 'ETF tide delete: expected ${expected} rows, deleted %, rolled back', n;
  END IF;
  IF h <> '${digest}' THEN
    RAISE EXCEPTION 'ETF tide delete: the deleted rows are not the backed-up rows (id digest % <> ${digest}), rolled back', h;
  END IF;
END
$etf_tide$`;
}

/** Every flow_data column as text, exactly as the backup holds it. */
const BACKUP_SELECT_SQL = `id::text AS id,
       to_char(date, 'YYYY-MM-DD') AS date,
       to_char(timestamp AT TIME ZONE 'UTC', '${ISO_US}') AS timestamp,
       source,
       ncp::text AS ncp, npp::text AS npp, net_volume::text AS net_volume,
       to_char(created_at AT TIME ZONE 'UTC', '${ISO_US}') AS created_at,
       otm_ncp::text AS otm_ncp, otm_npp::text AS otm_npp`;

const BACKUP_COLUMNS = [
  'id',
  'date',
  'timestamp',
  'source',
  'ncp',
  'npp',
  'net_volume',
  'created_at',
  'otm_ncp',
  'otm_npp',
] as const;

const COLUMN_ALIASES = BACKUP_COLUMNS.map((_, i) => 'c' + i);
const COLUMN_PARAMS = BACKUP_COLUMNS.map((_, i) => '$' + (i + 1) + '::text[]');

/**
 * The INSERT of one chunk of backup rows, back with their own id and
 * created_at: one text array a column, cast in SQL (c0 to c9 follow
 * BACKUP_COLUMNS), and the number inserted back as `n`.
 */
const RESTORE_SQL = `WITH ins AS (
  INSERT INTO flow_data (${BACKUP_COLUMNS.join(', ')})
  SELECT v.c0::int, v.c1::date, v.c2::timestamptz, v.c3,
         v.c4::numeric, v.c5::numeric, v.c6::int,
         v.c7::timestamptz, v.c8::numeric, v.c9::numeric
    FROM unnest(${COLUMN_PARAMS.join(', ')})
      AS v(${COLUMN_ALIASES.join(', ')})
  RETURNING 1
) SELECT count(*)::int AS n FROM ins`;

/** The refill's rows: ETF tide rows of the delete's range created after the start. */
const DELETE_REFILL_SQL = `WITH gone AS (
  DELETE FROM flow_data WHERE ${SCOPE_SQL} AND created_at > $1::timestamptz
  RETURNING 1
) SELECT count(*)::int AS n FROM gone`;

// ── The files ───────────────────────────────────────────────────────────────

const NullableText = z.string().nullable();
const ExpectedSchema = z.record(
  DateText,
  z.strictObject({
    spy_etf_tide: z.array(z.string()),
    qqq_etf_tide: z.array(z.string()),
  }),
);
const DayCountSchema = z.strictObject({
  date: DateText,
  /** Rows to delete, by kind, both sources together. */
  sameDayReal: z.number().int(),
  sameDayZero: z.number().int(),
  wrongDayReal: z.number().int(),
  wrongDayZero: z.number().int(),
  kept: z.number().int(),
});
const PlanSchema = z.strictObject({
  note: z.string(),
  createdAt: z.string(),
  database: z.string(),
  cutoff: z.literal(CUTOFF_DATE),
  /** Pinned like the cutoff: a later `since` would leave the early deleted days unchecked. */
  since: z.literal(FIRST_DATE),
  until: DateText,
  total: z.number().int().nonnegative(),
  kept: z.number().int().nonnegative(),
  protectedDates: z.array(DateText),
  /** For each protected date, the trading day after it. */
  nextDays: z.array(z.strictObject({ date: DateText, next: DateText })),
  shortfalls: ShortfallsSchema,
  expected: ExpectedSchema,
  days: z.array(DayCountSchema),
});
type PlanFile = z.infer<typeof PlanSchema>;
type DayCount = z.infer<typeof DayCountSchema>;

const BackupRowSchema = z.strictObject({
  id: z.string(),
  date: DateText,
  timestamp: z.string(),
  source: SourceSchema,
  ncp: NullableText,
  npp: NullableText,
  net_volume: NullableText,
  created_at: z.string(),
  otm_ncp: NullableText,
  otm_npp: NullableText,
});
type BackupRow = z.infer<typeof BackupRowSchema>;
const BackupSchema = z
  .strictObject({
    note: z.string(),
    database: z.string(),
    /** The database's `now()` just before the delete, to the microsecond. */
    startedAt: z.string(),
    cutoff: z.literal(CUTOFF_DATE),
    total: z.number().int().nonnegative(),
    rows: z.array(BackupRowSchema),
  })
  .refine((b) => b.rows.length === b.total, {
    message: 'it holds a different number of rows than its header says',
  });

const PLAN_NOTE =
  'What a dry run would delete. `--apply --plan <this file> --backup-out <new file>` refuses unless this file was written for this database and the database still holds exactly `total` rows to delete, backs the rows up, then deletes them in one transaction that rolls back unless it deletes exactly `total` rows and they are the backed-up rows (the same ids). `--check --plan <this file> --backup <that backup>` verifies the refilled table against `expected`.';
const BACKUP_NOTE =
  'Backup of the ETF tide rows a repair deleted: every column, as text. `--undo-file <this file> --apply` deletes the rows created after `startedAt` (the refill) and puts these rows back, id and created_at included.';

// ── Reading the database ────────────────────────────────────────────────────

/** One (date, kind) group of the dry run's read. */
export interface GroupRow {
  d: string;
  same_day: boolean;
  zero: boolean;
  doomed: boolean;
  n: number;
}

/**
 * The ETF tide rows dated on or before the cutoff, counted by date, whether
 * their timestamp is on that ET date, whether both premiums are zero, and
 * whether the run deletes them. One read: the table's range is 42,598 rows
 * and the answer a few hundred groups.
 */
async function readGroups(sql: Sql, lists: Lists): Promise<GroupRow[]> {
  const rows = (await withDbRetry(() =>
    sql.query(
      `SELECT d, same_day, zero, doomed, count(*)::int AS n
         FROM (
           SELECT to_char(date, 'YYYY-MM-DD') AS d,
                  ((timestamp AT TIME ZONE 'America/New_York')::date = date) AS same_day,
                  COALESCE(ncp = 0 AND npp = 0, false) AS zero,
                  NOT ${KEPT_PARAMS_SQL} AS doomed
             FROM flow_data
            WHERE ${SCOPE_SQL}
         ) t
        GROUP BY d, same_day, zero, doomed
        ORDER BY d, same_day, zero, doomed`,
      listsOf(lists),
    ),
  )) as GroupRow[];
  return rows.map((r) => ({ ...r, n: Number(r.n) }));
}

async function countDoomed(sql: Sql, lists: Lists): Promise<number> {
  const rows = (await withDbRetry(() =>
    sql.query(
      `SELECT count(*)::int AS n FROM flow_data
        WHERE ${SCOPE_SQL} AND NOT ${KEPT_PARAMS_SQL}`,
      listsOf(lists),
    ),
  )) as Array<{ n: number }>;
  return Number(rows[0]?.n ?? 0);
}

/** The database's clock, as the backup holds a time: UTC to the microsecond. */
async function databaseNow(sql: Sql): Promise<string> {
  const rows = (await withDbRetry(() =>
    sql.query(
      `SELECT to_char(now() AT TIME ZONE 'UTC', '${ISO_US}') AS started_at`,
    ),
  )) as Array<{ started_at: string }>;
  const startedAt = rows[0]?.started_at;
  if (startedAt == null) throw new Error('the database returned no clock time');
  return startedAt;
}

/** Every row the delete will remove, a page at a time by id (R5). */
async function readDoomedRows(sql: Sql, lists: Lists): Promise<BackupRow[]> {
  const out: BackupRow[] = [];
  let after = 0;
  for (;;) {
    const page = (await withDbRetry(() =>
      sql.query(
        `SELECT ${BACKUP_SELECT_SQL}
           FROM flow_data
          WHERE ${SCOPE_SQL} AND NOT ${KEPT_PARAMS_SQL} AND flow_data.id > $4::int
          ORDER BY flow_data.id
          LIMIT ${READ_PAGE}`,
        [...listsOf(lists), after],
      ),
    )) as unknown[];
    out.push(...page.map((r) => BackupRowSchema.parse(r)));
    const last = out.at(-1);
    if (page.length < READ_PAGE || last === undefined) return out;
    after = Number(last.id);
  }
}

/** A stored row, as the check reads it. */
export interface StoredRow {
  date: string;
  source: Source;
  /** The timestamp, UTC ISO with milliseconds: the same form as a key. */
  ts: string;
  /** ncp = 0 and npp = 0. */
  zero: boolean;
  /** The ET date of the timestamp. */
  etDate: string;
  /** Created before the backup's start time. */
  old: boolean;
}

/** The ETF tide rows from `since` to `until`, a window of dates at a time. */
async function readStored(
  sql: Sql,
  range: { since: string; until: string; startedAt: string },
): Promise<StoredRow[]> {
  const out: StoredRow[] = [];
  let from = range.since;
  while (from <= range.until) {
    const windowEnd = addDays(from, CHECK_WINDOW_DAYS - 1);
    const to = windowEnd < range.until ? windowEnd : range.until;
    const rows = (await withDbRetry(() =>
      sql.query(
        `SELECT to_char(date, 'YYYY-MM-DD') AS date, source,
                to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ts,
                COALESCE(ncp = 0 AND npp = 0, false) AS zero,
                to_char(timestamp AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') AS et_date,
                (created_at < $3::timestamptz) AS old
           FROM flow_data
          WHERE source IN (${SOURCE_LIST})
            AND date >= $1::date AND date <= $2::date
          ORDER BY date, source, timestamp`,
        [from, to, range.startedAt],
      ),
    )) as Array<{
      date: string;
      source: Source;
      ts: string;
      zero: boolean;
      et_date: string;
      old: boolean;
    }>;
    for (const r of rows) {
      out.push({
        date: r.date,
        source: r.source,
        ts: r.ts,
        zero: r.zero,
        etDate: r.et_date,
        old: r.old,
      });
    }
    from = addDays(to, 1);
  }
  return out;
}

// ── The plan ────────────────────────────────────────────────────────────────

/** The per-date counts of the groups: what is deleted, by kind, and what stays. */
export function dayCountsOf(groups: readonly GroupRow[]): DayCount[] {
  const days = new Map<string, DayCount>();
  for (const g of groups) {
    const day = days.get(g.d) ?? {
      date: g.d,
      sameDayReal: 0,
      sameDayZero: 0,
      wrongDayReal: 0,
      wrongDayZero: 0,
      kept: 0,
    };
    if (!g.doomed) day.kept += g.n;
    else if (g.same_day && !g.zero) day.sameDayReal += g.n;
    else if (g.same_day) day.sameDayZero += g.n;
    else if (!g.zero) day.wrongDayReal += g.n;
    else day.wrongDayZero += g.n;
    days.set(g.d, day);
  }
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
}

const deletedIn = (d: DayCount): number =>
  d.sameDayReal + d.sameDayZero + d.wrongDayReal + d.wrongDayZero;

export interface DryRunOptions {
  protectedFile: string;
  shortfallsFile: string;
  planOut: string;
  /** The last trading day to cover; null is yesterday (ET). */
  until: string | null;
  allowNight: boolean;
}

export interface DryRunResult {
  database: string;
  planFile: string;
  plan: PlanFile;
}

/**
 * Read the database and write the plan file. Nothing is written to the
 * database.
 */
export async function runDryRun(opts: DryRunOptions): Promise<DryRunResult> {
  const now = new Date();
  refuseWindow(now, opts.allowNight);
  const today = getETDateStr(now);
  const until = opts.until ?? addDays(today, -1);
  if (until >= today) {
    throw new Error(
      `--until ${until} is today or later: today's rows are still being written by the live cron. Nothing was read or written.`,
    );
  }
  if (until < FIRST_DATE) {
    throw new Error(
      `--until ${until} is before the first refilled day, ${FIRST_DATE}. Nothing was read or written.`,
    );
  }
  const protectedDates = readProtectedDates(opts.protectedFile);
  const shortfalls = readShortfalls(opts.shortfallsFile);
  const expected = expectedKeySets({
    since: FIRST_DATE,
    until,
    protectedDates,
    shortfalls,
  });
  requireUsableDatabase();
  const lists: Lists = {
    protectedDates,
    nextDays: protectedDates.map((date) => ({
      date,
      next: nextTradingDay(date),
    })),
  };

  const groups = await readGroups(getDb(), lists);
  // Queries on this URL have succeeded: from here its name may be printed and
  // written, and not before.
  const database = databaseOf(process.env.DATABASE_URL);
  const days = dayCountsOf(groups);
  const plan: PlanFile = {
    note: PLAN_NOTE,
    createdAt: now.toISOString(),
    database,
    cutoff: CUTOFF_DATE,
    since: FIRST_DATE,
    until,
    total: days.reduce((sum, d) => sum + deletedIn(d), 0),
    kept: days.reduce((sum, d) => sum + d.kept, 0),
    protectedDates,
    nextDays: lists.nextDays,
    shortfalls,
    expected,
    days,
  };
  const planFile = writeNewFileAt(opts.planOut, plan);
  return { database, planFile, plan };
}

// ── Apply ───────────────────────────────────────────────────────────────────

export interface ApplyOptions {
  planFile: string;
  backupOut: string;
  allowNight: boolean;
}

export interface ApplyResult {
  database: string;
  planned: number;
  deleted: number;
  backupFile: string;
  /** The database's `now()` before the delete: the backup's apply time. */
  startedAt: string;
}

/**
 * What to tell the owner when the delete's transaction threw. An error over
 * HTTP does not say whether the server committed first (a connection lost
 * after the commit reads the same as a rollback), so the table is counted
 * again: the plan's total rows still there means the delete rolled back, none
 * means it committed, anything else (or a count that fails) is not known. The
 * backup is never called unused: after a commit it is the only copy.
 */
async function applyFailureText(
  sql: Sql,
  lists: Lists,
  total: number,
  backupFile: string,
  why: string,
): Promise<string> {
  let left: number | null = null;
  let recountError = '';
  try {
    left = await countDoomed(sql, lists);
  } catch (err) {
    recountError = err instanceof Error ? err.message : String(err);
  }
  if (left === total) {
    return `${why}. The delete rolled back: the database still holds all ${total} rows it was to delete. The backup ${backupFile} holds the rows read just before the delete; keep it until a new dry run counts the same ${total}, and pass a new --backup-out to run again (an existing file is never overwritten).`;
  }
  if (left === 0) {
    return `${why}. The delete COMMITTED: the database now holds none of the ${total} rows it was to delete. ${backupFile} is the only backup of those rows: keep it, and use it for --check and --undo-file.`;
  }
  const seen =
    left === null
      ? `counting the rows again failed (${recountError})`
      : `the database now holds ${left} rows to delete, and the plan counted ${total}`;
  return `${why}. The state is unknown: ${seen}. Run a dry run before anything else, and keep ${backupFile}: it may be the only backup of the rows.`;
}

/**
 * Delete what the plan says, after a backup. Refuses a plan for another
 * database and a fresh count that is not the plan's. The delete is one
 * transaction that rolls back unless it deletes exactly the backed-up rows.
 */
export async function runApply(opts: ApplyOptions): Promise<ApplyResult> {
  refuseWindow(new Date(), opts.allowNight);
  const planPath = resolve(opts.planFile);
  const plan = readFileAs(planPath, PlanSchema, 'dry-run plan');
  requireSameDatabase(planPath, plan.database);
  const lists: Lists = {
    protectedDates: plan.protectedDates,
    nextDays: plan.nextDays,
  };

  const sql = getDb();
  const fresh = await countDoomed(sql, lists);
  const database = databaseOf(process.env.DATABASE_URL);
  if (fresh !== plan.total) {
    throw new Error(
      `${planPath} plans ${plan.total} rows to delete and the database holds ${fresh} now. Nothing was written. Dry-run again.`,
    );
  }
  const startedAt = await databaseNow(sql);
  const rows = await readDoomedRows(sql, lists);
  if (rows.length !== plan.total) {
    throw new Error(
      `The read of the rows to back up found ${rows.length}, not the plan's ${plan.total}. Nothing was written. Dry-run again.`,
    );
  }
  const backupFile = writeNewFileAt(opts.backupOut, {
    note: BACKUP_NOTE,
    database,
    startedAt,
    cutoff: CUTOFF_DATE,
    total: plan.total,
    rows,
  } satisfies z.infer<typeof BackupSchema>);
  const block = deleteBlock(
    lists,
    rows.map((r) => r.id),
  );
  try {
    await sql.transaction((txn) => [txn.query(block, [])]);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(
      await applyFailureText(sql, lists, plan.total, backupFile, why),
      { cause: err },
    );
  }
  return {
    database,
    planned: plan.total,
    deleted: plan.total,
    backupFile,
    startedAt,
  };
}

// ── Undo ────────────────────────────────────────────────────────────────────

export interface UndoOptions {
  file: string;
  apply: boolean;
  allowNight: boolean;
}

export interface UndoResult {
  apply: boolean;
  /** Rows the backup holds. */
  rows: number;
  /** The refill's rows deleted first. */
  deletedRefill: number;
  restored: number;
  /** The database the backup was written for, as the file recorded it. */
  database: string;
}

/** The restore's parameters: one text array a column. */
function columnArrays(rows: readonly BackupRow[]): Array<Array<string | null>> {
  return BACKUP_COLUMNS.map((column) => rows.map((r) => r[column]));
}

/**
 * Put the table back as it was before the apply, in one transaction: delete
 * the rows created after the backup's start (the refill), then insert the
 * backup's rows with their own id and created_at. A partial restore beside
 * refilled rows would mix the two label conventions. Without `apply` it only
 * counts what the file holds.
 */
export async function runUndo(opts: UndoOptions): Promise<UndoResult> {
  refuseWindow(new Date(), opts.allowNight);
  const backup = readFileAs(opts.file, BackupSchema, 'backup');
  requireSameDatabase(opts.file, backup.database);
  const base = {
    apply: opts.apply,
    rows: backup.rows.length,
    database: backup.database,
  };
  if (!opts.apply) return { ...base, deletedRefill: 0, restored: 0 };

  const chunks: BackupRow[][] = [];
  for (let i = 0; i < backup.rows.length; i += WRITE_CHUNK) {
    chunks.push(backup.rows.slice(i, i + WRITE_CHUNK));
  }
  let results: Array<Array<{ n: number }>>;
  try {
    results = (await getDb().transaction((txn) => [
      txn.query(DELETE_REFILL_SQL, [backup.startedAt]),
      ...chunks.map((chunk) => txn.query(RESTORE_SQL, columnArrays(chunk))),
    ])) as unknown as Array<Array<{ n: number }>>;
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${why}. The undo did not report success, and the state is unknown: it is one transaction, but a connection lost after the server commits reads the same as a rollback. Run --check or a dry run before anything else, and keep the backup ${opts.file}. If this was a second undo, the rows are already back and nothing changed.`,
      { cause: err },
    );
  }
  const [deleted, ...inserted] = results;
  return {
    ...base,
    deletedRefill: Number(deleted?.[0]?.n ?? 0),
    restored: inserted.reduce((sum, r) => sum + Number(r[0]?.n ?? 0), 0),
  };
}

// ── Check ───────────────────────────────────────────────────────────────────

export interface CheckOptions {
  planFile: string;
  backupFile: string;
  allowNight: boolean;
}

export interface CheckResult {
  database: string;
  /** Trading days compared against an expected key set. */
  daysChecked: number;
  rowsRead: number;
  failures: string[];
}

/** At most LISTED items, and the count of the rest. */
function listed(items: readonly string[]): string {
  const head = items.slice(0, LISTED).join(', ');
  return items.length > LISTED
    ? `${head}, and ${items.length - LISTED} more`
    : head;
}

/**
 * The failures of the refilled table, one line each, from the rows read.
 * Pure. A row is exempt when it is a protected row: dated on a protected date,
 * or dated on the trading day after one with a timestamp on that protected
 * date (the kept wrong-day copy). Every other row must be a key of its day's
 * expected set, and none may be all-zero, wrong-day, or older than the
 * backup's start time (when dated on or before the cutoff).
 */
export function checkRows(
  plan: Pick<PlanFile, 'protectedDates' | 'nextDays' | 'expected' | 'cutoff'>,
  rows: readonly StoredRow[],
): string[] {
  const protectedDates = new Set(plan.protectedDates);
  const keptDayOf = new Map(plan.nextDays.map((n) => [n.next, n.date]));
  const live = rows.filter(
    (r) => !protectedDates.has(r.date) && keptDayOf.get(r.date) !== r.etDate,
  );
  const byDaySource = new Map<string, StoredRow[]>();
  for (const r of live) {
    const key = `${r.date} ${r.source}`;
    const group = byDaySource.get(key) ?? [];
    group.push(r);
    byDaySource.set(key, group);
  }
  const days = new Set([
    ...Object.keys(plan.expected),
    ...live.map((r) => r.date),
  ]);

  const failures: string[] = [];
  for (const date of [...days].sort()) {
    for (const source of SOURCES) {
      const mine = byDaySource.get(`${date} ${source}`) ?? [];
      const want = plan.expected[date]?.[source] ?? [];
      const have = new Set(mine.map((r) => r.ts));
      const wantSet = new Set(want);
      const missing = want.filter((k) => !have.has(k));
      const extra = [...have].filter((k) => !wantSet.has(k)).sort();
      const at = `${date} ${source}`;
      if (missing.length > 0) {
        failures.push(
          `${at}: missing ${missing.length} of ${want.length} keys: ${listed(missing)}`,
        );
      }
      if (extra.length > 0) {
        failures.push(
          `${at}: ${extra.length} keys that are not expected: ${listed(extra)}`,
        );
      }
      const zero = mine.filter((r) => r.zero);
      if (zero.length > 0) {
        failures.push(
          `${at}: ${zero.length} all-zero rows: ${listed(zero.map((r) => r.ts))}`,
        );
      }
      const wrongDay = mine.filter((r) => r.etDate !== r.date);
      if (wrongDay.length > 0) {
        const shown = wrongDay.map((r) => `${r.ts} (ET ${r.etDate})`);
        failures.push(
          `${at}: ${wrongDay.length} wrong-day rows, timestamped on another ET date: ${listed(shown)}`,
        );
      }
      const old = mine.filter((r) => r.old && r.date <= plan.cutoff);
      if (old.length > 0) {
        failures.push(
          `${at}: ${old.length} rows created before the apply time, so not refilled: ${listed(old.map((r) => r.ts))}`,
        );
      }
    }
  }
  return failures;
}

/**
 * Check the refilled table against the plan: for every trading day from the
 * plan's first day to its `until` and both sources, the keys, no zero row, no
 * wrong-day row, and no row left from before the apply. A plan whose `until`
 * is before the cutoff fails too, naming the days after it that the delete
 * covered and the check never read. Reads only.
 */
export async function runCheck(opts: CheckOptions): Promise<CheckResult> {
  refuseWindow(new Date(), opts.allowNight);
  const planPath = resolve(opts.planFile);
  const plan = readFileAs(planPath, PlanSchema, 'dry-run plan');
  requireSameDatabase(planPath, plan.database);
  const backup = readFileAs(opts.backupFile, BackupSchema, 'backup');
  requireSameDatabase(opts.backupFile, backup.database);

  const rows = await readStored(getDb(), {
    since: plan.since,
    until: plan.until,
    startedAt: backup.startedAt,
  });
  const failures = checkRows(plan, rows);
  // The delete covers every day through the cutoff; a plan that stops earlier
  // never reads the days in between, so a clean answer would say nothing of them.
  if (plan.until < plan.cutoff) {
    failures.push(
      `${addDays(plan.until, 1)} to ${plan.cutoff} is not checked: the plan's days end at ${plan.until}, and the delete covered every day through ${plan.cutoff}. Dry-run again with --until on or after ${plan.cutoff} (it only reads) and run --check with that plan and the same backup.`,
    );
  }
  return {
    database: databaseOf(process.env.DATABASE_URL),
    daysChecked: Object.keys(plan.expected).length,
    rowsRead: rows.length,
    failures,
  };
}

/** 1 when the check found any failure, else 0. */
export function exitCodeOfCheck(result: CheckResult): 0 | 1 {
  return result.failures.length > 0 ? 1 : 0;
}

// ── Arguments ───────────────────────────────────────────────────────────────

export interface CliArgs {
  protectedFile: string | null;
  shortfallsFile: string | null;
  planOut: string | null;
  until: string | null;
  apply: boolean;
  planFile: string | null;
  backupOut: string | null;
  undoFile: string | null;
  check: boolean;
  backupFile: string | null;
  allowNight: boolean;
  envFile: string | null;
  help: boolean;
}

export type Mode = 'dry-run' | 'apply' | 'undo' | 'check';

/** The flags that take a file path (or any text), and the field each sets. */
type TextField =
  | 'protectedFile'
  | 'shortfallsFile'
  | 'planOut'
  | 'planFile'
  | 'backupOut'
  | 'undoFile'
  | 'backupFile'
  | 'envFile';

export const USAGE = `Usage: npx tsx scripts/repair-etf-tide.ts --protected <file> --shortfalls <file> --plan-out <new file> [--until D]
       npx tsx scripts/repair-etf-tide.ts --apply --plan <dry-run file> --backup-out <new file>
       npx tsx scripts/repair-etf-tide.ts --undo-file <backup> [--apply]
       npx tsx scripts/repair-etf-tide.ts --check --plan <dry-run file> --backup <backup>

Deletes every spy_etf_tide / qqq_etf_tide row of flow_data dated on or before
${CUTOFF_DATE} (they hold window-START labels and, from 04-02, a zero grid) so
scripts/backfill-etf-tide.mjs can refill them under window-END labels. It never
calls UW and never refills.

Protected dates keep their rows: every row dated that day, and the wrong-day
rows dated on the next trading day (rows whose timestamp is on the protected
date). Protection is per date, for both tickers.

Modes:
  dry run   reads the database DATABASE_URL points at (production, in
            .env.local) and writes nothing to it. It counts the rows to delete by
            date and kind and writes the plan file: the database (host/name), the
            total, the protected dates and their next days, the shortfalls, and
            the expected key set of every trading day from ${FIRST_DATE} to --until
            (default yesterday ET).
  --apply   refuses a plan written for another database or a fresh count that
            differs from the plan's total. Writes the backup (every column of
            every row to delete; an existing file is never overwritten), then
            deletes in one transaction that rolls back unless it deletes exactly
            the backed-up rows (their count and their ids). If the transaction
            throws, it counts again and says whether the delete rolled back,
            committed or is unknown.
  --undo-file  with --apply, in one transaction: deletes every ETF tide row dated
            on or before ${CUTOFF_DATE} created after the backup's start (the
            refill) and restores the backup's rows exactly. Without --apply it
            only counts.
  --check   compares the refilled table with the plan: the stored keys equal the
            expected set, no all-zero row, no wrong-day row, no row left from
            before the apply. Protected rows are exempt. Exits 1 on any failure,
            including a plan whose --until is before ${CUTOFF_DATE}.

Runs only when the crons and Neon are quiet: it refuses 08:15-15:30 CT on a
weekday and 18:00-05:00 CT, unless --allow-night is given.

Options:
  --protected <f>    JSON array of { "date": "YYYY-MM-DD" } (other fields ignored)
  --shortfalls <f>   JSON { "<date>": { "<source>": ["<END-label ISO>"] } }
  --plan-out <f>     where the dry run writes the plan (never overwrites)
  --until <D>        last trading day to cover, YYYY-MM-DD (before today ET)
  --plan <f>         a plan file, for --apply or --check
  --apply            write: with --plan and --backup-out, or with --undo-file
  --backup-out <f>   where --apply writes the backup (never overwrites)
  --undo-file <f>    restore a backup
  --check            verify the refilled table; needs --plan and --backup
  --backup <f>       the backup --check takes the apply time from
  --allow-night      run 18:00-05:00 CT too. For an owner-approved overnight run
                     only: it wakes Neon on purpose (approved once, 2026-12-16)
  --env-file <path>  .env.local to load (default: the nearest one up the tree)
  --help, -h         print this and exit`;

/** The flags each mode needs and refuses, by field. */
const MODE_RULES: Record<
  Mode,
  { needs: Array<keyof CliArgs>; refuses: Array<keyof CliArgs> }
> = {
  'dry-run': {
    needs: ['protectedFile', 'shortfallsFile', 'planOut'],
    refuses: ['planFile', 'backupOut', 'backupFile'],
  },
  apply: {
    needs: ['planFile', 'backupOut'],
    refuses: [
      'protectedFile',
      'shortfallsFile',
      'planOut',
      'until',
      'backupFile',
    ],
  },
  undo: {
    needs: ['undoFile'],
    refuses: [
      'protectedFile',
      'shortfallsFile',
      'planOut',
      'until',
      'planFile',
      'backupOut',
      'backupFile',
    ],
  },
  check: {
    needs: ['planFile', 'backupFile'],
    refuses: [
      'protectedFile',
      'shortfallsFile',
      'planOut',
      'until',
      'backupOut',
      'undoFile',
      'apply',
    ],
  },
};

const FLAG_OF: Partial<Record<keyof CliArgs, string>> = {
  protectedFile: '--protected',
  shortfallsFile: '--shortfalls',
  planOut: '--plan-out',
  until: '--until',
  apply: '--apply',
  planFile: '--plan',
  backupOut: '--backup-out',
  undoFile: '--undo-file',
  backupFile: '--backup',
};

export function modeOf(args: CliArgs): Mode {
  if (args.check) return 'check';
  if (args.undoFile != null) return 'undo';
  return args.apply ? 'apply' : 'dry-run';
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    protectedFile: null,
    shortfallsFile: null,
    planOut: null,
    until: null,
    apply: false,
    planFile: null,
    backupOut: null,
    undoFile: null,
    check: false,
    backupFile: null,
    allowNight: false,
    envFile: null,
    help: false,
  };
  const textFlags: Record<string, TextField> = {
    '--protected': 'protectedFile',
    '--shortfalls': 'shortfallsFile',
    '--plan-out': 'planOut',
    '--plan': 'planFile',
    '--backup-out': 'backupOut',
    '--undo-file': 'undoFile',
    '--backup': 'backupFile',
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
    } else if (flag === '--until') {
      args.until = checkDate(flag, next);
      i += 1;
    } else if (flag === '--apply') args.apply = true;
    else if (flag === '--check') args.check = true;
    else if (flag === '--allow-night') args.allowNight = true;
    else if (flag === '--help' || flag === '-h') args.help = true;
    else throw new Error(`unknown argument ${flag}. Try --help.`);
  }
  if (args.help) return args;

  if (args.check && args.undoFile != null) {
    throw new Error('--check and --undo-file contradict each other');
  }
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

export function formatDryRun(result: DryRunResult): string {
  const { plan } = result;
  const sum = (pick: (d: DayCount) => number): number =>
    plan.days.reduce((total, d) => total + pick(d), 0);
  const lines = [
    `Rows to delete: ${plan.total} of ${plan.total + plan.kept} ETF tide rows dated on or before ${plan.cutoff} (${plan.kept} kept)`,
    `  same-day, real:   ${sum((d) => d.sameDayReal)}`,
    `  same-day, zero:   ${sum((d) => d.sameDayZero)}`,
    `  wrong-day, real:  ${sum((d) => d.wrongDayReal)}`,
    `  wrong-day, zero:  ${sum((d) => d.wrongDayZero)}`,
    `Dates with rows: ${plan.days.length} (per date and kind: see the plan file)`,
    `Protected dates (${plan.protectedDates.length}): ${listed(plan.protectedDates) || 'none'}`,
    `  next trading days, whose wrong-day rows are kept: ${listed(plan.nextDays.map((n) => n.next)) || 'none'}`,
  ];
  const shortfalls = Object.values(plan.shortfalls).reduce(
    (total, bySource) =>
      total + SOURCES.reduce((sub, s) => sub + (bySource[s]?.length ?? 0), 0),
    0,
  );
  const keys = Object.values(plan.expected).reduce(
    (total, bySource) =>
      total + SOURCES.reduce((sub, s) => sub + bySource[s].length, 0),
    0,
  );
  lines.push(
    `Shortfalls: ${shortfalls} buckets on ${Object.keys(plan.shortfalls).length} dates`,
    `Expected keys: ${keys} over ${Object.keys(plan.expected).length} trading days, ${plan.since} to ${plan.until}`,
    `Plan file: ${result.planFile}`,
  );
  return lines.join('\n');
}

export function formatApply(result: ApplyResult): string {
  return [
    `Deleted ${result.deleted} of ${result.planned} planned rows, in one transaction.`,
    `Backup: ${result.backupFile} (apply started ${result.startedAt})`,
  ].join('\n');
}

export function formatUndo(result: UndoResult): string {
  if (!result.apply) {
    return `The backup holds ${result.rows} rows. Add --apply to delete the refill's rows and restore them.`;
  }
  return `Deleted ${result.deletedRefill} refilled rows and restored ${result.restored} of ${result.rows} rows, in one transaction.`;
}

export function formatCheck(result: CheckResult): string {
  const head = `Checked ${result.daysChecked} trading days (${result.rowsRead} rows read).`;
  if (result.failures.length === 0)
    return `${head} Every day holds exactly its expected keys.`;
  return [
    head,
    `${result.failures.length} failures:`,
    ...result.failures.map((f) => `  ${f}`),
  ].join('\n');
}
