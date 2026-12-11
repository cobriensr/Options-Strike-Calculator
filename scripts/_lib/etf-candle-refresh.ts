/**
 * H5 of the index-candle history tools (scripts/index-candle-history.ts `h5`
 * and `h5-days`; spec docs/superpowers/specs/2026-12-05-index-candles-schwab-
 * design.md, Phase 7 and the H5 row of its table; plan docs/superpowers/plans/
 * 2026-12-08-index-candles-history.md, Task 5): the SPY and QQQ one-minute bars
 * that were stored before their minute closed (the live crons froze the
 * still-forming bar then) get UW's final bars, and the SPX and NDX rows of those
 * minutes get the final volume.
 *
 *   partialDays   the ET days with a bar stored before its minute closed,
 *                 `etf_candles_1m.inserted_at < timestamp + 1 minute`.
 *   planEtfDay    the regular-session bars of UW's answer that differ from the
 *                 stored ones or are missing.
 *   runH5Days     the `h5-days` command: those days, printed.
 *   runH5         the `h5` command: guards, then per day UW's answer, the plan
 *                 and (with `apply`) the backups, the writes and the commit.
 *
 * What a day does (the order is Task 3's, in index-candle-history.ts): the
 * differing stored ETF rows to their own JSONL, read back; then `backupIndexDay`
 * (kind `h5`) for the mapped index symbol's regular rows, with `extra:
 * { etfTicker, etfBackup, etfInsertedMinutes }`, which writes the manifest
 * (`committed: false`); then the planned ETF bars through `upsertEtfBars`; then
 * the index rows' `volume` through `writeIndexRows` unfenced (`TRUE`) as writer
 * `history-h5`, every other column written back as stored, `source` included (a
 * volume-only change is logged but is not a revision: `ohlcDiffers` ignores
 * volume); then `commitManifest`. The undo is `undoHistory`'s `h5` branch.
 *
 * Only the regular session is touched. A minute UW has no bar for keeps its
 * stored ETF bar and its index row, and is counted in the report. An error, a
 * capped or an empty answer fails the day with nothing written.
 *
 * H5 never changes `inserted_at`, so a refreshed day is still in `partialDays`:
 * done means a re-run plans 0 upserts (its dry run says "nothing to write").
 *
 * Calls UW (`fetchUwCandles`, throttled like the other backfills), never
 * Schwab, a dry run included. Those UW calls skip the shared Redis semaphore
 * and compete with the live crons for the key's concurrency cap, so the
 * market-hours guard (no run 08:15-15:30 CT on a weekday) applies to a dry run
 * as much as to `apply`. `h5-days` reads only the database and is not guarded.
 * Every clock time this prints is Central time, labelled CT.
 */

import { join } from 'node:path';

import type { NeonQueryFunction } from '@neondatabase/serverless';

import { sessionWindowIso } from '../../api/_lib/closed-buckets.js';
import { withDbRetry } from '../../api/_lib/db.js';
import {
  ohlcDiffers,
  regularMinutes,
  type StoredSymbol,
} from '../../api/_lib/index-bar-rules.js';
import {
  INDEX_DB_ATTEMPT_TIMEOUT_MS,
  readSwitchFloor,
  writeIndexRows,
  type HistoryIndexRow,
} from '../../api/_lib/index-candles-write.js';
import {
  EXIT_BAD_ARGS,
  EXIT_FAILED,
  EXIT_OK,
  UW_REQUESTS_PER_MINUTE,
  createRequestThrottle,
  selectDates,
} from './backfill-cli.mjs';
import {
  UW_CANDLE_LIMIT,
  fetchUwCandles,
  toEtfRows,
} from './candles-backfill.mjs';
import { ctClock } from './ct-clock.js';
import {
  ETF_BACKUP_SHAPE,
  indexSymbolOf,
  readEtfBackupRows,
  upsertEtfBars,
  type EtfRow,
  type EtfTicker,
} from './etf-candle-rows.js';
import { stampOf, writeBackup } from './index-candle-backup.mjs';
import {
  HISTORY_WRITERS,
  backupIndexDay,
  checkDates,
  commitManifest,
  historyBackupDir,
  historyGuard,
  runLog,
  stoppedResult,
  strandedCheck,
  strandedTail,
  type CommandResult,
  type EmitLines,
} from './index-candle-history.js';

type Sql = NeonQueryFunction<false, false>;

const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

// ── The days with a partial bar ────────────────────────────

/** An ET day of one ETF, with how many of its bars were stored before their minute closed. */
export interface PartialDay {
  ticker: EtfTicker;
  /** The ET day, `YYYY-MM-DD`. */
  date: string;
  partial: number;
}

/**
 * Per ticker and ET day, the count of bars with `inserted_at < timestamp +
 * interval '1 minute'`: a bar written before its own minute ended was the
 * forming one, and the live crons froze it. Days with none are left out; oldest
 * first within a ticker. Pre- and post-market bars count too. A bar stored
 * exactly a minute after its start is final.
 */
export async function partialDays(sql: Sql): Promise<PartialDay[]> {
  return (await withDbRetry(
    () => sql`
      SELECT ticker,
             to_char((timestamp AT TIME ZONE 'America/New_York')::date, 'YYYY-MM-DD') AS date,
             count(*)::int AS partial
      FROM etf_candles_1m
      WHERE ticker IN ('SPY', 'QQQ')
        AND inserted_at < timestamp + interval '1 minute'
      GROUP BY 1, 2
      ORDER BY 1, 2
    `,
    2,
    INDEX_DB_ATTEMPT_TIMEOUT_MS,
  )) as PartialDay[];
}

/** The `h5-days` command: every ticker's partial days and their counts. Reads only. */
export async function runH5Days(sql: Sql): Promise<CommandResult> {
  const days = await partialDays(sql);
  if (days.length === 0) {
    return {
      exitCode: EXIT_OK,
      lines: ['no ETF day has a bar stored before its minute closed'],
    };
  }
  const lines: string[] = [];
  for (const ticker of [...new Set(days.map((d) => d.ticker))]) {
    const mine = days.filter((d) => d.ticker === ticker);
    const total = mine.reduce((sum, d) => sum + d.partial, 0);
    lines.push(
      `${ticker}: ${mine.length} day(s) with a bar stored before its minute closed, ` +
        `${mine[0]?.date} to ${mine.at(-1)?.date}, ${total} bar(s)`,
      ...mine.map((d) => `  ${d.date}: ${d.partial} bar(s)`),
    );
  }
  return { exitCode: EXIT_OK, lines };
}

// ── The plan of a day ──────────────────────────────────────

const msOf = (row: { timestamp: string }): number => Date.parse(row.timestamp);

/**
 * The ETF bars to write for one day. `final` is UW's regular-session bars
 * (prices as UW sent them), `stored` the stored ones of the same window. A final
 * bar is planned when no bar is stored at its minute, or its open, high, low or
 * close differs (compared as numbers), or its volume is a number that differs
 * from the stored one. A final bar with no volume keeps the stored volume: UW
 * has none to put in its place. A stored bar UW has no bar for is not planned.
 * `upserts` are the final bars, oldest first; `unchanged` counts the final bars
 * that matched. Pure.
 */
export function planEtfDay({
  stored,
  final,
}: {
  stored: readonly EtfRow[];
  final: readonly EtfRow[];
}): { upserts: EtfRow[]; unchanged: number } {
  const storedAt = new Map(stored.map((r) => [msOf(r), r]));
  const upserts: EtfRow[] = [];
  let unchanged = 0;
  for (const bar of [...final].sort((a, b) => msOf(a) - msOf(b))) {
    const was = storedAt.get(msOf(bar));
    if (was === undefined) {
      upserts.push(bar);
      continue;
    }
    const volumeDiffers =
      bar.volume !== null &&
      (was.volume === null || Number(bar.volume) !== Number(was.volume));
    if (!ohlcDiffers(bar, was) && !volumeDiffers) {
      unchanged += 1;
    } else {
      upserts.push(bar.volume === null ? { ...bar, volume: was.volume } : bar);
    }
  }
  return { upserts, unchanged };
}

interface EtfRowDb {
  timestamp: Date | string;
  open: string | number;
  high: string | number;
  low: string | number;
  close: string | number;
  volume: string | number | bigint | null;
}

/** The ETF's stored bars of the day's regular session. */
async function readStoredEtf(
  sql: Sql,
  ticker: EtfTicker,
  day: string,
): Promise<EtfRow[]> {
  const { openIso, closeIso } = sessionWindowIso(day);
  const rows = (await withDbRetry(
    () => sql`
      SELECT timestamp, open, high, low, close, volume
      FROM etf_candles_1m
      WHERE ticker = ${ticker}
        AND timestamp >= ${openIso}::timestamptz
        AND timestamp < ${closeIso}::timestamptz
    `,
    2,
    INDEX_DB_ATTEMPT_TIMEOUT_MS,
  )) as EtfRowDb[];
  return rows.map((r) => ({
    ticker,
    timestamp: new Date(r.timestamp).toISOString(),
    open: Number(r.open),
    high: Number(r.high),
    low: Number(r.low),
    close: Number(r.close),
    volume: r.volume === null ? null : Number(r.volume),
  }));
}

interface IndexRowDb {
  timestamp: Date | string;
  open: string | number;
  high: string | number;
  low: string | number;
  close: string | number;
  volume: string | number | bigint;
  source: HistoryIndexRow['source'];
}

/** The index symbol's stored regular rows of the day, as the writer takes them. */
async function readIndexRows(
  sql: Sql,
  symbol: StoredSymbol,
  day: string,
): Promise<HistoryIndexRow[]> {
  const rows = (await withDbRetry(
    () => sql`
      SELECT timestamp, open, high, low, close, volume, source
      FROM index_candles_1m
      WHERE symbol = ${symbol}
        AND date = ${day}::date
        AND market_time = 'r'
      ORDER BY timestamp
    `,
    2,
    INDEX_DB_ATTEMPT_TIMEOUT_MS,
  )) as IndexRowDb[];
  return rows.map((r) => ({
    symbol,
    date: day,
    timestamp: new Date(r.timestamp).toISOString(),
    open: Number(r.open),
    high: Number(r.high),
    low: Number(r.low),
    close: Number(r.close),
    volume: Number(r.volume),
    market_time: 'r',
    source: r.source,
  }));
}

/** Why `toEtfRows` leaves a UW bar out, in the words the report uses for its count. */
const DROPPED_BARS = 'on another ET day, a repeated minute or malformed';

/** UW's final bars of a day: the regular session's, and how many of its bars the mapper left out. */
interface FinalBars {
  bars: EtfRow[];
  dropped: number;
}

/**
 * UW's one-minute answer for `ticker` on `day`, as the regular session's final
 * bars. Throws, with nothing written, on an error answer, an empty one, one at
 * UW's row cap (the day may be cut short) and one with no regular-session bar.
 */
async function fetchFinalBars(
  apiKey: string,
  ticker: EtfTicker,
  day: string,
  waitForSlot: () => Promise<void>,
): Promise<FinalBars> {
  const outcome = await fetchUwCandles(apiKey, ticker, day, waitForSlot);
  if (outcome.kind === 'error') {
    throw new Error(
      `UW ohlc ${ticker} ${day} failed (${outcome.status}): ${outcome.detail}`,
    );
  }
  if (outcome.kind === 'empty') {
    throw new Error(`UW sent no bars for ${ticker} ${day}`);
  }
  if (outcome.rows.length >= UW_CANDLE_LIMIT) {
    throw new Error(
      `UW's answer for ${ticker} ${day} holds ${outcome.rows.length} bars, its row cap: the day may be cut short`,
    );
  }
  const { rows, dropped } = toEtfRows(ticker, day, outcome.rows);
  const { openIso, closeIso } = sessionWindowIso(day);
  const [open, close] = [Date.parse(openIso), Date.parse(closeIso)];
  const bars: EtfRow[] = rows
    .filter((r) => {
      const ms = msOf(r);
      return ms >= open && ms < close;
    })
    .map((r) => ({ ...r, ticker }));
  if (bars.length === 0) {
    throw new Error(
      `UW sent no regular-session bar for ${ticker} ${day}` +
        (dropped > 0 ? ` (${dropped} bar(s) left out: ${DROPPED_BARS})` : ''),
    );
  }
  return { bars, dropped };
}

interface H5DayPlan {
  upserts: EtfRow[];
  unchanged: number;
  /** Planned bars with no stored bar at their minute. */
  added: number;
  /** Planned bars that replace a stored one. */
  replaced: number;
  /** The index rows to write: the stored row with the final volume. */
  indexUpdates: HistoryIndexRow[];
  /** Regular-session minutes UW had no bar for, and the session's minute count. */
  noBar: number;
  sessionMinutes: number;
  handCheck: string | null;
}

/** The planned bar whose close moved most from the stored one (the earliest on a tie), as a line to check by hand. */
function handCheckLine(
  upserts: readonly EtfRow[],
  storedAt: ReadonlyMap<number, EtfRow>,
): string | null {
  let best: EtfRow | undefined;
  let bestMove = -1;
  for (const bar of upserts) {
    const was = storedAt.get(msOf(bar));
    const move =
      was === undefined ? 0 : Math.abs(Number(bar.close) - Number(was.close));
    if (move > bestMove) {
      best = bar;
      bestMove = move;
    }
  }
  if (best === undefined) return null;
  const was = storedAt.get(msOf(best));
  const stored = (value: number | string | null | undefined): string =>
    was === undefined ? 'no bar' : String(value ?? 'none');
  return (
    `  hand-check, close stored -> final: ${ctClock(msOf(best))} ` +
    `${was === undefined ? 'no bar' : Number(was.close)} -> ${best.close}, ` +
    `volume ${stored(was?.volume)} -> ${best.volume ?? 'none'}`
  );
}

/**
 * Plan one day: the ETF bars (`planEtfDay`) and the index rows whose volume is
 * not UW's final volume for the minute. Only a minute UW sent a volume for
 * counts: where UW's volume is NULL the ETF keeps its stored (possibly partial)
 * volume and the index row keeps its own, the rule the live and settle writers
 * follow (ETF volume unless NULL, else the stored row's). Reads the database,
 * writes nothing.
 */
async function planH5Day(
  sql: Sql,
  input: {
    ticker: EtfTicker;
    symbol: StoredSymbol;
    day: string;
    final: EtfRow[];
  },
): Promise<H5DayPlan> {
  const { ticker, symbol, day, final } = input;
  const stored = await readStoredEtf(sql, ticker, day);
  const { upserts, unchanged } = planEtfDay({ stored, final });
  const storedAt = new Map(stored.map((r) => [msOf(r), r]));

  const volumes = new Map<number, number>();
  for (const bar of final) {
    if (bar.volume !== null) volumes.set(msOf(bar), Number(bar.volume));
  }
  const indexUpdates = (await readIndexRows(sql, symbol, day))
    .filter((row) => {
      const volume = volumes.get(Date.parse(row.timestamp));
      return volume !== undefined && volume !== row.volume;
    })
    .map((row) => ({
      ...row,
      volume: volumes.get(Date.parse(row.timestamp)) as number,
    }));

  const finalMinutes = new Set(final.map(msOf));
  const session = regularMinutes(day);
  const added = upserts.filter((r) => !storedAt.has(msOf(r))).length;
  return {
    upserts,
    unchanged,
    added,
    replaced: upserts.length - added,
    indexUpdates,
    noBar: session.filter((m) => !finalMinutes.has(m)).length,
    sessionMinutes: session.length,
    handCheck: handCheckLine(upserts, storedAt),
  };
}

// ── The command ────────────────────────────────────────────

type DayStatus =
  | 'would-write'
  | 'written'
  | 'unchanged'
  | 'stranded'
  | 'failed';

interface DayResult {
  status: DayStatus;
  lines: string[];
}

interface DayInput {
  sql: Sql;
  ticker: EtfTicker;
  symbol: StoredSymbol;
  day: string;
  final: FinalBars;
  apply: boolean;
}

/** The ETF backup's file: beside the index backup and manifest, in the history folder. */
const etfBackupFile = (ticker: EtfTicker, day: string): string =>
  join(
    historyBackupDir(),
    `${ticker}-${day}-h5-etf-${stampOf(new Date())}.jsonl`,
  );

/** Plan one day and, with `apply`, back it up, write it and commit. Never rejects. */
async function runDay(input: DayInput): Promise<DayResult> {
  const { sql, ticker, symbol, day, final, apply } = input;
  const head = `${ticker} ${day}`;
  let plan: H5DayPlan;
  try {
    plan = await planH5Day(sql, { ticker, symbol, day, final: final.bars });
  } catch (err) {
    return {
      status: 'failed',
      lines: [`${head}: FAILED while planning: ${errorText(err)}`],
    };
  }
  const extra = [
    ...(plan.noBar > 0
      ? [
          `  UW had no bar for ${plan.noBar} of ${plan.sessionMinutes} session minute(s)`,
        ]
      : []),
    ...(final.dropped > 0
      ? [`  left out ${final.dropped} UW bar(s): ${DROPPED_BARS}`]
      : []),
    ...(plan.handCheck === null ? [] : [plan.handCheck]),
  ];
  const etfCounts = `(${plan.added} added, ${plan.replaced} replaced), ${plan.unchanged} unchanged`;

  if (plan.upserts.length === 0 && plan.indexUpdates.length === 0) {
    // Nothing to write is also what a day looks like after a run wrote it and
    // died before its commit: look for that run (its manifest names the index
    // symbol, not the ETF).
    const stranded = await strandedCheck('h5', symbol, day, head);
    return {
      status: stranded.status === 'clear' ? 'unchanged' : stranded.status,
      lines: [
        `${head}: nothing to write (${plan.unchanged} ETF bar(s) already final, ${symbol} volumes already match)`,
        ...extra,
        ...stranded.lines,
      ],
    };
  }
  if (!apply) {
    return {
      status: 'would-write',
      lines: [
        `${head}: would write ${plan.upserts.length} ETF bar(s) ${etfCounts}; ` +
          `would give ${plan.indexUpdates.length} ${symbol} row(s) the final volume`,
        ...extra,
      ],
    };
  }

  let manifestFile: string | null = null;
  let etfLanded: { inserted: number; updated: number };
  let indexLanded: number;
  try {
    const etfFile = etfBackupFile(ticker, day);
    const planned = plan.upserts.map((r) => r.timestamp);
    const backedUp = await readEtfBackupRows(sql, ticker, planned);
    await writeBackup(historyBackupDir(), etfFile, backedUp, ETF_BACKUP_SHAPE);
    const present = new Set(backedUp.map((r) => r.timestamp));
    manifestFile = (
      await backupIndexDay(sql, {
        kind: 'h5',
        symbol,
        date: day,
        plannedMinutes: plan.indexUpdates.map((r) => r.timestamp),
        extra: {
          etfTicker: ticker,
          etfBackup: etfFile,
          etfInsertedMinutes: planned.filter((m) => !present.has(m)),
        },
      })
    ).manifestFile;
    etfLanded = await upsertEtfBars(sql, plan.upserts);
    const written = await writeIndexRows(sql, plan.indexUpdates, {
      fence: 'TRUE', // unfenced: whatever the row's source, it takes the ETF's volume
      writer: HISTORY_WRITERS.h5,
    });
    indexLanded = written.inserted + written.updated;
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
    };
  }
  // What the database says it wrote; both are shown against the plan's.
  const etfWrote = etfLanded.inserted + etfLanded.updated;
  return {
    status: 'written',
    lines: [
      `${head}: wrote ${etfWrote} ETF bar(s) ` +
        `(${etfLanded.inserted} added, ${etfLanded.updated} replaced), ${plan.unchanged} unchanged` +
        (etfWrote === plan.upserts.length
          ? ''
          : `, the plan had ${plan.upserts.length}`) +
        `; gave ${indexLanded} ${symbol} row(s) the final volume` +
        (indexLanded === plan.indexUpdates.length
          ? ''
          : `, the plan had ${plan.indexUpdates.length}`) +
        ' (volume only, not a revision)',
      ...extra,
      `  manifest ${manifestFile}`,
    ],
  };
}

export interface H5Options {
  ticker: EtfTicker;
  /** First ET day of the range, `YYYY-MM-DD` (the same as `to` for one day). */
  from: string;
  to: string;
  apply: boolean;
  /** The UW key, which the CLI reads from `UW_API_KEY`. */
  apiKey: string;
  /** Takes each day's lines as the day finishes, then the summary (see `runLog`). */
  emit?: EmitLines;
}

/** The trading days of the range, or the reason there are none. */
function daysOf(
  from: string,
  to: string,
): { days: string[] } | { problem: string } {
  try {
    return { days: selectDates({ from, to }).dates };
  } catch {
    return { problem: `no trading day from ${from} to ${to}.` };
  }
}

/**
 * The `h5` command over the trading days of `from`..`to`, oldest first. Every
 * day is a dry run unless `apply`. Checked before the run and again before each
 * day, dry run or not: the market-hours window (08:15-15:30 CT on a weekday;
 * H5 calls no Schwab, so not the Schwab one), because every run calls UW and
 * those calls compete with the live crons for the key's concurrency cap; and
 * the switch floor. A refusal ends the run with the days before it kept and
 * the rest listed as not run: exit 3, or exit 1 when a day before it failed
 * (`stoppedResult`), so the stop does not hide it. A range with no trading day
 * is exit 2, before any guard. One day's failure (a UW error, a capped, empty
 * or regular-session-less answer, a rejected write) is listed and the run goes
 * on: exit 1 at the end. A day that plans nothing to write looks for a stranded
 * run of its own (`strandedCheck`: an h5 manifest of the index symbol and day
 * that never committed and was not undone, with no later one): it is named with
 * the manifest and its undo, counts as bad, and the run ends with exit 1, dry
 * run or not. Never rejects for a day. A floor read rejected before a day ends
 * the run with exit 1, the lines so far, the reason and the days not run; one
 * rejected before the run starts propagates (nothing was done yet, and the CLI
 * ends with exit 1).
 *
 * With `emit`, each day's lines and then the summary are handed to it as soon
 * as they are final (`runLog`); the returned `lines` hold all of them, and a
 * refusal or a stop after them.
 */
export async function runH5(
  sql: Sql,
  { ticker, from, to, apply, apiKey, emit }: H5Options,
): Promise<CommandResult> {
  const range = daysOf(from, to);
  if ('problem' in range) {
    return { exitCode: EXIT_BAD_ARGS, lines: [range.problem] };
  }
  const { days } = range;

  // The clock guard applies to a dry run too: the day's UW call is the reason
  // for it, and a dry run makes the same calls.
  const refusal =
    historyGuard({ fetchesSchwab: false }) ??
    checkDates(days, await readSwitchFloor(sql));
  if (refusal !== null) return stoppedResult([refusal]);

  const symbol = indexSymbolOf(ticker);
  const waitForSlot = createRequestThrottle(UW_REQUESTS_PER_MINUTE);
  const { lines, report } = runLog(emit);
  const counts: Record<DayStatus, number> = {
    'would-write': 0,
    written: 0,
    unchanged: 0,
    stranded: 0,
    failed: 0,
  };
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
      return stoppedResult(
        [
          ...lines,
          `Stopped before ${day}: ${stop}`,
          `Not run: ${days.slice(i).join(', ')}`,
        ],
        counts.failed + counts.stranded,
      );
    }

    let result: DayResult;
    try {
      const final = await fetchFinalBars(apiKey, ticker, day, waitForSlot);
      result = await runDay({ sql, ticker, symbol, day, final, apply });
    } catch (err) {
      result = {
        status: 'failed',
        lines: [`${ticker} ${day}: FAILED, nothing written: ${errorText(err)}`],
      };
    }
    counts[result.status]++;
    // Printed now, not when the run returns: a run that is killed part-way has
    // already shown every day it finished, manifest included.
    report(result.lines);
  }

  report([
    `${ticker} h5 ${days[0]} to ${days.at(-1)}: ${days.length} day(s): ` +
      (apply
        ? `${counts.written} written, ${counts.unchanged} unchanged`
        : `${counts['would-write']} would write, ${counts.unchanged} unchanged`) +
      `, ${counts.failed} failed` +
      strandedTail(counts.stranded),
    ...(apply
      ? []
      : ['DRY RUN: nothing written. Re-run with --apply to write.']),
  ]);
  const bad = counts.failed + counts.stranded;
  return { exitCode: bad > 0 ? EXIT_FAILED : EXIT_OK, lines };
}
