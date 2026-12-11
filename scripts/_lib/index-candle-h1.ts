/**
 * H1 of the index-candle history tools (scripts/index-candle-history.ts `h1`;
 * spec docs/superpowers/specs/2026-12-05-index-candles-schwab-design.md, Phase
 * 7; plan docs/superpowers/plans/2026-12-08-index-candles-history.md, Task 4):
 * the days from 2026-10-12 up to the one before the live cron's switch get
 * Schwab's own one-minute bars in place of the fitted and fallback ones.
 *
 *   loadSchwabDay    a day's bars from the file saved in the main checkout's
 *                    docs/tmp/spx-candle-repair/schwab-1m/ (10-12 to 12-04), or
 *                    null when there is none.
 *   fetchSchwabDay   one /pricehistory call for a day with no file, saved there
 *                    as a file in the same format before anything else uses it.
 *   planH1Day        the day through `planSettleSession` (`nullSource:
 *                    'replace'`: most stored rows here have a NULL `source`),
 *                    with the ETF bars for trust and volume and the stored rows
 *                    read from the database. Writes nothing.
 *   runH1            the command: guards, then per day the file or the fetch,
 *                    the plan and (with `apply`) the backup, the fenced write
 *                    and the commit.
 *
 * What a day does (the order is Task 3's, in index-candle-history.ts): every
 * backup file, then the manifest (`committed: false`), then
 * `writeIndexRows(plan.rows, { fence: HISTORY_FENCE, writer: 'history-h1' })`,
 * then `commitManifest`. A day Schwab's bars do not complete (a minute missing,
 * an untrusted flat run) writes nothing and ends the run with exit 1, listing
 * `missing`, `untrusted` and `haltMinutes`. A day whose every planned row is
 * already `schwab` writes nothing, backs nothing up and is not a failure: a
 * re-run is harmless, and no manifest says the day changed when it did not.
 *
 * Every clock time this prints is Central time, labelled CT.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { NeonQueryFunction } from '@neondatabase/serverless';
import { Redis } from '@upstash/redis';

import { sessionWindowIso } from '../../api/_lib/closed-buckets.js';
import { withDbRetry } from '../../api/_lib/db.js';
import {
  INDEX_SYMBOLS,
  type EtfBar,
  type StoredBar,
  type StoredSymbol,
} from '../../api/_lib/index-bar-rules.js';
import {
  INDEX_DB_ATTEMPT_TIMEOUT_MS,
  readSwitchFloor,
  writeIndexRows,
} from '../../api/_lib/index-candles-write.js';
import {
  planSettleSession,
  type SettleSessionPlan,
} from '../../api/_lib/index-candles-settle.js';
import {
  SettleFailure,
  fetchWindow,
  parsePriceHistory,
  pricehistoryPath,
  type SettleCandle,
} from '../../api/_lib/schwab-minute-bars.js';
import { getETTime } from '../../src/utils/timezone.js';
import {
  EXIT_BAD_ARGS,
  EXIT_FAILED,
  EXIT_OK,
  selectDates,
} from './backfill-cli.mjs';
import { backupDirFromGit } from './backup-dir-from-git.mjs';
import { ctClock, minuteRuns } from './ct-clock.js';
import {
  HISTORY_FENCE,
  HISTORY_WRITERS,
  SCHWAB_FENCE_CAUSE,
  backupIndexDay,
  checkDates,
  commitManifest,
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
import {
  SCHWAB_BASE,
  getSchwabAccessToken,
  readSchwabEnv,
  redactBody,
  schwabCronsBusyRefusal,
} from './schwab-local.mjs';

type Sql = NeonQueryFunction<false, false>;

/** The first day H1 covers: the first with Schwab's saved bars. */
export const H1_FIRST_DAY = '2026-10-12';

/** What `source` says about a saved file, the same as the 11-27 and 12-05 captures. */
const FILE_SOURCE = 'schwab pricehistory minute 1';

const FETCH_TIMEOUT_MS = 30_000;

/** This module's folder, where git is asked for the main checkout. */
const HERE = dirname(fileURLToPath(import.meta.url));

function configOf(symbol: string): (typeof INDEX_SYMBOLS)[number] {
  const cfg = INDEX_SYMBOLS.find((s) => s.stored === symbol);
  if (cfg === undefined) {
    throw new Error(`symbol ${JSON.stringify(symbol)} is not SPX or NDX`);
  }
  return cfg;
}

// ── Schwab's day files ─────────────────────────────────────

/**
 * The main checkout's docs/tmp/spx-candle-repair/schwab-1m/, where the saved
 * days are. Found through git like the history folder, so a worktree reads and
 * writes the main checkout's. Throws when git cannot name it.
 */
function schwabFilesDir(): string {
  return join(backupDirFromGit(HERE), 'schwab-1m');
}

const fileNameOf = (symbol: StoredSymbol, date: string): string =>
  `${symbol}-${date}-schwab1m.json`;

/**
 * A day's bars from its saved file `<dir>/<SYM>-<date>-schwab1m.json`: every
 * candle in it, the extended-hours and 16:00 ET bars of the older files too
 * (the plan windows them out). Null when there is no file. Throws, naming the
 * file, when it is not JSON, is for another symbol (`symbol` there is `$SPX` or
 * `$NDX`) or another date, or holds no usable candle or a malformed one: a
 * saved file is ours, so a bad candle in it means the file is damaged.
 */
export async function loadSchwabDay(
  symbol: StoredSymbol,
  date: string,
  dir: string,
): Promise<SettleCandle[] | null> {
  const expected = configOf(symbol).schwab;
  const file = join(dir, fileNameOf(symbol, date));
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  const meta = (doc !== null && typeof doc === 'object' ? doc : {}) as Record<
    string,
    unknown
  >;
  if (meta.symbol !== expected) {
    throw new Error(
      `${file} is for symbol ${JSON.stringify(meta.symbol)}, not ${expected}`,
    );
  }
  if (meta.date !== date) {
    throw new Error(
      `${file} is for date ${JSON.stringify(meta.date)}, not ${date}`,
    );
  }
  try {
    const parsed = parsePriceHistory(doc);
    if (parsed.malformed > 0) {
      throw new Error(`${parsed.malformed} malformed candle(s)`);
    }
    return parsed.candles;
  } catch (err) {
    throw new Error(
      `${file} is unusable: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

/**
 * One minute `/pricehistory` call for `symbol` on `date`
 * (`needExtendedHoursData=false`), for a day with no saved file. The answer is
 * saved first, as `<schwab-1m>/<SYM>-<date>-schwab1m.json` in the saved files'
 * format (`{ symbol, date, fetchedAt, source, candles }`), written `wx`: a file
 * that appeared meanwhile is never overwritten, the call throws instead. Only
 * then are the candles returned. The token is read from the Redis the live
 * crons keep it in, so the caller must have passed `historyGuard` with
 * `fetchesSchwab`. Throws, with nothing saved, on missing settings, a login
 * that has lapsed, a failed or non-JSON answer, and an empty or unusable one
 * (a malformed candle included, as `loadSchwabDay` refuses it).
 */
export async function fetchSchwabDay(
  symbol: StoredSymbol,
  date: string,
): Promise<SettleCandle[]> {
  const cfg = configOf(symbol);
  const dir = schwabFilesDir();
  const env = readSchwabEnv();
  if (
    env.problem !== null ||
    env.redisUrl === undefined ||
    env.redisToken === undefined ||
    env.clientId === undefined ||
    env.clientSecret === undefined
  ) {
    throw new Error(env.problem ?? 'Missing Schwab or Redis settings');
  }
  const token = await getSchwabAccessToken(
    new Redis({ url: env.redisUrl, token: env.redisToken }),
    { clientId: env.clientId, clientSecret: env.clientSecret },
  );

  const { startMs, endMs } = fetchWindow([date]);
  const res = await fetch(
    `${SCHWAB_BASE}${pricehistoryPath(cfg.schwab, startMs, endMs)}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    },
  );
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(
      `Schwab pricehistory ${cfg.schwab} ${date} HTTP ${res.status}: ${redactBody(body)}`,
    );
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch (err) {
    throw new Error(
      `Schwab pricehistory ${cfg.schwab} ${date}: the answer is not JSON`,
      { cause: err },
    );
  }
  let parsed: ReturnType<typeof parsePriceHistory>;
  try {
    parsed = parsePriceHistory(body);
  } catch (err) {
    if (err instanceof SettleFailure) {
      throw new Error(
        `Schwab pricehistory ${cfg.schwab} ${date}: ${err.message}`,
        { cause: err },
      );
    }
    throw err;
  }
  // A candle the parser dropped could read as a halt minute and the day be
  // written with a hole, and the file saved below would be refused by
  // `loadSchwabDay` on the next run: the same refusal, before anything is saved.
  if (parsed.malformed > 0) {
    throw new Error(
      `Schwab pricehistory ${cfg.schwab} ${date} is unusable: ${parsed.malformed} malformed candle(s)`,
    );
  }

  // `parsePriceHistory` took the body as `{ candles: [...] }`, so this is the list.
  const { candles } = body as { candles: unknown[] };
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, fileNameOf(symbol, date)),
    JSON.stringify({
      symbol: cfg.schwab,
      date,
      fetchedAt: new Date().toISOString(),
      source: FILE_SOURCE,
      candles,
    }),
    { encoding: 'utf8', flag: 'wx' },
  );
  return parsed.candles;
}

// ── The plan of a day ──────────────────────────────────────

/** A minute worth checking by hand against a chart: what was stored and what Schwab has. */
export interface HandCheckRow {
  /** The minute's ET wall clock, `HH:MM`. */
  minuteEt: string;
  /** The same minute's start, ISO: what the printed CT time is read from. */
  minuteIso: string;
  /** The stored close before this run, or null when no row was stored. */
  stored: number | null;
  /** Schwab's close, the one the run writes. */
  schwab: number;
}

export interface H1DayPlan {
  plan: SettleSessionPlan;
  /**
   * Two rows, the open minute (the first planned one) and the day's
   * highest-close minute (the earliest, on a tie); empty when the day is
   * incomplete.
   */
  handCheck: HandCheckRow[];
  /**
   * Planned rows whose stored row is already `schwab`: `HISTORY_FENCE` keeps
   * them as they are. `plan.rows.length - alreadySchwab` rows are written.
   */
  alreadySchwab: number;
}

interface StoredRowDb {
  timestamp: Date | string;
  open: string | number;
  high: string | number;
  low: string | number;
  close: string | number;
  volume: string | number;
  source: StoredBar['source'];
}

interface EtfRowDb {
  timestamp: Date | string;
  open: string | number;
  high: string | number;
  low: string | number;
  close: string | number;
  volume: string | number | null;
}

/** The day's stored regular rows, keyed by the bar's start in epoch ms. */
async function readStored(
  sql: Sql,
  symbol: StoredSymbol,
  date: string,
): Promise<Map<number, StoredBar>> {
  const rows = (await withDbRetry(
    () => sql`
      SELECT timestamp, open, high, low, close, volume, source
      FROM index_candles_1m
      WHERE symbol = ${symbol}
        AND date = ${date}::date
        AND market_time = 'r'
    `,
    2,
    INDEX_DB_ATTEMPT_TIMEOUT_MS,
  )) as StoredRowDb[];
  return new Map(
    rows.map((r) => {
      const ts = new Date(r.timestamp).getTime();
      return [
        ts,
        {
          ts,
          open: Number(r.open),
          high: Number(r.high),
          low: Number(r.low),
          close: Number(r.close),
          volume: Number(r.volume),
          source: r.source,
        },
      ];
    }),
  );
}

/** The ETF's bars of the day's regular session, keyed by the bar's start. A NULL volume stays NULL. */
async function readEtf(
  sql: Sql,
  etf: string,
  date: string,
): Promise<Map<number, EtfBar>> {
  const { openIso, closeIso } = sessionWindowIso(date);
  const rows = (await withDbRetry(
    () => sql`
      SELECT timestamp, open, high, low, close, volume
      FROM etf_candles_1m
      WHERE ticker = ${etf}
        AND timestamp >= ${openIso}::timestamptz
        AND timestamp < ${closeIso}::timestamptz
    `,
    2,
    INDEX_DB_ATTEMPT_TIMEOUT_MS,
  )) as EtfRowDb[];
  return new Map(
    rows.map((r) => {
      const ts = new Date(r.timestamp).getTime();
      return [
        ts,
        {
          ts,
          open: Number(r.open),
          high: Number(r.high),
          low: Number(r.low),
          close: Number(r.close),
          volume: r.volume === null ? null : Number(r.volume),
        },
      ];
    }),
  );
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

function handCheckRows(
  plan: SettleSessionPlan,
  stored: ReadonlyMap<number, StoredBar>,
): HandCheckRow[] {
  const open = plan.rows[0];
  if (open === undefined) return [];
  const highest = plan.rows.reduce((a, r) => (r.close > a.close ? r : a), open);
  return [open, highest].map((row) => {
    const ms = Date.parse(row.timestamp);
    const et = getETTime(new Date(ms));
    return {
      minuteEt: `${pad2(et.hour)}:${pad2(et.minute)}`,
      minuteIso: row.timestamp,
      stored: stored.get(ms)?.close ?? null,
      schwab: row.close,
    };
  });
}

/**
 * Plan one day: `planSettleSession` over Schwab's `bars`, the ETF bars
 * (`etf_candles_1m`: SPY for SPX, QQQ for NDX) that decide trust and supply the
 * volume, and the day's stored regular rows, with `nullSource: 'replace'`.
 * Reads the database, writes nothing. `date` must be a trading day.
 */
export async function planH1Day(
  sql: Sql,
  input: {
    symbol: StoredSymbol;
    date: string;
    bars: readonly SettleCandle[];
  },
): Promise<H1DayPlan> {
  const { symbol, date, bars } = input;
  const cfg = configOf(symbol);
  const stored = await readStored(sql, symbol, date);
  const etf = await readEtf(sql, cfg.etf, date);
  const plan = planSettleSession({
    symbol,
    day: date,
    bars,
    etf,
    stored,
    nullSource: 'replace',
  });
  const alreadySchwab = plan.rows.filter(
    (r) => stored.get(Date.parse(r.timestamp))?.source === 'schwab',
  ).length;
  return { plan, handCheck: handCheckRows(plan, stored), alreadySchwab };
}

// ── What the command prints ────────────────────────────────

const priceText = (value: number | null): string =>
  value === null ? 'no row' : String(value);

function handCheckLine(rows: readonly HandCheckRow[]): string {
  const labels = ['open', 'highest close'];
  const cells = rows.map(
    (row, i) =>
      `${ctClock(Date.parse(row.minuteIso))} (${labels[i]}) ` +
      `${priceText(row.stored)} -> ${row.schwab}`,
  );
  return `  hand-check, close stored -> schwab: ${cells.join('; ')}`;
}

// ── The command ────────────────────────────────────────────

type DayStatus =
  | 'would-write'
  | 'written'
  | 'unchanged'
  | 'incomplete'
  | 'stranded'
  | 'failed';

interface DayResult {
  status: DayStatus;
  lines: string[];
  /** On a written day: the rows the plan had to write and the rows the write landed. */
  rows?: { planned: number; landed: number };
}

const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/** The refusal to stop on before a day, or null. A dry run is refused only when it would call Schwab. */
function clockRefusal(apply: boolean, fetchesSchwab: boolean): string | null {
  if (apply) return historyGuard({ fetchesSchwab });
  return fetchesSchwab ? schwabCronsBusyRefusal({ offerFlag: false }) : null;
}

interface DayInput {
  sql: Sql;
  symbol: StoredSymbol;
  day: string;
  bars: SettleCandle[];
  origin: string;
  /** The saved file `bars` came from, or was just saved to. */
  file: string;
  apply: boolean;
}

/** Plan one day and, with `apply`, back it up, write it and commit. Never rejects. */
async function runDay(input: DayInput): Promise<DayResult> {
  const { sql, symbol, day, bars, origin, file, apply } = input;
  const head = `${symbol} ${day} (${origin})`;
  let planned: H1DayPlan;
  try {
    planned = await planH1Day(sql, { symbol, date: day, bars });
  } catch (err) {
    return {
      status: 'failed',
      lines: [`${head}: FAILED while planning: ${errorText(err)}`],
    };
  }
  const { plan, handCheck, alreadySchwab } = planned;

  if (plan.status === 'incomplete') {
    const lines = [
      `${head}: INCOMPLETE, nothing written: ${plan.missing.length} minute(s) missing, ` +
        `${plan.untrusted.length} untrusted, ${plan.zeroBars} all-zero bar(s)`,
    ];
    if (plan.missing.length > 0) {
      lines.push(`  missing: ${minuteRuns(plan.missing)}`);
    }
    if (plan.untrusted.length > 0) {
      lines.push(`  untrusted: ${minuteRuns(plan.untrusted)}`);
    }
    if (plan.haltMinutes.length > 0) {
      lines.push(`  halt minutes: ${minuteRuns(plan.haltMinutes)}`);
    }
    // fetchSchwabDay saves the answer before it is judged, so a short one stays:
    // every re-run reads the file and says INCOMPLETE until the file is deleted.
    lines.push(
      `  Schwab's answer for this day is saved in ${file} and every run reads it. ` +
        'If Schwab sent too few bars, delete that file: the next run fetches the day again.',
    );
    return { status: 'incomplete', lines };
  }

  const toWrite = plan.rows.length - alreadySchwab;
  const detail = [
    `${plan.rows.length} planned`,
    `${alreadySchwab} already schwab, kept`,
    ...(plan.revisedSchwab.length > 0
      ? [`${plan.revisedSchwab.length} of those differ from Schwab's file`]
      : []),
  ].join(', ');
  const extra = [
    ...(plan.haltMinutes.length > 0
      ? [`  halt minutes: ${minuteRuns(plan.haltMinutes)}`]
      : []),
    handCheckLine(handCheck),
  ];

  if (toWrite === 0) {
    // Nothing to write is also what a day looks like after a run wrote it and
    // died before its commit: look for that run.
    const stranded = await strandedCheck('h1', symbol, day, head);
    return {
      status: stranded.status === 'clear' ? 'unchanged' : stranded.status,
      lines: [
        `${head}: nothing to write (${detail})`,
        ...extra,
        ...stranded.lines,
      ],
    };
  }
  if (!apply) {
    return {
      status: 'would-write',
      lines: [`${head}: would write ${toWrite} row(s) (${detail})`, ...extra],
    };
  }

  let manifestFile: string | null = null;
  let landed: number;
  try {
    manifestFile = (
      await backupIndexDay(sql, {
        kind: 'h1',
        symbol,
        date: day,
        plannedMinutes: plan.rows.map((r) => r.timestamp),
      })
    ).manifestFile;
    const result = await writeIndexRows(sql, plan.rows, {
      fence: HISTORY_FENCE,
      writer: HISTORY_WRITERS.h1,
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
    };
  }
  return {
    status: 'written',
    lines: [
      // What the database says it wrote. A row another writer made `schwab`
      // after the plan is kept by the fence, so the count can fall short of
      // the plan's: both are shown, and the day is not failed for it.
      `${head}: wrote ${landed} row(s)` +
        (landed === toWrite ? '' : `, the plan had ${toWrite}`) +
        ` (${detail})`,
      ...extra,
      `  manifest ${manifestFile}`,
    ],
    rows: { planned: toWrite, landed },
  };
}

export interface H1Options {
  symbol: StoredSymbol;
  /** First ET day of the range, `YYYY-MM-DD` (the same as `to` for one day). */
  from: string;
  to: string;
  apply: boolean;
  /** Takes each day's lines as the day finishes, then the summary (see `runLog`). */
  emit?: EmitLines;
}

/** The trading days of the range, or the reason there are none. */
function daysOf(
  from: string,
  to: string,
): { days: string[] } | { problem: string } {
  if (from < H1_FIRST_DAY) {
    return {
      problem: `H1 starts on ${H1_FIRST_DAY}, the first day with Schwab's saved bars: ${from} is earlier.`,
    };
  }
  try {
    return { days: selectDates({ from, to }).dates };
  } catch {
    return { problem: `no trading day from ${from} to ${to}.` };
  }
}

/**
 * The `h1` command over the trading days of `from`..`to`, oldest first. Every
 * day is a dry run unless `apply`. Checked before the run and again before
 * each day (the clock, with the day's own need of Schwab, and the switch
 * floor): a refusal ends the run with the days before it kept and the rest
 * listed as not run: exit 3, or exit 1 when a day before it failed or was
 * incomplete (`stoppedResult`), so the stop does not hide it. A date before
 * `H1_FIRST_DAY` or a range with no trading day is exit 2, before any guard. A
 * day with a saved file calls no Schwab, so the Schwab-crons window does not
 * refuse it; a day with none is fetched (saved to its file), a dry run
 * included, and refused in that window.
 * One day's failure (a bad file, a failed fetch, an incomplete day, a rejected
 * write) is listed and the run goes on: exit 1 at the end. An incomplete day
 * names its saved file (a short answer is saved before it is judged, and every
 * run reads the file) and says deleting it makes the next run fetch the day
 * again. A written day whose write landed fewer rows than it planned (the fence
 * kept a row another writer had made `schwab` by then) is not failed, but the
 * summary adds how far short the run fell (`shortOfPlanLines`). A day that
 * plans nothing to write looks for a stranded run of its own (`strandedCheck`:
 * an h1 manifest of the day that never committed and was not undone, with no
 * later one that stands): such a day is named with the manifest and its undo,
 * counts as bad, and the run ends with exit 1, dry run or not. Never rejects
 * for a day. A floor read rejected before a day ends the run with exit 1, the
 * lines so far, the reason and the days not run; one rejected before the run
 * starts propagates (nothing was done yet, and the CLI ends with exit 1).
 *
 * With `emit`, each day's lines and then the summary are handed to it as soon
 * as they are final (`runLog`), so a run that is killed has printed the days it
 * finished. The returned `lines` hold all of them, and a refusal or a stop
 * after them.
 */
export async function runH1(
  sql: Sql,
  { symbol, from, to, apply, emit }: H1Options,
): Promise<CommandResult> {
  const range = daysOf(from, to);
  if ('problem' in range) {
    return { exitCode: EXIT_BAD_ARGS, lines: [range.problem] };
  }
  const { days } = range;

  const refusal =
    (apply ? historyGuard({ fetchesSchwab: false }) : null) ??
    checkDates(days, await readSwitchFloor(sql));
  if (refusal !== null) return stoppedResult([refusal]);

  const dir = schwabFilesDir();
  const { lines, report } = runLog(emit);
  const counts: Record<DayStatus, number> = {
    'would-write': 0,
    written: 0,
    unchanged: 0,
    incomplete: 0,
    stranded: 0,
    failed: 0,
  };
  const short: ShortOfPlan = { rows: 0, planned: 0, days: 0 };
  for (const [i, day] of days.entries()) {
    let bars: SettleCandle[] | null = null;
    let loadError: string | null = null;
    try {
      bars = await loadSchwabDay(symbol, day, dir);
    } catch (err) {
      loadError = errorText(err);
    }
    // A saved file that is refused is not replaced by a fetch: the operator
    // looks at the file.
    const fetchesSchwab = loadError === null && bars === null;

    // The floor read can be rejected (a dropped connection): the run stops
    // here with the days already done listed, their manifests included, not
    // with a bare abort that loses them.
    let stop: string | null;
    try {
      stop =
        clockRefusal(apply, fetchesSchwab) ??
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
      // An incomplete day makes the end of a full run exit 1 too.
      return stoppedResult(
        [
          ...lines,
          `Stopped before ${day}: ${stop}`,
          `Not run: ${days.slice(i).join(', ')}`,
        ],
        counts.incomplete + counts.stranded + counts.failed,
      );
    }

    let result: DayResult;
    if (loadError !== null) {
      result = {
        status: 'failed',
        lines: [`${symbol} ${day}: FAILED, nothing written: ${loadError}`],
      };
    } else {
      let origin = bars === null ? 'no saved file' : 'saved file';
      try {
        if (bars === null) {
          bars = await fetchSchwabDay(symbol, day);
          origin = 'fetched from Schwab and saved';
        }
        result = await runDay({
          sql,
          symbol,
          day,
          bars,
          origin,
          file: join(dir, fileNameOf(symbol, day)),
          apply,
        });
      } catch (err) {
        result = {
          status: 'failed',
          lines: [
            `${symbol} ${day} (${origin}): FAILED, nothing written: ${errorText(err)}`,
          ],
        };
      }
    }
    counts[result.status]++;
    if (result.rows !== undefined) {
      short.planned += result.rows.planned;
      if (result.rows.landed < result.rows.planned) {
        short.rows += result.rows.planned - result.rows.landed;
        short.days++;
      }
    }
    // Printed now, not when the run returns: a run that is killed part-way has
    // already shown every day it finished, manifest included.
    report(result.lines);
  }

  const bad = counts.incomplete + counts.stranded + counts.failed;
  report([
    `${symbol} h1 ${days[0]} to ${days.at(-1)}: ${days.length} day(s): ` +
      (apply
        ? `${counts.written} written, ${counts.unchanged} unchanged`
        : `${counts['would-write']} would write, ${counts.unchanged} unchanged`) +
      `, ${counts.incomplete} incomplete, ${counts.failed} failed` +
      strandedTail(counts.stranded),
    // A written day whose write landed fewer rows than it planned is not
    // passed off as complete: the summary says how far short the run fell.
    ...shortOfPlanLines(short, SCHWAB_FENCE_CAUSE),
    ...(apply
      ? []
      : ['DRY RUN: nothing written. Re-run with --apply to write.']),
  ]);
  return { exitCode: bad > 0 ? EXIT_FAILED : EXIT_OK, lines };
}
