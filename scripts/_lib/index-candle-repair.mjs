/**
 * The logic of scripts/repair-index-candle-placeholders.mjs: replace the
 * placeholder SPX and NDX one-minute rows in index_candles_1m with rows built
 * the owner-approved way (UW's SPY or QQQ final bar times that day's Schwab
 * daily-close ratio), one date and one symbol at a time, with a backup and an
 * undo. The CLI is arguments, guards and wiring; the decisions are in this
 * module, index-candle-refit.mjs (the refit) and index-candle-backup.mjs (the
 * backup, the manifest and the undo).
 * Spec: docs/superpowers/specs/2026-11-24-spx-candle-placeholder-repair.md
 * (Findings and Decision 2).
 *
 * What is a placeholder:
 *   - SPX: SPY x 10.0000 on 2026-02-25 -> 04-10, written before 2026-04-11
 *     (the old backfill, then the live cron until its fix). On 04-10 the real
 *     bars start at 17:11Z, so only the timestamp clause tells them apart.
 *   - NDX: QQQ x 48 on 2026-03-23 -> 05-01, all from one batch written
 *     2026-05-03 23:21-23:36 UTC.
 *   The created_at cuts are what make a re-run safe: a repaired row is written
 *   after them, so it is never selected again. An undo restores the old
 *   created_at, so a later repair selects those rows again.
 *
 * One date, one transaction:
 *   prepareDay   fetch, map and check the day. No writes.
 *   repairDay    read the day's rows, back up the ones the predicate selects
 *                (JSONL, every column as text), write the manifest, then in one
 *                sql.transaction delete those rows and insert the mapped ones.
 *   undoRepair   (index-candle-backup.mjs) one transaction: remove what the run
 *                inserted and put the backed-up rows back with their own id
 *                and created_at.
 *
 * The refit (spec decision 9) is index-candle-refit.mjs.
 *
 * SQL is tagged templates only: sql.transaction takes lazy statements, and
 * only a tagged template is lazy on both neon and the pglite test client.
 * Inserts are unnest batches of at most WRITE_BATCH (500) rows (R5).
 */

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { cashSessionMinutes } from '../../src/data/marketHours.ts';
import {
  DayFailure,
  WRITE_BATCH,
  chunk,
  classifyFailure,
  marketHoursRefusal,
  retryTransientDb,
  tradingDaysInRange,
} from './backfill-cli.mjs';
import {
  DROPPED_BAR_REASONS,
  INDEXES,
  UW_CANDLE_LIMIT,
  fetchUwCandles,
  ratioFor,
  toIndexRows,
} from './candles-backfill.mjs';
import {
  CANDLE_BACKUP_ROWS,
  ISO_DATE,
  MANIFEST_VERSION,
  SYMBOLS,
  backupRowOf,
  column,
  deleteByIdStatement,
  stampOf,
  writeBackup,
} from './index-candle-backup.mjs';
import { schwabCronsBusyRefusal } from './schwab-local.mjs';

// ── The lists ──────────────────────────────────────────────

/**
 * Spec decision 2: exact dates, never a range that touches another day. The
 * trading days come from src/data/marketHours.ts (Good Friday 2026-04-03 is
 * not one). The test pins the counts and the ends. `summer` (decision 9) is the
 * 2026-11-06 backfill's days: it is refit-only.
 */
const LIST_RANGES = {
  'spx-repair': [['2026-02-25', '2026-04-10']],
  'ndx-repair': [['2026-03-23', '2026-05-01']],
  'ndx-fill': [['2026-02-25', '2026-03-20']],
  gap: [
    ['2026-09-21', '2026-09-30'],
    ['2026-10-08', '2026-10-15'],
  ],
  summer: [['2026-07-22', '2026-09-04']],
};

export const REPAIR_LISTS = Object.freeze(
  Object.fromEntries(
    Object.entries(LIST_RANGES).map(([name, ranges]) => [
      name,
      Object.freeze(
        ranges.flatMap(([from, to]) => tradingDaysInRange(from, to)),
      ),
    ]),
  ),
);

/** Which symbols each list is for. */
export const LIST_SYMBOLS = Object.freeze({
  'spx-repair': Object.freeze(['SPX']),
  'ndx-repair': Object.freeze(['NDX']),
  'ndx-fill': Object.freeze(['NDX']),
  gap: Object.freeze(['SPX', 'NDX']),
  summer: Object.freeze(['SPX', 'NDX']),
});

/**
 * The lists only a refit may use: their rows come from the 11-06 backfill, not
 * from a placeholder the repair's delete predicate describes.
 */
const REFIT_ONLY_LISTS = new Set(['summer']);

/** Maps, so a list name like "constructor" is not found on a prototype. */
export const LIST_DATES = new Map(Object.entries(REPAIR_LISTS));
const LIST_SYMBOL_MAP = new Map(Object.entries(LIST_SYMBOLS));
const REPAIR_DATES = {
  SPX: new Set(REPAIR_LISTS['spx-repair']),
  NDX: new Set(REPAIR_LISTS['ndx-repair']),
};

// ── The delete predicate ───────────────────────────────────

/** SPX rows written before this are the placeholders (UTC midnight, 04-11). */
const SPX_CREATED_BEFORE = '2026-04-11T00:00:00Z';
/** On this date the live cron's fix landed mid-day... */
const SPX_CUT_DATE = '2026-04-10';
/** ...and its first real bar is the 13:11 ET one. Earlier rows are placeholders. */
const SPX_CUT_TIMESTAMP = '2026-04-10T17:11:00Z';
/** The one NDX batch: every row written in this window is a x48 placeholder. */
const NDX_BATCH_FROM = '2026-05-03T23:00:00Z';
const NDX_BATCH_THROUGH = '2026-05-03T23:59:59Z';

/**
 * What a repair of `symbol` on `date` may delete: `{ kind: 'repair', ... }`
 * with the bounds of the predicate, or `{ kind: 'fill' }` for a date the
 * symbol has no placeholder on (a fill or gap date: insert only). The bounds
 * are bound parameters of one tagged template (readDay), never spliced text:
 *   createdFrom      created_at >= (inclusive)
 *   createdThrough   created_at <= (inclusive)
 *   createdBefore    created_at <  (exclusive)
 *   timestampBefore  timestamp  <  (exclusive)
 * A null bound does not apply. Every repair selection has a created_at upper
 * bound, so a row written after the cut is never selected.
 */
export function deleteSelection(symbol, date) {
  if (!SYMBOLS.includes(symbol)) {
    throw new RangeError(`no repair for symbol ${symbol}`);
  }
  if (!REPAIR_DATES[symbol].has(date)) return { kind: 'fill' };
  if (symbol === 'SPX') {
    return {
      kind: 'repair',
      createdFrom: null,
      createdThrough: null,
      createdBefore: SPX_CREATED_BEFORE,
      timestampBefore: date === SPX_CUT_DATE ? SPX_CUT_TIMESTAMP : null,
    };
  }
  return {
    kind: 'repair',
    createdFrom: NDX_BATCH_FROM,
    createdThrough: NDX_BATCH_THROUGH,
    createdBefore: null,
    timestampBefore: null,
  };
}

// ── The day check ──────────────────────────────────────────

/** Points the last regular close may sit from its reference (spec Thresholds). */
const CLOSE_TOLERANCE = { SPX: 4, NDX: 15 };

function finiteOrNull(value) {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function fail(reason) {
  return { ok: false, reason };
}

/** Two decimals, no float noise, for a message. */
function pts(value) {
  return String(Number(value.toFixed(2)));
}

/**
 * The check a mapped day must pass before anything is written: the regular
 * bars number exactly cashSessionMinutes(date), and the last regular close is
 * within 4 pt of outcomes.settlement (SPX) or 15 pt of the Schwab $NDX daily
 * close (NDX). `rows` are toIndexRows' rows; `settlement` and `ndxClose` are
 * numbers or null. `{ ok: true }` or `{ ok: false, reason }`.
 *
 * A `fitted` day (spec decision 9) keeps the count check only: the closes are
 * auction prices the last regular bar often misses, so neither close check
 * applies, and no reference is read or needed.
 */
export function checkMappedDay({
  symbol,
  date,
  rows,
  settlement,
  ndxClose,
  fitted = false,
}) {
  const tolerance = CLOSE_TOLERANCE[symbol];
  if (tolerance == null) throw new RangeError(`no day check for ${symbol}`);
  const regular = rows.filter((r) => r.market_time === 'r');
  const expected = cashSessionMinutes(date);
  if (regular.length === 0 || regular.length !== expected) {
    return fail(
      `${regular.length} regular bars, expected ${expected} for ${date}`,
    );
  }
  if (fitted) return { ok: true };
  const reference = finiteOrNull(symbol === 'SPX' ? settlement : ndxClose);
  const referenceName =
    symbol === 'SPX' ? 'outcomes.settlement' : 'the Schwab $NDX daily close';
  if (reference == null) return fail(`no ${referenceName} for ${date}`);
  const last = regular.reduce((a, b) =>
    Date.parse(b.timestamp) > Date.parse(a.timestamp) ? b : a,
  );
  const distance = Math.abs(Number(last.close) - reference);
  if (distance > tolerance) {
    return fail(
      `the last regular close ${pts(Number(last.close))} is ${pts(distance)} pt ` +
        `from ${referenceName} ${pts(reference)} (limit ${tolerance} pt)`,
    );
  }
  return { ok: true };
}

// ── Reading ────────────────────────────────────────────────

/** outcomes.settlement for `date` as a number, or null when there is no row. */
async function readSettlement(sql, date) {
  const rows = await retryTransientDb(
    () => sql`
      SELECT settlement::float8 AS settlement
      FROM outcomes
      WHERE date = ${date}::date`,
  );
  return finiteOrNull(rows[0]?.settlement);
}

export function skip(kind, reason) {
  return { ok: false, kind, reason };
}

/**
 * The day's Schwab ratio, `{ basis }` (ratioFor's answer), or the `{ skip }` a
 * date with no Schwab close gives. Anything else thrown is not a skipped day.
 */
export function ratioOrSkip(closes, symbol, date) {
  try {
    return { basis: ratioFor(closes, symbol, date) };
  } catch (err) {
    if (err instanceof DayFailure) return { skip: skip(err.kind, err.message) };
    throw err;
  }
}

/**
 * UW's bars of `etf` on `date`, `{ bars }`, or the `{ skip }` for a UW error
 * (its kind kept), an empty answer, or one at UW's row cap (a day that may be
 * cut short). prepareDay and prepareRefitDay both ask this way.
 */
export async function fetchDayBars({ etf, date, uwKey, waitForSlot }) {
  const answer = await fetchUwCandles(uwKey, etf, date, waitForSlot);
  if (answer.kind === 'error') {
    const { kind, detail } = classifyFailure(answer);
    return {
      skip: skip(
        kind,
        `UW ${etf} bars for ${date}: ${answer.status} ${detail}`,
      ),
    };
  }
  if (answer.kind === 'empty') {
    return { skip: skip('other', `UW has no ${etf} bars for ${date}`) };
  }
  if (answer.rows.length >= UW_CANDLE_LIMIT) {
    return {
      skip: skip(
        'other',
        `UW returned ${answer.rows.length} ${etf} bars for ${date}, its ` +
          `${UW_CANDLE_LIMIT}-row cap: the day may be cut short`,
      ),
    };
  }
  return { bars: answer.rows };
}

/**
 * Fetch, map and check one day, writing nothing:
 *   { ok: true, rows, ratio, dropped } | { ok: false, reason, kind }
 * `rows` are index_candles_1m rows (toIndexRows), `ratio` the Schwab
 * index-over-ETF close ratio, `dropped` the bars toIndexRows left out (see
 * DROPPED_BAR_REASONS), `kind` the failure kind of backfill-cli's
 * classifyFailure. Not ok, with the reason, for: no ratio (no Schwab close for
 * the date, or the Schwab call failed), a UW error, an empty answer, an answer
 * at UW's row cap, or a failed checkMappedDay. A database error is not a
 * skipped day: it throws.
 */
export async function prepareDay(
  sql,
  { symbol, date, closes, uwKey, waitForSlot },
) {
  const { etf } = INDEXES.find((i) => i.symbol === symbol) ?? {};
  if (etf == null) throw new RangeError(`no repair for symbol ${symbol}`);

  // The ratio first: with none there is nothing to build, so UW is not asked.
  const priced = ratioOrSkip(closes, symbol, date);
  if (priced.skip) return priced.skip;
  const { basis } = priced;

  const fetched = await fetchDayBars({ etf, date, uwKey, waitForSlot });
  if (fetched.skip) return fetched.skip;

  const { rows, dropped } = toIndexRows(
    symbol,
    date,
    fetched.bars,
    basis.ratio,
  );
  const check = checkMappedDay({
    symbol,
    date,
    rows,
    settlement: symbol === 'SPX' ? await readSettlement(sql, date) : null,
    ndxClose: symbol === 'NDX' ? basis.indexClose : null,
  });
  if (!check.ok) return skip('other', `${check.reason}${droppedNote(dropped)}`);
  return { ok: true, rows, ratio: basis.ratio, dropped };
}

/** What to add to a failed day's reason when bars were left out (DROPPED_BAR_REASONS). */
export function droppedNote(dropped) {
  if (dropped <= 0) return '';
  return ` (${dropped} ${dropped === 1 ? 'bar' : 'bars'} left out: ${DROPPED_BAR_REASONS})`;
}

/**
 * Every stored row of `symbol` on `date`, every column as text (what a backup
 * keeps, so a restore is exact to the microsecond whatever the session time
 * zone: a timestamptz renders with its offset), plus `epoch_ms` to match
 * minutes and `selected`, whether the delete predicate takes the row. One
 * statement, so the selection and the kept rows come from one snapshot.
 * `selection` is deleteSelection's, or `{ kind: 'ids', ids }` for a refit,
 * which selects exactly those rows, or any other kind to select none (a
 * read-only look at the day). ORDER BY names the table: a bare `timestamp`
 * would sort by the text alias.
 */
export function readDay(sql, symbol, date, selection) {
  const bound = {
    createdFrom: null,
    createdThrough: null,
    createdBefore: null,
    timestampBefore: null,
    ids: [],
    ...selection,
  };
  return retryTransientDb(
    () => sql`
      SELECT id::text AS id, symbol, date::text AS date,
             timestamp::text AS timestamp, open::text AS open,
             high::text AS high, low::text AS low, close::text AS close,
             volume::text AS volume, market_time,
             spx_schwab_price::text AS spx_schwab_price,
             ndx_schwab_price::text AS ndx_schwab_price,
             created_at::text AS created_at,
             (extract(epoch FROM timestamp) * 1000)::bigint::text AS epoch_ms,
             (
               (
                 ${selection.kind}::text = 'repair'
                 AND (${bound.createdFrom}::timestamptz IS NULL
                      OR created_at >= ${bound.createdFrom}::timestamptz)
                 AND (${bound.createdThrough}::timestamptz IS NULL
                      OR created_at <= ${bound.createdThrough}::timestamptz)
                 AND (${bound.createdBefore}::timestamptz IS NULL
                      OR created_at < ${bound.createdBefore}::timestamptz)
                 AND (${bound.timestampBefore}::timestamptz IS NULL
                      OR timestamp < ${bound.timestampBefore}::timestamptz)
               )
               OR id = ANY(${bound.ids}::int[])
             ) AS selected
      FROM index_candles_1m
      WHERE symbol = ${symbol}
        AND date = ${date}::date
      ORDER BY index_candles_1m.timestamp`,
  );
}

/** The database's own clock, as text with its offset: the run marker. */
async function readMarker(sql) {
  const rows = await retryTransientDb(() => sql`SELECT now()::text AS marker`);
  return rows[0].marker;
}

// ── Statements ─────────────────────────────────────────────

/** One unnest INSERT of up to WRITE_BATCH mapped rows; the unique key skips a row already there. */
function insertStatement(sql, rows) {
  return sql`
    INSERT INTO index_candles_1m
      (symbol, date, timestamp, open, high, low, close, volume, market_time,
       spx_schwab_price, ndx_schwab_price)
    SELECT t.symbol, t.date, t.timestamp, t.open, t.high, t.low, t.close,
           t.volume, t.market_time, t.spx_schwab_price, t.ndx_schwab_price
    FROM unnest(
      ${column(rows, 'symbol')}::text[],
      ${column(rows, 'date')}::date[],
      ${column(rows, 'timestamp')}::timestamptz[],
      ${column(rows, 'open')}::numeric[],
      ${column(rows, 'high')}::numeric[],
      ${column(rows, 'low')}::numeric[],
      ${column(rows, 'close')}::numeric[],
      ${column(rows, 'volume')}::bigint[],
      ${column(rows, 'market_time')}::text[],
      ${column(rows, 'spx_schwab_price')}::numeric[],
      ${column(rows, 'ndx_schwab_price')}::numeric[]
    ) AS t(symbol, date, timestamp, open, high, low, close, volume,
           market_time, spx_schwab_price, ndx_schwab_price)
    ON CONFLICT (symbol, date, timestamp) DO NOTHING
    RETURNING id`;
}

// ── repairDay ──────────────────────────────────────────────

export function shownRatio(ratio) {
  return Number.isFinite(ratio) ? Number(ratio.toFixed(6)) : null;
}

/**
 * Why the request must not touch the table, or null. Checked before any read.
 * A refit may use every list; the plain repair not the refit-only ones.
 */
export function requestProblem({
  symbol,
  date,
  list,
  rows,
  ratio,
  backupDir,
  apply,
  refit = false,
}) {
  const symbols = LIST_SYMBOL_MAP.get(list);
  if (symbols == null) return `unknown list ${list}`;
  if (!refit && REFIT_ONLY_LISTS.has(list)) {
    return `the ${list} list is for --refit only`;
  }
  if (!symbols.includes(symbol)) return `${symbol} is not in the ${list} list`;
  if (!LIST_DATES.get(list).includes(date)) {
    return `${date} is not in the ${list} list`;
  }
  // Rows to put back are what makes the delete safe: with none, a repair
  // would remove the placeholders and leave a hole.
  if (rows.length === 0) return 'no mapped rows to insert';
  const stray = rows.find((r) => r.symbol !== symbol || r.date !== date);
  if (stray != null) {
    return `a mapped row is ${stray.symbol} ${stray.date}, not ${symbol} ${date}`;
  }
  if (!Number.isFinite(ratio) || ratio <= 0) return `bad ratio ${ratio}`;
  if (apply && typeof backupDir !== 'string') return 'no backup directory';
  return null;
}

/**
 * The first half of a write, for repairDay and refitDay: back `selected` up
 * (every column, written and read back), then write the manifest beside it
 * with `committed: false` ('wx': never over an existing file). `fields` are
 * what the manifest records between the date and the backup: the list and
 * ratio, and for a refit its kind and ratios. The table is not touched.
 */
export async function openReplacement(
  sql,
  { backupDir, symbol, date, selected, fields },
) {
  const marker = await readMarker(sql);
  const base = join(backupDir, `${symbol}-${date}-${stampOf(new Date())}`);
  const backupFile = `${base}.jsonl`;
  const manifestFile = `${base}.manifest.json`;
  const backedUp = selected.map(backupRowOf);
  await writeBackup(backupDir, backupFile, backedUp, CANDLE_BACKUP_ROWS);
  const manifest = {
    version: MANIFEST_VERSION,
    symbol,
    date,
    ...fields,
    backup: backupFile,
    backedUpIds: backedUp.map((r) => Number(r.id)),
    insertedIds: null,
    marker,
    committed: false,
  };
  await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
  });
  return { manifest, manifestFile };
}

/**
 * The second half of a write (failure ordering: see repairDay): ONE
 * transaction deletes the manifest's backed-up rows by id, when it has any,
 * and inserts `toInsert` in batches of at most WRITE_BATCH; then the manifest
 * is rewritten `committed: true` with the inserted ids. `{ deleted,
 * insertedIds }`.
 */
export async function commitReplacement(
  sql,
  { manifest, manifestFile, toInsert },
) {
  const { symbol, date } = manifest;
  const statements = [];
  if (manifest.backedUpIds.length > 0) {
    statements.push(
      deleteByIdStatement(sql, symbol, date, manifest.backedUpIds),
    );
  }
  const insertFirst = statements.length;
  for (const part of chunk(toInsert, WRITE_BATCH)) {
    statements.push(insertStatement(sql, part));
  }
  let results;
  try {
    results = await sql.transaction(statements);
  } catch (err) {
    throw new Error(
      `${symbol} ${date}: the transaction failed (${err.message}). Nothing ` +
        `changed unless the response was lost; ${manifestFile} is still ` +
        'committed: false, and --undo reads that as "ids unknown" and is safe ' +
        'either way',
      { cause: err },
    );
  }
  const deleted = insertFirst === 0 ? 0 : results[0].length;
  const insertedIds = results
    .slice(insertFirst)
    .flatMap((result) => result.map((r) => Number(r.id)));

  try {
    await writeFile(
      manifestFile,
      `${JSON.stringify({ ...manifest, insertedIds, committed: true }, null, 2)}\n`,
      'utf8',
    );
  } catch (err) {
    throw new Error(
      `${symbol} ${date}: committed (${deleted} deleted, ${insertedIds.length} ` +
        `inserted) but the manifest ${manifestFile} could not be rewritten ` +
        `(${err.message}); it still says committed: false, and --undo falls ` +
        'back to the run marker',
      { cause: err },
    );
  }
  return { deleted, insertedIds };
}

/**
 * Replace one symbol-date: read its rows, and with `apply` back up the ones
 * the delete predicate selects, write the manifest, then in ONE transaction
 * delete them and insert `rows` (the unique key skips a minute that is
 * already there). `rows` are prepareDay's, `ratio` its ratio, `list` the list
 * the date was picked from.
 *
 * Returns `{ date, symbol, ratio, deleted, inserted, uncovered }` (the ratio
 * to 6 decimals), plus `manifest` (its path) after an apply that wrote
 * anything, or `skipped: reason` when the request does not belong to its
 * list, has no rows or a bad ratio (nothing is read or written then), or when
 * the rows would leave a regular minute empty (see below; read-only so far).
 * Without `apply` it only reads: `deleted` and `inserted` are what an apply
 * would change.
 *
 * Coverage of what is deleted. The day check (prepareDay) gates the mapped
 * regular bars, but a stored row is deleted whether or not a mapped row
 * replaces it. So, before any write:
 *   - a selected regular (`market_time = 'r'`) minute with no mapped row
 *     refuses the date (`skipped: would leave N regular minutes empty`):
 *     repairDay does not trust its caller to have checked;
 *   - a selected pre- or post-market minute with no mapped row does not: the
 *     placeholder there held a wrong value anyway. It is counted in
 *     `uncovered`, in the dry run and the apply result alike.
 *
 * Failure ordering, so that nothing is lost:
 *   - the backup is written and read back before the manifest, and the
 *     manifest before the transaction: a failed write ends the run with the
 *     table untouched;
 *   - a failed transaction rolls back whole; the manifest then stays
 *     `committed: false`, which undoRepair reads as "ids unknown";
 *   - after the commit the manifest is rewritten with the inserted ids; if
 *     that write fails the error says so, and undoRepair falls back to the
 *     marker.
 * The transaction is not retried: after a lost response a retry would find
 * the first attempt's rows already there and record no inserted ids.
 */
export async function repairDay(
  sql,
  { symbol, date, list, rows, ratio, backupDir, apply },
) {
  const shown = shownRatio(ratio);
  const problem = requestProblem({
    symbol,
    date,
    list,
    rows,
    ratio,
    backupDir,
    apply,
  });
  if (problem != null) {
    return {
      date,
      symbol,
      ratio: shown,
      deleted: 0,
      inserted: 0,
      skipped: problem,
    };
  }

  const existing = await readDay(
    sql,
    symbol,
    date,
    deleteSelection(symbol, date),
  );
  const selected = existing.filter((r) => r.selected === true);
  // A minute a kept row holds is skipped by the insert: not "to insert".
  const keptMinutes = new Set(
    existing.filter((r) => r.selected !== true).map((r) => r.epoch_ms),
  );
  const toInsert = rows.filter(
    (r) => !keptMinutes.has(String(Date.parse(r.timestamp))),
  );
  // Selected minutes no mapped row replaces. Regular ones refuse the date.
  const mappedMinutes = new Set(
    rows.map((r) => String(Date.parse(r.timestamp))),
  );
  const unreplaced = selected.filter((r) => !mappedMinutes.has(r.epoch_ms));
  const regularHoles = unreplaced.filter((r) => r.market_time === 'r');
  const counts = {
    date,
    symbol,
    ratio: shown,
    uncovered: unreplaced.length - regularHoles.length,
  };
  if (regularHoles.length > 0) {
    const noun = regularHoles.length === 1 ? 'minute' : 'minutes';
    const first = new Date(Number(regularHoles[0].epoch_ms)).toISOString();
    return {
      ...counts,
      deleted: 0,
      inserted: 0,
      skipped:
        `would leave ${regularHoles.length} regular ${noun} empty ` +
        `(first ${first}): stored rows no mapped row replaces`,
    };
  }

  if (!apply) {
    return { ...counts, deleted: selected.length, inserted: toInsert.length };
  }
  if (selected.length === 0 && toInsert.length === 0) {
    return { ...counts, deleted: 0, inserted: 0 };
  }

  const opened = await openReplacement(sql, {
    backupDir,
    symbol,
    date,
    selected,
    fields: { list, ratio },
  });
  const { deleted, insertedIds } = await commitReplacement(sql, {
    ...opened,
    toInsert,
  });
  return {
    ...counts,
    deleted,
    inserted: insertedIds.length,
    manifest: opened.manifestFile,
  };
}

// ── One date, prepare then repair ──────────────────────────

/**
 * The day worker of the CLI's runDays loop: prepareDay, then repairDay. A day
 * that cannot be prepared, or that repairDay refuses, throws a DayFailure
 * (kind from the failure, `other` for a refusal), so runDays records it
 * against the date and the run ends with exit code 1. Returns the counts
 * runDays wants: `fetched` and `stored` (0 on a dry run), with `deleted`,
 * `ratio`, `dropped`, `uncovered` and `manifest`, or `wouldDelete` and
 * `wouldInsert` on a dry run. `dropped` is the UW bars left out (see
 * DROPPED_BAR_REASONS), `uncovered` the stored pre- and post-market minutes no
 * mapped row replaces; runDays prints both on the date's line.
 */
export async function processRepairDay(
  sql,
  { symbol, date, list, closes, uwKey, waitForSlot, backupDir, apply },
) {
  const day = await prepareDay(sql, {
    symbol,
    date,
    closes,
    uwKey,
    waitForSlot,
  });
  if (!day.ok) throw new DayFailure(day.kind, day.reason);
  const result = await repairDay(sql, {
    symbol,
    date,
    list,
    rows: day.rows,
    ratio: day.ratio,
    backupDir,
    apply,
  });
  if (result.skipped != null) throw new DayFailure('other', result.skipped);
  const common = {
    fetched: day.rows.length,
    ratio: result.ratio,
    dropped: day.dropped,
    uncovered: result.uncovered,
  };
  if (!apply) {
    return {
      ...common,
      stored: 0,
      wouldDelete: result.deleted,
      wouldInsert: result.inserted,
    };
  }
  return {
    ...common,
    stored: result.inserted,
    deleted: result.deleted,
    ...(result.manifest == null ? {} : { manifest: result.manifest }),
  };
}

// ── The guards ─────────────────────────────────────────────

/**
 * The refusal to print when the run may not start now, or null: the weekday
 * market-hours window (UW's concurrency cap, backfill-cli's) first, then the
 * Schwab crons' weekday window (schwab-local's). The windows and the texts are
 * theirs, with `offerFlag: false`: this CLI has no --allow-market-hours, so
 * neither text names it. `runDays` is given the same choice for its mid-run
 * `stopped:` line.
 */
export function repairGuardRefusal() {
  return (
    marketHoursRefusal({ allowMarketHours: false, offerFlag: false }) ??
    schwabCronsBusyRefusal({ offerFlag: false })
  );
}

// ── Flags ──────────────────────────────────────────────────

function isIsoDate(value) {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(value);
}

function isWord(value) {
  return typeof value === 'string' && value !== '' && !value.startsWith('--');
}

/** The flags that take a value: where it goes, how it is checked, what to say. */
const VALUE_FLAGS = new Map([
  [
    '--symbol',
    {
      key: 'symbol',
      valid: (v) => SYMBOLS.includes(v),
      message: (v) => `--symbol must be SPX or NDX, got ${v}`,
    },
  ],
  [
    '--list',
    {
      key: 'list',
      valid: isWord,
      message: () => '--list needs a list name',
    },
  ],
  [
    '--date',
    {
      key: 'date',
      valid: isIsoDate,
      message: (v) => `--date needs a YYYY-MM-DD date, got ${v}`,
    },
  ],
  [
    '--undo',
    {
      key: 'undo',
      valid: isWord,
      message: () => '--undo needs the path of a manifest',
    },
  ],
  [
    '--spots',
    {
      key: 'spots',
      valid: isWord,
      message: () => '--spots needs the folder of the price files',
    },
  ],
]);

/** The flags that take no value, and the switch each turns on. */
const SWITCH_FLAGS = new Map([
  ['--apply', 'apply'],
  ['--lottery-spots', 'lotterySpots'],
  ['--refit', 'refit'],
  ['--check', 'check'],
]);

/**
 * The list a --list or --date names for `symbol`, `{ list, dates }`, or a
 * thrown message. A refit-only list (summer) is for --refit and --check.
 */
function listFor({ symbol, list, date }, refitAllowed) {
  if (list != null) {
    const symbols = LIST_SYMBOL_MAP.get(list);
    if (symbols == null) {
      throw new Error(
        `unknown list ${list} (${[...LIST_DATES.keys()].join(', ')})`,
      );
    }
    if (!symbols.includes(symbol)) {
      throw new Error(
        `${list} is a list for ${symbols.join(' and ')}, not ${symbol}`,
      );
    }
    if (!refitAllowed && REFIT_ONLY_LISTS.has(list)) {
      throw new Error(`the ${list} list is for --refit only`);
    }
    return { list, dates: [...LIST_DATES.get(list)] };
  }
  const found = [...LIST_DATES.keys()].find(
    (name) =>
      LIST_SYMBOL_MAP.get(name).includes(symbol) &&
      LIST_DATES.get(name).includes(date),
  );
  if (found == null) throw new Error(`${date} is not in any ${symbol} list`);
  if (!refitAllowed && REFIT_ONLY_LISTS.has(found)) {
    throw new Error(
      `${date} is in the ${found} list, which is for --refit only`,
    );
  }
  return { list: found, dates: [date] };
}

/**
 * Parse the CLI flags into a plan, or throw a message naming the problem
 * (the CLI exits 2 on it). Either
 *   --symbol SPX|NDX  and one of  --list <name>  or  --date D  [--apply]
 * which returns `{ mode: 'repair', symbol, list, dates, apply }` (a --date
 * must belong to a list of that symbol; `list` is that list; the summer list
 * is refit-only), or the same with
 *   --refit --spots <folder>
 * which returns `{ mode: 'refit', symbol, list, dates, apply, spots }` (the
 * folder of price files; any list), or the same with
 *   --check  (no --apply: it writes nothing)
 * which returns `{ mode: 'check', symbol, list, dates }`, or
 *   --undo <manifest>  [--apply]
 * which returns `{ mode: 'undo', manifest, apply }`, or
 *   --lottery-spots  [--apply]
 * which returns `{ mode: 'lottery-spots', apply }` and takes no other flag
 * (scripts/_lib/lottery-spot-repair.mjs). Without --apply the modes that write
 * only report: the default is a dry run.
 */
export function parseRepairArgs(argv) {
  const got = { symbol: null, list: null, date: null, undo: null, spots: null };
  const on = { apply: false, lotterySpots: false, refit: false, check: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const switched = SWITCH_FLAGS.get(flag);
    if (switched != null) {
      on[switched] = true;
      continue;
    }
    const spec = VALUE_FLAGS.get(flag);
    if (spec == null) throw new Error(`Unknown argument: ${flag}`);
    const value = argv[++i];
    if (!spec.valid(value)) throw new Error(spec.message(value));
    if (got[spec.key] != null) throw new Error(`${flag} given twice`);
    got[spec.key] = value;
  }
  const { apply } = on;
  const modeFlag = on.refit || on.check;

  if (on.lotterySpots) {
    if (modeFlag || Object.values(got).some((value) => value != null)) {
      throw new Error('--lottery-spots takes only --apply');
    }
    return { mode: 'lottery-spots', apply };
  }
  if (got.undo != null) {
    const others = [got.symbol, got.list, got.date, got.spots];
    if (modeFlag || others.some((value) => value != null)) {
      throw new Error('--undo takes only --apply');
    }
    return { mode: 'undo', manifest: got.undo, apply };
  }
  if (on.refit && on.check) {
    throw new Error('give only one of --refit or --check');
  }
  if (got.spots != null && !on.refit) throw new Error('--spots needs --refit');
  if (on.refit && got.spots == null) {
    throw new Error('--refit needs --spots <folder> (the price files)');
  }
  if (on.check && apply) {
    throw new Error('--check writes nothing, so it takes no --apply');
  }
  if (got.symbol == null) throw new Error('--symbol is required (SPX or NDX)');
  const { symbol } = got;
  if (got.list == null && got.date == null) {
    throw new Error('one of --list or --date is required');
  }
  if (got.list != null && got.date != null) {
    throw new Error('give only one of --list or --date');
  }
  const { list, dates } = listFor(got, modeFlag);
  if (on.refit) {
    return { mode: 'refit', symbol, list, dates, apply, spots: got.spots };
  }
  if (on.check) return { mode: 'check', symbol, list, dates };
  return { mode: 'repair', symbol, list, dates, apply };
}
