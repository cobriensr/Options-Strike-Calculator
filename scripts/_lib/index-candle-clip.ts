/**
 * H4 of the index-candle history tools (scripts/index-candle-history.ts `h4`;
 * spec docs/superpowers/specs/2026-12-05-index-candles-schwab-design.md, Phase 7;
 * plan docs/superpowers/plans/2026-12-08-index-candles-history.md, Task 8). The
 * pre-switch index bars were mapped from ETF bars by a fitted ratio
 * (`source = 'etf_fit'`), and some of their wicks reach past the day's official
 * high or low. H4 clips those wicks to Schwab's daily range:
 *
 *   clipDay    the rule, pure: one day's stored regular rows and its range in,
 *              the same rows with the `etf_fit` wicks clipped, the count, and
 *              the faults out.
 *   h4Days     the days H4 can change: dates before the switch floor with an
 *              `etf_fit` regular row.
 *   runH4      the command: the guards, Schwab's daily range, then per day the
 *              read, the clip and, with `apply`, the backup, the fenced write
 *              and the commit.
 *
 * The rule. A bar is clipped only when its open and close are both inside the
 * day's range, with 0.01 pt to spare (inclusive: the tolerance is widened by a
 * hair of float noise, so a body exactly 0.01 out is not decided by how the
 * doubles round). Then `high = min(high, max(day high, open, close))` and
 * `low = max(low, min(day low, open, close))`, so a wick never ends inside its
 * body. A body outside the range is a fault: the bar is left whole, both wicks,
 * and reported. Only `etf_fit` bars are looked at; a `schwab`, `etf_live` or
 * NULL-source bar is returned as it was, and is no fault.
 *
 * Faults do not change the exit code. The fit's own gates already allow a small
 * offset from Schwab's range, so a body a little outside it is expected; the
 * command lists them (capped per day, the day's total counted) and totals them
 * in the summary for the owner to judge.
 *
 * What a day does (the order is Task 3's, in index-candle-history.ts): every
 * backup file, then the manifest (`committed: false`), then
 * `writeIndexRows(changed rows, { fence: CLIP_FENCE, writer: 'history-h4' })`,
 * then `commitManifest`. A backup that does not read back stops the day before
 * any write; a rejected write leaves the manifest uncommitted and the day
 * failed. A day with nothing to clip gets no backup, no manifest and no log
 * row, so a re-run writes nothing. Only the changed bars are written, so a bar
 * that is already clipped is not rewritten. Open, close and volume go through
 * a JS number on the way back in (the rows the history tools write were JS
 * numbers to start with, so they come back the same); the backup keeps the
 * stored text for the undo.
 *
 * Schwab: ONE daily-history call for the whole run's date range, for the
 * symbol asked for. A call that fails, or a token that cannot be had, ends the
 * run with exit 1 and nothing written. A day Schwab sent no candle for, or one
 * whose high and low are not usable, is skipped by name (exit 1 at the end).
 * Nothing a failure prints holds the token: Schwab's own error text is masked
 * where it is built.
 *
 * The clock guard (`fetchesSchwab: true`, dry run or not, as every run calls
 * Schwab) comes before the database, git or Schwab is touched. Then the switch
 * floor decides which dates are allowed (a `--date` on or after it, or any date
 * with no floor, is exit 3), the market-hours guard and a fresh floor read are
 * checked again before each day, and a guard that stops the run midway keeps the
 * days done, lists the rest, and is exit 1 rather than 3 when a day before it
 * failed or was skipped (`stoppedResult`).
 *
 * Every clock time this prints is Central time, labelled CT.
 */

import type { NeonQueryFunction } from '@neondatabase/serverless';
import { Redis } from '@upstash/redis';

import { withDbRetry } from '../../api/_lib/db.js';
import {
  INDEX_SYMBOLS,
  type BarSource,
  type StoredBar,
  type StoredSymbol,
} from '../../api/_lib/index-bar-rules.js';
import {
  INDEX_DB_ATTEMPT_TIMEOUT_MS,
  readSwitchFloor,
  writeIndexRows,
  type HistoryIndexRow,
} from '../../api/_lib/index-candles-write.js';
import { EXIT_BAD_ARGS, EXIT_FAILED, EXIT_OK } from './backfill-cli.mjs';
import {
  fetchSchwabDailyCandles,
  type SchwabDailyCandle,
} from './candles-backfill.mjs';
import { ctClock } from './ct-clock.js';
import {
  CLIP_FENCE,
  HISTORY_WRITERS,
  backupIndexDay,
  checkDates,
  commitManifest,
  historyBackupDir,
  historyGuard,
  runLog,
  shortOfPlanLines,
  stoppedResult,
  strandedCheck,
  strandedTail,
  type CommandResult,
  type EmitLines,
  type ShortOfPlan,
} from './index-candle-history.js';
import { getSchwabAccessToken, readSchwabEnv } from './schwab-local.mjs';

type Sql = NeonQueryFunction<false, false>;

/** How far past the day's range a body may sit and still count as inside it, in index points. */
const CLIP_TOLERANCE = 0.01;

/**
 * Added to the tolerance in the comparison: `7000.01 - 7000` is 0.0100000000002
 * in doubles and `1000.06 + 0.01` is under `1000.07`, so a body exactly at the
 * tolerance would otherwise be decided by rounding. Far below any price
 * difference the data holds (the doubles near 7000 are 1e-12 apart).
 */
const FLOAT_NOISE = 1e-9;

/** Most faults listed for a day; the rest are counted. */
const MAX_FAULTS_SHOWN = 5;

/** Each stored symbol's Schwab `/pricehistory` symbol. */
const SCHWAB_SYMBOL = Object.fromEntries(
  INDEX_SYMBOLS.map((s) => [s.stored, s.schwab]),
) as Record<StoredSymbol, string>;

const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

// ── The rule ───────────────────────────────────────────────

/** A bar whose body is outside the day's range: where, and past which end. */
export interface ClipFault {
  /** The bar's start, epoch ms (`StoredBar.ts`). */
  minute: number;
  /** `high`: the open or close is above the day high; `low`: under the day low. A body past both ends is one of each. */
  side: 'high' | 'low';
}

/** The four prices of a bar that the rule reads must be numbers: a NaN would turn into a NaN wick. */
function requirePrices(row: StoredBar): void {
  for (const field of ['open', 'high', 'low', 'close'] as const) {
    if (!Number.isFinite(row[field])) {
      throw new RangeError(
        `etf_fit bar ${new Date(row.ts).toISOString()} has ${field} ${row[field]}, which is not a number`,
      );
    }
  }
}

/**
 * Clip a day's `etf_fit` wicks to its official range `day`. `rows` are the
 * day's stored regular bars of any source, and come back in the same order and
 * number, those it changed as new objects and the rest as they were (the input
 * is not touched). `clipped` counts the bars whose high or low changed.
 * `faults` lists, for each `etf_fit` bar whose body is outside the range
 * (widened by `CLIP_TOLERANCE`), the side or sides it is past; such a bar is
 * left whole. Throws a `RangeError` on a range that is not finite or has its
 * low over its high, and on an `etf_fit` bar with a price that is not a number
 * (naming its minute): either would write NaN into a price.
 */
export function clipDay(
  rows: readonly StoredBar[],
  day: { high: number; low: number },
): { rows: StoredBar[]; clipped: number; faults: ClipFault[] } {
  if (
    !Number.isFinite(day.high) ||
    !Number.isFinite(day.low) ||
    day.low > day.high
  ) {
    throw new RangeError(
      `the day range ${day.low} to ${day.high} is not usable`,
    );
  }
  const ceiling = day.high + CLIP_TOLERANCE + FLOAT_NOISE;
  const floor = day.low - CLIP_TOLERANCE - FLOAT_NOISE;
  const out: StoredBar[] = [];
  const faults: ClipFault[] = [];
  let clipped = 0;
  for (const row of rows) {
    if (row.source !== 'etf_fit') {
      out.push(row);
      continue;
    }
    requirePrices(row);
    const top = Math.max(row.open, row.close);
    const bottom = Math.min(row.open, row.close);
    const above = top > ceiling;
    const below = bottom < floor;
    if (above) faults.push({ minute: row.ts, side: 'high' });
    if (below) faults.push({ minute: row.ts, side: 'low' });
    if (above || below) {
      out.push(row);
      continue;
    }
    const high = Math.min(row.high, Math.max(day.high, top));
    const low = Math.max(row.low, Math.min(day.low, bottom));
    if (high === row.high && low === row.low) {
      out.push(row);
      continue;
    }
    clipped++;
    out.push({ ...row, high, low });
  }
  return { rows: out, clipped, faults };
}

// ── The days and the day's rows ────────────────────────────

/** The dates before `floor` with a regular row whose `source` is `etf_fit`, oldest first. */
export async function h4Days(
  sql: Sql,
  { symbol, floor }: { symbol: StoredSymbol; floor: string },
): Promise<string[]> {
  const rows = (await withDbRetry(
    () => sql`
      SELECT date::text AS date
      FROM index_candles_1m
      WHERE symbol = ${symbol}
        AND market_time = 'r'
        AND source = 'etf_fit'
        AND date < ${floor}::date
      GROUP BY date
      ORDER BY date
    `,
    2,
    INDEX_DB_ATTEMPT_TIMEOUT_MS,
  )) as { date: string }[];
  return rows.map((r) => r.date);
}

/** A stored regular row as the driver returns it: the prices cast to float8, the minute as ISO text. */
interface StoredRowDb {
  timestamp: string;
  open: number | string;
  high: number | string;
  low: number | string;
  close: number | string;
  volume: number | string;
  source: BarSource | null;
}

/** The day's regular rows, of every source, oldest first. */
async function readDay(
  sql: Sql,
  symbol: StoredSymbol,
  day: string,
): Promise<StoredBar[]> {
  const rows = (await withDbRetry(
    () => sql`
      SELECT to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS timestamp,
             open::float8 AS open, high::float8 AS high, low::float8 AS low,
             close::float8 AS close, volume::float8 AS volume, source
      FROM index_candles_1m
      WHERE symbol = ${symbol}
        AND date = ${day}::date
        AND market_time = 'r'
      ORDER BY timestamp
    `,
    2,
    INDEX_DB_ATTEMPT_TIMEOUT_MS,
  )) as StoredRowDb[];
  return rows.map((r) => ({
    ts: Date.parse(r.timestamp),
    open: Number(r.open),
    high: Number(r.high),
    low: Number(r.low),
    close: Number(r.close),
    volume: Number(r.volume),
    source: r.source,
  }));
}

// ── What the command prints ────────────────────────────────

/** A price for a printed line: four decimals, no trailing zeros. */
const priceText = (value: number): string => String(Number(value.toFixed(4)));

/** A bar the clip changed, before and after. */
interface Clip {
  before: StoredBar;
  after: StoredBar;
}

/** How far the clip moved the bar's wicks, in points: the sample bars are the furthest. */
const clipDistance = ({ before, after }: Clip): number =>
  before.high - after.high + (after.low - before.low);

/** Up to two clips, the furthest moved (the earlier on a tie), shown in time order. */
function sampleLines(clips: readonly Clip[]): string[] {
  return [...clips]
    .sort(
      (a, b) => clipDistance(b) - clipDistance(a) || a.after.ts - b.after.ts,
    )
    .slice(0, 2)
    .sort((a, b) => a.after.ts - b.after.ts)
    .map(
      ({ before, after }) =>
        `  sample ${ctClock(after.ts)}: ` +
        `high ${priceText(before.high)} -> ${priceText(after.high)}, ` +
        `low ${priceText(before.low)} -> ${priceText(after.low)} ` +
        `(open ${priceText(before.open)}, close ${priceText(before.close)})`,
    );
}

/** The faults of a day, up to `MAX_FAULTS_SHOWN` of them, then how many more there are. */
function faultLines(
  day: string,
  faults: readonly ClipFault[],
  rows: ReadonlyMap<number, StoredBar>,
  range: { high: number; low: number },
): string[] {
  const shown = faults.slice(0, MAX_FAULTS_SHOWN).map(({ minute, side }) => {
    const row = rows.get(minute);
    const body = `(open ${row === undefined ? '?' : priceText(row.open)}, close ${row === undefined ? '?' : priceText(row.close)})`;
    const where =
      side === 'high'
        ? `above the day high ${priceText(range.high)}`
        : `below the day low ${priceText(range.low)}`;
    return `  fault ${ctClock(minute)}: body ${where} ${body}, bar left as it is`;
  });
  return faults.length > MAX_FAULTS_SHOWN
    ? [
        ...shown,
        `  and ${faults.length - MAX_FAULTS_SHOWN} more fault(s) on ${day}`,
      ]
    : shown;
}

// ── The command ────────────────────────────────────────────

type DayStatus =
  | 'would-write'
  | 'written'
  | 'unchanged'
  | 'skipped'
  | 'stranded'
  | 'failed';

interface DayResult {
  status: DayStatus;
  lines: string[];
  /** Rows written (what the write returned, with `apply`) or planned (a dry run). */
  rows: number;
  /** Highs and lows the plan clips. */
  highs: number;
  lows: number;
  faults: number;
  /** Rows the plan had that the write did not land (0 unless the day was written). */
  short: number;
  /** Rows the plan had on a written day (0 otherwise). */
  planned: number;
}

const noCounts = {
  rows: 0,
  highs: 0,
  lows: 0,
  faults: 0,
  short: 0,
  planned: 0,
} as const;

/** A schwab daily candle's range, or why the day has none. */
type Official =
  | { ok: true; range: { high: number; low: number } }
  | { ok: false; reason: string };

function officialRange(
  candle: SchwabDailyCandle | undefined,
  schwabSymbol: string,
  day: string,
): Official {
  if (candle === undefined) {
    return {
      ok: false,
      reason: `Schwab sent no ${schwabSymbol} daily candle for ${day}`,
    };
  }
  if (candle.high === null || candle.low === null) {
    return {
      ok: false,
      reason: `Schwab's ${schwabSymbol} daily candle for ${day} has no usable high and low`,
    };
  }
  return { ok: true, range: { high: candle.high, low: candle.low } };
}

/** What a day is once it has been read and clipped: what to write, and the lines to print. */
interface PlannedDay {
  /** The bars the clip changes, as the writer takes them. */
  changed: HistoryIndexRow[];
  highs: number;
  lows: number;
  faults: number;
  /** The range, the counts and the fault total, for the day's line. */
  detail: string;
  /** The sample bars and the faults. */
  extra: string[];
  /** What the manifest records beyond the common fields. */
  manifestFields: Record<string, number>;
  /** The `etf_fit` bars the day holds. */
  fitRows: number;
}

/** Read one day, clip it and say what changes. Rejects on a read that fails or a bar `clipDay` refuses. */
async function planDay(
  sql: Sql,
  symbol: StoredSymbol,
  day: string,
  range: { high: number; low: number },
): Promise<PlannedDay> {
  const stored = await readDay(sql, symbol, day);
  const out = clipDay(stored, range);
  const clips: Clip[] = [];
  for (const [i, before] of stored.entries()) {
    const after = out.rows[i] as StoredBar;
    if (after.high !== before.high || after.low !== before.low) {
      clips.push({ before, after });
    }
  }
  const highs = clips.filter((c) => c.after.high !== c.before.high).length;
  const lows = clips.filter((c) => c.after.low !== c.before.low).length;
  const changed = clips.map(
    ({ after }): HistoryIndexRow => ({
      symbol,
      date: day,
      timestamp: new Date(after.ts).toISOString(),
      open: after.open,
      high: after.high,
      low: after.low,
      close: after.close,
      volume: after.volume,
      market_time: 'r',
      source: 'etf_fit',
    }),
  );
  return {
    changed,
    highs,
    lows,
    faults: out.faults.length,
    detail:
      `${highs} high(s) and ${lows} low(s) clipped; ` +
      `Schwab's range ${priceText(range.low)}-${priceText(range.high)}; ` +
      `${out.faults.length} fault(s)`,
    extra: [
      ...sampleLines(clips),
      ...faultLines(
        day,
        out.faults,
        new Map(stored.map((r) => [r.ts, r])),
        range,
      ),
    ],
    manifestFields: {
      dayHigh: range.high,
      dayLow: range.low,
      highsClipped: highs,
      lowsClipped: lows,
      faults: out.faults.length,
    },
    fitRows: stored.filter((r) => r.source === 'etf_fit').length,
  };
}

interface DayInput {
  sql: Sql;
  symbol: StoredSymbol;
  day: string;
  schwabSymbol: string;
  candles: ReadonlyMap<string, SchwabDailyCandle>;
  apply: boolean;
}

/** Plan one day and, with `apply`, back it up, write it and commit. Never rejects. */
async function runDay(input: DayInput): Promise<DayResult> {
  const { sql, symbol, day, schwabSymbol, candles, apply } = input;
  const head = `${symbol} ${day}`;
  const official = officialRange(candles.get(day), schwabSymbol, day);
  if (!official.ok) {
    return {
      status: 'skipped',
      lines: [`${head}: SKIPPED, rows left as they are: ${official.reason}`],
      ...noCounts,
    };
  }
  let planned: PlannedDay;
  try {
    planned = await planDay(sql, symbol, day, official.range);
  } catch (err) {
    return {
      status: 'failed',
      lines: [`${head}: FAILED, nothing was written: ${errorText(err)}`],
      ...noCounts,
    };
  }
  const { changed, highs, lows, faults, detail, extra, manifestFields } =
    planned;

  if (changed.length === 0) {
    // Nothing to clip is also what a day looks like after a run clipped it and
    // died before its commit: look for that run.
    const stranded = await strandedCheck('h4', symbol, day, head);
    return {
      status: stranded.status === 'clear' ? 'unchanged' : stranded.status,
      lines: [
        `${head}: nothing to clip (${planned.fitRows} etf_fit row(s) checked; ` +
          `Schwab's range ${priceText(official.range.low)}-${priceText(official.range.high)}; ` +
          `${faults} fault(s))`,
        ...extra,
        ...stranded.lines,
      ],
      ...noCounts,
      faults,
    };
  }
  if (!apply) {
    return {
      status: 'would-write',
      lines: [
        `${head}: would clip ${changed.length} row(s) (${detail})`,
        ...extra,
      ],
      rows: changed.length,
      highs,
      lows,
      faults,
      // Nothing is written on a dry run, so nothing falls short of the plan.
      short: 0,
      planned: 0,
    };
  }

  let manifestFile: string | null = null;
  let landed: number;
  try {
    manifestFile = (
      await backupIndexDay(sql, {
        kind: 'h4',
        symbol,
        date: day,
        plannedMinutes: changed.map((r) => r.timestamp),
        extra: manifestFields,
      })
    ).manifestFile;
    const result = await writeIndexRows(sql, changed, {
      fence: CLIP_FENCE,
      writer: HISTORY_WRITERS.h4,
    });
    landed = result.inserted + result.updated;
    await commitManifest(manifestFile);
  } catch (err) {
    return {
      status: 'failed',
      lines: [
        `${head}: FAILED, ${manifestFile === null ? 'nothing was written' : 'the day may be partly written'}: ${errorText(err)}`,
        ...(manifestFile === null
          ? []
          : [
              `  manifest ${manifestFile} is not committed. Undo the day with: undo ${manifestFile} --apply`,
            ]),
      ],
      ...noCounts,
      faults,
    };
  }
  return {
    status: 'written',
    lines: [
      // What the database says it wrote. A row another writer changed after
      // the read, so that it is no longer `etf_fit`, is kept by the fence, so
      // the count can fall short of the plan's: both are shown, and the day is
      // not failed for it.
      `${head}: wrote ${landed} row(s)` +
        (landed === changed.length ? '' : `, the plan had ${changed.length}`) +
        ` (${detail})`,
      ...extra,
      `  manifest ${manifestFile}`,
    ],
    rows: landed,
    highs,
    lows,
    faults,
    short: changed.length - landed,
    planned: changed.length,
  };
}

export interface H4Options {
  symbol: StoredSymbol;
  /** The one ET day to run, `YYYY-MM-DD`; null runs every day `h4Days` lists (`--all`). */
  date: string | null;
  apply: boolean;
  /** Takes each day's lines as the day finishes, then the summary (see `runLog`). */
  emit?: EmitLines;
}

/**
 * Schwab's daily candles of the symbol for `from` to `to`: one token read and
 * one call. Either a failure, as the lines to print (nothing was written), or
 * the candles by ET date. Never rejects.
 */
async function loadOfficialRanges(
  symbol: StoredSymbol,
  from: string,
  to: string,
): Promise<
  { candles: ReadonlyMap<string, SchwabDailyCandle> } | { failure: string[] }
> {
  const env = readSchwabEnv();
  if (
    env.problem !== null ||
    env.redisUrl === undefined ||
    env.redisToken === undefined ||
    env.clientId === undefined ||
    env.clientSecret === undefined
  ) {
    return {
      failure: [
        `Cannot load Schwab's daily range: ${env.problem ?? 'Missing Schwab or Redis settings'}`,
        'Nothing was written.',
      ],
    };
  }
  const schwabSymbol = SCHWAB_SYMBOL[symbol];
  try {
    const token = await getSchwabAccessToken(
      new Redis({ url: env.redisUrl, token: env.redisToken }),
      { clientId: env.clientId, clientSecret: env.clientSecret },
    );
    return {
      candles: await fetchSchwabDailyCandles(token, schwabSymbol, from, to),
    };
  } catch (err) {
    return {
      failure: [
        `Cannot load Schwab's daily range for ${schwabSymbol} ${from} to ${to}: ${errorText(err)}`,
        'Nothing was written.',
      ],
    };
  }
}

/**
 * The `h4` command over one day (`date`) or every day `h4Days` lists (`null`),
 * oldest first. Every day is a dry run unless `apply`. First the clock guards
 * (a dry run calls Schwab too): market hours and the Schwab crons' window,
 * before the database, git or Schwab is touched, so a run in either is exit 3
 * whatever else is wrong. Then, with `apply`, the backup folder is named
 * through git (a git that cannot rejects, with nothing read yet); the switch
 * floor decides the dates (a `--date` on or after it, or any date with no
 * floor, is exit 3; an earlier `--date` that holds no `etf_fit` regular row is
 * exit 2 with the reason); Schwab's daily range is loaded once for the run
 * (a failure there is exit 1 with nothing written). The market-hours guard
 * (the Schwab window was checked, and nothing is called from it now) and the
 * floor are checked again before each day, a refusal ending the run with the
 * days before it kept and the rest listed as not run: exit 3, or exit 1 when a
 * day before it was skipped or failed (`stoppedResult`). One day's skip or
 * failure is listed and the run goes on: exit 1 at the end. A day with nothing
 * to clip looks for a stranded run of its own (`strandedCheck`: an h4 manifest
 * of the day that never committed and was not undone, with no later one that
 * stands): it is named with the manifest and its undo, counts as bad, and the
 * run ends with exit 1, dry run or not. Faults never change the exit code.
 * Never rejects for a day. A floor read rejected before a day ends the run with
 * exit 1, the lines so far, the reason and the days not run; one rejected
 * before the run starts, and a git that cannot name the checkout, propagate
 * (nothing was done yet; the CLI ends with exit 1).
 *
 * With `emit`, each day's lines and then the summary are handed to it as soon
 * as they are final (`runLog`); the returned `lines` hold all of them, and a
 * refusal, a failure to load Schwab's range or a stop after them (or in their
 * place), which are not emitted.
 */
export async function runH4(
  sql: Sql,
  { symbol, date, apply, emit }: H4Options,
): Promise<CommandResult> {
  // The clock comes first, before the database, git or Schwab is touched.
  const clockRefusal = historyGuard({ fetchesSchwab: true });
  if (clockRefusal !== null) return stoppedResult([clockRefusal]);
  // A write needs the backup folder: fail now, not once per day.
  if (apply) historyBackupDir();

  const floor = await readSwitchFloor(sql);
  const listed = floor === null ? [] : await h4Days(sql, { symbol, floor });
  // A `--date` is judged by the floor first; the days listed are all before it.
  const floorRefusal = checkDates(date === null ? listed : [date], floor);
  if (floorRefusal !== null) return stoppedResult([floorRefusal]);

  let days: string[];
  if (date === null) {
    days = listed;
  } else if (listed.includes(date)) {
    days = [date];
  } else {
    return {
      exitCode: EXIT_BAD_ARGS,
      lines: [
        `${symbol} ${date} is not a day H4 changes: it holds no etf_fit regular row`,
      ],
    };
  }
  const first = days[0];
  const last = days.at(-1);
  const { lines, report } = runLog(emit);
  if (first === undefined || last === undefined) {
    report([
      `${symbol} h4: no etf_fit regular row before the switch floor, nothing to do`,
    ]);
    return { exitCode: EXIT_OK, lines };
  }

  const loaded = await loadOfficialRanges(symbol, first, last);
  if ('failure' in loaded) {
    return { exitCode: EXIT_FAILED, lines: loaded.failure };
  }

  const counts: Record<DayStatus, number> = {
    'would-write': 0,
    written: 0,
    unchanged: 0,
    skipped: 0,
    stranded: 0,
    failed: 0,
  };
  const totals = { rows: 0, highs: 0, lows: 0, faults: 0 };
  const short: ShortOfPlan = { rows: 0, planned: 0, days: 0 };
  for (const [i, day] of days.entries()) {
    // The floor read can be rejected (a dropped connection): the run stops
    // here with the days already done listed, their manifests included, not
    // with a bare abort that loses them.
    let stop: string | null;
    try {
      stop =
        historyGuard({ fetchesSchwab: false }) ??
        checkDates([day], await readSwitchFloor(sql));
    } catch (err) {
      return {
        exitCode: EXIT_FAILED,
        lines: [
          ...lines,
          `Stopped before ${day}: could not read the switch floor: ${errorText(err)}`,
          `Not run: ${days.slice(i).join(', ')}`,
        ],
      };
    }
    if (stop !== null) {
      // A skipped or failed day makes the end of a full run exit 1 too.
      return stoppedResult(
        [
          ...lines,
          `Stopped before ${day}: ${stop}`,
          `Not run: ${days.slice(i).join(', ')}`,
        ],
        counts.skipped + counts.stranded + counts.failed,
      );
    }

    const result = await runDay({
      sql,
      symbol,
      day,
      schwabSymbol: SCHWAB_SYMBOL[symbol],
      candles: loaded.candles,
      apply,
    });
    counts[result.status]++;
    totals.rows += result.rows;
    totals.highs += result.highs;
    totals.lows += result.lows;
    totals.faults += result.faults;
    short.planned += result.planned;
    if (result.short > 0) {
      short.rows += result.short;
      short.days++;
    }
    // Printed now, not when the run returns: a run that is killed part-way has
    // already shown every day it finished, manifest included.
    report(result.lines);
  }

  const bad = counts.skipped + counts.stranded + counts.failed;
  report([
    `${symbol} h4 ${first} to ${last}: ${days.length} day(s): ` +
      (apply
        ? `${counts.written} written, ${counts.unchanged} unchanged`
        : `${counts['would-write']} would write, ${counts.unchanged} unchanged`) +
      `, ${counts.skipped} skipped, ${counts.failed} failed` +
      strandedTail(counts.stranded),
    apply
      ? `  rows written: ${totals.rows}; faults: ${totals.faults}`
      : `  rows that would be written: ${totals.rows} (${totals.highs} high(s) and ${totals.lows} low(s) clipped); faults: ${totals.faults}`,
    // A written day whose write landed fewer rows than it planned is not
    // passed off as complete: the summary says how far short the run fell. The
    // fence (`CLIP_FENCE`) keeps any row that is no longer etf_fit, whatever
    // the other writer made it, so the cause is not h1's and h2's.
    ...shortOfPlanLines(
      short,
      'a row another writer changed after the day was read, so it is no longer etf_fit, is kept as it is',
    ),
    ...(apply
      ? []
      : ['DRY RUN: nothing written. Re-run with --apply to write.']),
  ]);
  return { exitCode: bad > 0 ? EXIT_FAILED : EXIT_OK, lines };
}
