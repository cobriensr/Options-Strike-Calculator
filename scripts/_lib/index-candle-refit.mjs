/**
 * The refit of the index-candle repair (index-candle-repair.mjs; spec decision
 * 9, docs/superpowers/specs/2026-11-24-spx-candle-placeholder-repair.md): the
 * logic of `--refit` and `--check` in scripts/repair-index-candle-placeholders.mjs.
 *
 * The refit replaces a repaired date's rows with rows mapped at a ratio fitted
 * to a minute price file (the tape for SPX, NDXP parity for NDX), the same way
 * the repair replaces placeholders:
 *   findRefitManifest  which rows are the date's current repaired rows: the
 *                      one committed manifest whose inserted rows all still
 *                      exist (or, for a summer date, the 11-06 backfill's rows).
 *   prepareRefitDay    fetch, fit, map and check the day against Schwab's daily
 *                      range. No writes, and no close reference is read.
 *   refitDay           back up those rows, write a `kind: 'refit'` manifest,
 *                      then one transaction deletes them by id and inserts the
 *                      fitted rows. undoRepair undoes it unchanged.
 *   checkRefitDay      read-only: the stored regular rows against Schwab's
 *                      range, and the stored rows against the backup.
 *
 * SQL is tagged templates only: sql.transaction takes lazy statements, and
 * only a tagged template is lazy on both neon and the pglite test client.
 */

import { readFile, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';

import {
  DayFailure,
  formatRunSummary,
  retryTransientDb,
  summarizeRun,
} from './backfill-cli.mjs';
import {
  INDEXES,
  extremesFor,
  regularBars,
  toIndexRows,
} from './candles-backfill.mjs';
import { loadUndo, parseManifest } from './index-candle-backup.mjs';
import { fitRatio, levelCheck, readSpots } from './index-candle-fit.mjs';
import {
  LIST_DATES,
  checkMappedDay,
  commitReplacement,
  droppedNote,
  fetchDayBars,
  openReplacement,
  ratioOrSkip,
  readDay,
  requestProblem,
  shownRatio,
  skip,
} from './index-candle-repair.mjs';

// ── The refit (spec decision 9) ────────────────────────────

const MINUTE_MS = 60_000;

/**
 * The 11-06 backfill wrote every summer row inside this one minute, with no
 * Schwab price: `created_at` in [from, to), half-open.
 */
export const SUMMER_BACKFILL_WINDOW = Object.freeze({
  from: '2026-11-06T22:19:00Z',
  to: '2026-11-06T22:20:00Z',
});

/** --check: this share of the pairs must scale by ratio ÷ priorRatio... */
const SCALED_SHARE_MIN = 0.99;
/** ...within this relative error (both rows are one UW bar times a ratio). */
const SCALED_TOLERANCE = 1e-6;

/** The median of a non-empty array of numbers. */
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** A point measure for a printed line: two decimals, never -0. */
function shownPoints(value) {
  return Number(value.toFixed(2)) + 0;
}

/**
 * Read `file` as a manifest a refit may replace the rows of: `{ doc }`, or
 * `{ why }` it is not one. A committed version-1 candle manifest, from a repair
 * (no `kind`) or a refit, for this symbol and date, with inserted rows. A
 * lottery manifest (its `kind`) never is.
 */
async function readCandidate(file, symbol, date) {
  let doc;
  try {
    doc = parseManifest(await readFile(file, 'utf8'), file);
  } catch {
    return { why: 'is not a readable version-1 candle manifest' };
  }
  if (doc.kind != null && doc.kind !== 'refit') {
    return { why: `is a ${doc.kind} manifest` };
  }
  if (doc.symbol !== symbol || doc.date !== date) {
    return { why: `is for ${doc.symbol} ${doc.date}` };
  }
  if (doc.committed !== true) return { why: 'is not committed' };
  if (!Array.isArray(doc.insertedIds) || doc.insertedIds.length === 0) {
    return { why: 'inserted no rows' };
  }
  return { doc };
}

/** How many of `ids` are rows of `symbol` on `date` now: one query. */
async function countRows(sql, symbol, date, ids) {
  const rows = await retryTransientDb(
    () => sql`
      SELECT id FROM index_candles_1m
      WHERE symbol = ${symbol}
        AND date = ${date}::date
        AND id = ANY(${ids}::int[])`,
  );
  return rows.length;
}

/**
 * The 11-06 backfill's rows of a summer date: that symbol and date, written in
 * the backfill's minute, with no Schwab price in the symbol's own column.
 */
async function readSummerBackfill(sql, symbol, date) {
  const rows = await retryTransientDb(
    () => sql`
      SELECT id FROM index_candles_1m
      WHERE symbol = ${symbol}
        AND date = ${date}::date
        AND created_at >= ${SUMMER_BACKFILL_WINDOW.from}::timestamptz
        AND created_at < ${SUMMER_BACKFILL_WINDOW.to}::timestamptz
        AND CASE WHEN ${symbol}::text = 'SPX'
                 THEN spx_schwab_price IS NULL
                 ELSE ndx_schwab_price IS NULL END
      ORDER BY id`,
  );
  return rows.map((r) => Number(r.id));
}

/**
 * Which rows a refit of `symbol` on `date` replaces, from the manifests in
 * `backupDir`:
 *   { ok: true, manifestPath, manifest, ids } | { ok: false, reason }
 * Every `<SYMBOL>-<date>-*.manifest.json` is read. A candidate is a committed
 * manifest of a repair or a refit for this symbol and date (readCandidate); it
 * qualifies when ALL its `insertedIds` are still rows of that symbol and date
 * (one query). Exactly one must qualify, or the date is not refit: no
 * manifest, two, or one with a row gone or changed to another symbol or date
 * means the current rows are not known, and a half-replaced day is worse than
 * a skipped one. After a refit only its own manifest qualifies, since the rows
 * it replaced are gone; after its undo the earlier one does again.
 *
 * A summer date with no qualifying manifest selects the 11-06 backfill's rows
 * instead (`manifestPath` and `manifest` null): the summer list never went
 * through the repair, so no manifest lists them. No such rows is a failure.
 */
export async function findRefitManifest(sql, { symbol, date, backupDir }) {
  if (typeof backupDir !== 'string') {
    return { ok: false, reason: 'no backup directory' };
  }
  let names;
  try {
    names = await readdir(backupDir);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      return {
        ok: false,
        reason: `cannot read the backup directory ${backupDir}: ${err?.code ?? err?.message}`,
      };
    }
    names = [];
  }
  const prefix = `${symbol}-${date}-`;
  const files = names
    .filter((n) => n.startsWith(prefix) && n.endsWith('.manifest.json'))
    .sort();

  const qualified = [];
  const rejected = [];
  for (const name of files) {
    const manifestPath = join(backupDir, name);
    const candidate = await readCandidate(manifestPath, symbol, date);
    if (candidate.why != null) {
      rejected.push(`${name} ${candidate.why}`);
      continue;
    }
    const ids = candidate.doc.insertedIds;
    const there = await countRows(sql, symbol, date, ids);
    if (there !== ids.length) {
      rejected.push(
        `${name} lists ${ids.length} inserted rows, but only ${there} are ` +
          `${symbol} ${date} rows`,
      );
      continue;
    }
    qualified.push({ ok: true, manifestPath, manifest: candidate.doc, ids });
  }

  if (qualified.length > 1) {
    const list = qualified.map((q) => basename(q.manifestPath)).join(', ');
    return {
      ok: false,
      reason:
        `${qualified.length} manifests qualify for ${symbol} ${date} (${list}): ` +
        'refusing to guess which rows are current',
    };
  }
  if (qualified.length === 1) return qualified[0];

  const why = rejected.length > 0 ? ` (${rejected.join('; ')})` : '';
  if (LIST_DATES.get('summer').includes(date)) {
    const ids = await readSummerBackfill(sql, symbol, date);
    if (ids.length > 0) {
      return { ok: true, manifestPath: null, manifest: null, ids };
    }
    return {
      ok: false,
      reason:
        `no 11-06 backfill rows for ${symbol} ${date} (written 2026-11-06 ` +
        `22:19 UTC, no Schwab price) and no manifest qualifies${why}`,
    };
  }
  return {
    ok: false,
    reason:
      files.length === 0
        ? `no manifest for ${symbol} ${date} in ${backupDir}`
        : `no manifest for ${symbol} ${date} qualifies: ${rejected.join('; ')}`,
  };
}

/**
 * Fetch, fit, map and check one day for a refit, writing nothing:
 *   { ok: true, rows, ratio, closeRatio, source, matched, scatter, dh, dl,
 *     etfCloses, dropped } | { ok: false, kind, reason }
 * `ratio` is the fitted ratio, `closeRatio` Schwab's (a number), `etfCloses`
 * the UW ETF close of each regular bar by UTC epoch minute (refitDay measures
 * the prior ratio against it). Not ok, with the reason, for: no Schwab ratio,
 * a price file that is missing or wrong (read before UW is asked), a UW error
 * (kind kept), an empty or capped answer, a failed fit gate, a failed count
 * check, no Schwab daily range, or a failed level check.
 *
 * A fitted day reads no close reference: it never asks for outcomes.settlement
 * or compares a close with Schwab's, so a date with no `outcomes` row is refit
 * like the rest. `sql` is taken, and unused, so the two prepare functions are
 * called alike.
 */
export async function prepareRefitDay(
  sql,
  { symbol, date, closes, uwKey, waitForSlot, spotsDir },
) {
  const { etf } = INDEXES.find((i) => i.symbol === symbol) ?? {};
  if (etf == null) throw new RangeError(`no repair for symbol ${symbol}`);

  const priced = ratioOrSkip(closes, symbol, date);
  if (priced.skip) return priced.skip;
  const closeRatio = priced.basis.ratio;

  // A local file: read it before UW is asked.
  const spots = await readSpots(spotsDir, symbol, date);
  if (!spots.ok) return skip('other', spots.reason);

  const fetched = await fetchDayBars({ etf, date, uwKey, waitForSlot });
  if (fetched.skip) return fetched.skip;

  const fit = fitRatio({ symbol, date, bars: fetched.bars, spots, closeRatio });
  if (!fit.ok) return skip('other', fit.reason);

  const { rows, dropped } = toIndexRows(symbol, date, fetched.bars, fit.ratio);
  const check = checkMappedDay({ symbol, date, rows, fitted: true });
  if (!check.ok) return skip('other', `${check.reason}${droppedNote(dropped)}`);

  let extremes;
  try {
    extremes = extremesFor(closes, symbol, date);
  } catch (err) {
    if (err instanceof DayFailure) return skip(err.kind, err.message);
    throw err;
  }
  const level = levelCheck({ symbol, rows, ...extremes });
  if (!level.ok) return skip('other', level.reason);

  const etfCloses = new Map(
    regularBars(fetched.bars, date).map(({ bar, ts }) => [
      Math.floor(ts / MINUTE_MS),
      Number(bar.close),
    ]),
  );
  return {
    ok: true,
    rows,
    ratio: fit.ratio,
    closeRatio,
    source: spots.source,
    matched: fit.matched,
    scatter: fit.scatter,
    dh: level.dh,
    dl: level.dl,
    etfCloses,
    dropped,
  };
}

/**
 * The ratio the replaced rows carry, measured: the median, over their regular
 * minutes that have a UW bar in `etfCloses`, of the row's close over that bar's
 * close. Null when there is no such minute.
 */
function priorRatioOf(selected, etfCloses) {
  const ratios = [];
  for (const row of selected) {
    if (row.market_time !== 'r') continue;
    const etf = etfCloses.get(Math.floor(Number(row.epoch_ms) / MINUTE_MS));
    const close = Number(row.close);
    if (etf > 0 && close > 0) ratios.push(close / etf);
  }
  return ratios.length === 0 ? null : median(ratios);
}

/**
 * Replace one date's repaired rows with the fitted ones: the rows `found`
 * names (findRefitManifest), by id, symbol and date, for the rows `prepared`
 * maps (prepareRefitDay). With `apply`, back them up, write a manifest of
 * `kind: 'refit'`, then in ONE transaction delete them by id and insert the
 * mapped rows (a minute a kept row, such as a live row no manifest lists,
 * already holds is skipped by the unique key and not counted). Failure
 * ordering as repairDay's; undoRepair undoes a refit unchanged.
 *
 * Returns `{ date, symbol, ratio, closeRatio, priorRatio, replaced, inserted,
 * uncovered }` (the ratios to 6 decimals), plus `manifest` (its path) after an
 * apply, or `skipped: reason` with nothing read or written beyond the one
 * read, for: a request that does not belong to its list, no rows, a bad ratio,
 * a manifest row that is gone, a prior ratio that cannot be measured, or
 * coverage. Without `apply` it only reads: `replaced` and `inserted` are what
 * an apply would change.
 *
 * Coverage: every minute among the rows replaced, pre- and post-market
 * included, must get a new row. A refit deletes valid rows, unlike a
 * placeholder repair, so a thinner UW answer must not shrink the day: the date
 * is skipped with `uncovered: N` and nothing is written.
 *
 * `priorRatio` (spec decision 9) is measured from the rows replaced, not taken
 * from today's close ratio, which the summer's rows never recorded.
 */
export async function refitDay(
  sql,
  { symbol, date, list, prepared, found, backupDir, apply },
) {
  const { rows, ratio, closeRatio, etfCloses, source } = prepared;
  const counts = {
    date,
    symbol,
    ratio: shownRatio(ratio),
    closeRatio: shownRatio(closeRatio),
    priorRatio: null,
    replaced: 0,
    inserted: 0,
    uncovered: 0,
  };
  const problem =
    requestProblem({
      symbol,
      date,
      list,
      rows,
      ratio,
      backupDir,
      apply,
      refit: true,
    }) ?? (found.ids.length === 0 ? 'no rows to replace' : null);
  if (problem != null) return { ...counts, skipped: problem };

  const existing = await readDay(sql, symbol, date, {
    kind: 'ids',
    ids: found.ids,
  });
  const selected = existing.filter((r) => r.selected === true);
  if (selected.length !== found.ids.length) {
    return {
      ...counts,
      skipped:
        `rows to replace: ${selected.length} of the ${found.ids.length} are ` +
        `still ${symbol} ${date} rows`,
    };
  }

  const mappedMinutes = new Set(
    rows.map((r) => String(Date.parse(r.timestamp))),
  );
  const unreplaced = selected.filter((r) => !mappedMinutes.has(r.epoch_ms));
  if (unreplaced.length > 0) {
    const noun = unreplaced.length === 1 ? 'minute' : 'minutes';
    const first = new Date(Number(unreplaced[0].epoch_ms)).toISOString();
    return {
      ...counts,
      uncovered: unreplaced.length,
      skipped:
        `would leave ${unreplaced.length} ${noun} empty (first ${first}): ` +
        'stored rows no new row replaces',
    };
  }

  const prior = priorRatioOf(selected, etfCloses);
  if (prior == null) {
    return {
      ...counts,
      skipped:
        'the prior ratio cannot be measured: no replaced regular minute has ' +
        'a UW bar',
    };
  }

  const keptMinutes = new Set(
    existing.filter((r) => r.selected !== true).map((r) => r.epoch_ms),
  );
  const toInsert = rows.filter(
    (r) => !keptMinutes.has(String(Date.parse(r.timestamp))),
  );
  const result = {
    ...counts,
    priorRatio: shownRatio(prior),
    replaced: selected.length,
    inserted: toInsert.length,
  };
  if (!apply) return result;

  const opened = await openReplacement(sql, {
    backupDir,
    symbol,
    date,
    selected,
    fields: {
      list,
      kind: 'refit',
      refitOf: found.manifestPath,
      selectedBy: found.manifestPath == null ? 'summer-backfill' : 'manifest',
      ratio,
      closeRatio,
      priorRatio: prior,
      source,
    },
  });
  const { deleted, insertedIds } = await commitReplacement(sql, {
    ...opened,
    toInsert,
  });
  return {
    ...result,
    replaced: deleted,
    inserted: insertedIds.length,
    manifest: opened.manifestFile,
  };
}

/** The stored regular rows against Schwab's daily range: levelCheck's answer. */
function storedLevel(closes, symbol, date, regular) {
  let extremes;
  try {
    extremes = extremesFor(closes, symbol, date);
  } catch (err) {
    if (err instanceof DayFailure) {
      return { ok: false, dh: null, dl: null, reason: err.message };
    }
    throw err;
  }
  const rows = regular.map((r) => ({
    market_time: r.market_time,
    high: Number(r.high),
    low: Number(r.low),
  }));
  return levelCheck({ symbol, rows, ...extremes });
}

/**
 * How many stored rows scale their backed-up row (same minute) by `expected`
 * within SCALED_TOLERANCE: `{ share, reason? }`, `share` the matching part of
 * the pairs, null with no pair. It fails closed: a close that is not a number
 * is no match.
 */
function scaledShareOf(stored, backed, expected) {
  const before = new Map(
    backed.map((r) => [
      Math.floor(Date.parse(r.timestamp) / MINUTE_MS),
      Number(r.close),
    ]),
  );
  let pairs = 0;
  let matches = 0;
  for (const row of stored) {
    const was = before.get(Math.floor(Number(row.epoch_ms) / MINUTE_MS));
    if (was === undefined) continue;
    pairs += 1;
    const scale = Number(row.close) / was;
    if (Math.abs(scale / expected - 1) <= SCALED_TOLERANCE) matches += 1;
  }
  if (pairs === 0) {
    return { share: null, reason: 'no stored row pairs with a backed-up row' };
  }
  const share = matches / pairs;
  if (share >= SCALED_SHARE_MIN) return { share };
  return {
    share,
    reason:
      `${matches} of ${pairs} stored rows scale the backed-up row by the ` +
      `manifest's ratio ÷ priorRatio ${Number(expected.toPrecision(7))}, under ` +
      `the ${Math.round(SCALED_SHARE_MIN * 100)}% needed`,
  };
}

/**
 * Check a refit date after the write, read-only (`--check`):
 *   { ok, dh, dl, regular, scaledShare, reason? }
 * The date's current manifest (findRefitManifest) must be a refit's. Then
 *   - the stored regular rows go through levelCheck against Schwab's daily
 *     range (extremesFor): `dh`, `dl`;
 *   - each stored row is paired with the backed-up row of the same minute, and
 *     on at least 99% of the pairs `stored close ÷ backed-up close` must equal
 *     the manifest's `ratio ÷ priorRatio` within 1e-6 relative: both rows are
 *     one UW bar times a ratio, so this tells a fitted write from a close-ratio
 *     one on every date. `scaledShare` is the matching part of the pairs.
 * It fails closed, naming each check that failed in `reason`; `dh`, `dl` and
 * `scaledShare` are null where the check never ran. `regular` is the number of
 * stored regular rows.
 */
export async function checkRefitDay(sql, { symbol, date, closes, backupDir }) {
  const failed = (reason) => ({
    ok: false,
    dh: null,
    dl: null,
    regular: 0,
    scaledShare: null,
    reason,
  });
  const found = await findRefitManifest(sql, { symbol, date, backupDir });
  if (!found.ok) return failed(found.reason);
  const { manifest, manifestPath } = found;
  if (manifest?.kind !== 'refit') {
    const rows = manifest == null ? "the 11-06 backfill's" : "the repair's";
    return failed(
      `${symbol} ${date} has no refit manifest: its rows are ${rows}, not refit`,
    );
  }
  const { ratio, priorRatio } = manifest;
  const usable = (n) => Number.isFinite(n) && n > 0;
  if (!(usable(ratio) && usable(priorRatio))) {
    return failed(
      `the refit manifest ${basename(manifestPath)} has no usable ratio and priorRatio`,
    );
  }

  let backed;
  try {
    ({ rows: backed } = await loadUndo(manifestPath));
  } catch (err) {
    return failed(`cannot read the backup of ${manifestPath}: ${err.message}`);
  }
  const stored = await readDay(sql, symbol, date, { kind: 'check' });
  const regular = stored.filter((r) => r.market_time === 'r');
  const level = storedLevel(closes, symbol, date, regular);
  const share = scaledShareOf(stored, backed, ratio / priorRatio);
  const reasons = [level.reason, share.reason].filter((r) => r != null);
  return {
    ok: reasons.length === 0,
    dh: level.dh,
    dl: level.dl,
    regular: regular.length,
    scaledShare: share.share,
    ...(reasons.length === 0 ? {} : { reason: reasons.join('; ') }),
  };
}

/**
 * The day worker of the CLI's runDays loop for `--refit`: findRefitManifest,
 * then prepareRefitDay, then refitDay. A date whose current manifest is
 * already a refit's is left alone, with no UW call and no write, and counted
 * done: `{ fetched: 0, stored: 0, alreadyRefit: true, manifestPath }` (to
 * refit it again, undo its refit first; refitRunSummary prints it on its own
 * line, not as an empty day). A failed find, a day that cannot be
 * prepared (its UW kind kept) or a refit that skips the date throws a
 * DayFailure with the reason, so runDays records it against the date and the
 * run ends with exit code 1.
 *
 * Otherwise it returns the counts runDays wants, `fetched` (mapped rows) and
 * `stored` (0 on a dry run), with the measures runDays prints on the date's
 * line, in this order: the close, prior and fitted ratios, the matched
 * minutes, the scatter and `dh`/`dl` (two decimals), then `replaced` and
 * `manifest` after an apply or `wouldReplace` and `wouldInsert` on a dry run,
 * with `dropped` (UW bars left out, see DROPPED_BAR_REASONS) and `uncovered`
 * between.
 */
export async function processRefitDay(
  sql,
  {
    symbol,
    date,
    list,
    closes,
    uwKey,
    waitForSlot,
    spotsDir,
    backupDir,
    apply,
  },
) {
  const found = await findRefitManifest(sql, { symbol, date, backupDir });
  if (!found.ok) throw new DayFailure('other', found.reason);
  if (found.manifest?.kind === 'refit') {
    return {
      fetched: 0,
      stored: 0,
      alreadyRefit: true,
      manifestPath: found.manifestPath,
    };
  }
  const prepared = await prepareRefitDay(sql, {
    symbol,
    date,
    closes,
    uwKey,
    waitForSlot,
    spotsDir,
  });
  if (!prepared.ok) throw new DayFailure(prepared.kind, prepared.reason);
  const result = await refitDay(sql, {
    symbol,
    date,
    list,
    prepared,
    found,
    backupDir,
    apply,
  });
  if (result.skipped != null) throw new DayFailure('other', result.skipped);
  const measures = {
    fetched: prepared.rows.length,
    stored: apply ? result.inserted : 0,
    closeRatio: result.closeRatio,
    priorRatio: result.priorRatio,
    fittedRatio: result.ratio,
    matched: prepared.matched,
    scatter: shownPoints(prepared.scatter),
    dh: shownPoints(prepared.dh),
    dl: shownPoints(prepared.dl),
  };
  const tail = { dropped: prepared.dropped, uncovered: result.uncovered };
  if (!apply) {
    return {
      ...measures,
      wouldReplace: result.replaced,
      wouldInsert: result.inserted,
      ...tail,
    };
  }
  return {
    ...measures,
    replaced: result.replaced,
    ...tail,
    manifest: result.manifest,
  };
}

/**
 * The day worker of the CLI's runDays loop for `--check`: checkRefitDay, with
 * a DayFailure (`other`) carrying its reason when the date does not pass. On a
 * pass, `{ fetched, stored: 0, dh, dl, scaledShare }`: the stored regular rows
 * read, the level misses to two decimals, and the matching share of the pairs
 * to four.
 */
export async function processCheckDay(
  sql,
  { symbol, date, closes, backupDir },
) {
  const out = await checkRefitDay(sql, { symbol, date, closes, backupDir });
  if (!out.ok) throw new DayFailure('other', out.reason);
  return {
    fetched: out.regular,
    stored: 0,
    dh: shownPoints(out.dh),
    dl: shownPoints(out.dl),
    scaledShare: Number(out.scaledShare.toFixed(4)),
  };
}

/**
 * The summary lines of a `--refit` run (runDays' result) and its exit code:
 * formatRunSummary's, except for the dates processRefitDay left alone as
 * already refit. Their `fetched 0` would list them under "empty days (UW had
 * no rows)", which they are not, so they are taken out of that list and given
 * a line of their own, `already refit: N dates`, ahead of any `stopped:` or
 * `not run` line. They stay counted done: the exit code is summarizeRun's.
 * (The value cannot carry it: runDays needs a whole `fetched`, and nothing was
 * fetched.) `{ lines, exitCode }`.
 */
export function refitRunSummary(run) {
  const summary = summarizeRun(run);
  const left = new Set(
    summary.okDays
      .filter(({ value }) => value.alreadyRefit === true)
      .map(({ date }) => date),
  );
  const lines = formatRunSummary({
    ...summary,
    emptyDays: summary.emptyDays.filter((date) => !left.has(date)),
  });
  if (left.size > 0) {
    const noun = left.size === 1 ? 'date' : 'dates';
    const stop = lines.findIndex(
      (line) => line.startsWith('stopped: ') || line.startsWith('not run ('),
    );
    lines.splice(
      stop === -1 ? lines.length : stop,
      0,
      `already refit: ${left.size} ${noun}`,
    );
  }
  return { lines, exitCode: summary.exitCode };
}
