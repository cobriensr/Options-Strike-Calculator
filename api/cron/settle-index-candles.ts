/**
 * GET /api/cron/settle-index-candles
 *
 * The nightly settle of index_candles_1m from Schwab's own 1-minute `$SPX`
 * and `$NDX` bars (symbols SPX and NDX). Spec:
 * docs/superpowers/specs/2026-12-05-index-candles-schwab-design.md, section 4.
 * It runs once a weekday at 21:10 UTC (16:10 ET in winter, 17:10 ET in
 * summer), after the close in both regimes; Schwab's bars of the day are final
 * by 15:01:30 CT (the 12-07 probe). `isTradingDayET` skips weekends and
 * holidays.
 *
 * The floor. A run never touches a session before the first one the switched
 * live cron (fetch-spx-candles-1m) wrote: `MIN(date)` of its rows in the
 * revision log. Earlier sessions belong to the history runbooks and their
 * backups. With no such row yet the run does nothing.
 *
 * Two passes per symbol, from one /pricehistory request over every session in
 * play (`fetchWindow`), split by session (`sessionBars`):
 *   - The fill pass, on the run's own session (when it is a trading day):
 *     Schwab's trusted, closed bars written only into minutes that are
 *     missing or stored 'etf_live' (`planFillPass`). A minute it can't fill
 *     stays as it is and is not an alert: the next evening's settle takes it.
 *   - The settle pass, on the 5 sessions before the run's ET date
 *     (`settleSessions`, main's rule): a complete session is replaced minute
 *     for minute with Schwab's bars, volume from etf_candles_1m
 *     (`planSettleSession`). An incomplete one writes nothing.
 * The fill pass is written first, so a later failure can't hold back the
 * day's healed minutes from the 21:30 and 21:45 readers.
 *
 * Fences. Every write is a `bulkUpsert` through the revision log
 * (index_candles_1m_revisions, writer 'settle-index-candles'), one statement
 * per symbol and session: a row is rewritten, and logged, only when a value
 * differs. The fill pass only overwrites 'etf_live' rows; the settle overwrites
 * any row with a source, never a NULL-source row (written before migration
 * #216), which the plan leaves out anyway.
 *
 * Alerts reach the owner once per symbol, kind and session
 * (`alertOncePerSession`, a 10-day marker, since a session stays in the
 * window for 5 evenings): an incomplete session, a stored Schwab bar the
 * settle revised (live readers saw the old one), and a late-healed session
 * (fallback or missing minutes its own fill pass could not fill). The last
 * two fire only once the session's write landed.
 *
 * How a run fails, and how that shows (R4):
 *   - A read rejects (the floor, the stored rows, the ETF bars): the run
 *     throws, so the wrapper sends an error check-in and a Sentry exception,
 *     and nothing is fetched or written.
 *   - A lapsed Schwab login fails the symbol with `schwab_logged_out` and no
 *     exception (api/_lib/schwab.ts reports the lapse itself; the error
 *     check-in is the signal). Any other Schwab failure (an error answer, a
 *     throw, an empty or malformed body) and a throw from our own parse or
 *     plan code fail the symbol and are captured once, tagged with it.
 *   - A rejected write fails the symbol, is captured, and stops its later
 *     writes; the other symbol still runs.
 *   - A throw from an alert is captured with stage 'monitoring' and does not
 *     fail the symbol: its rows already landed.
 * Status: `deriveCronStatus` over the two symbols ('error' when both failed),
 * then 'partial' when any session was incomplete.
 *
 * `?force=1` skips the time gate (CRON_SECRET is still required); a forced run
 * on a non-trading day settles the 5 sessions before it and fills nothing.
 *
 * Storage: index_candles_1m (`source` and index_candles_1m_revisions:
 * migration #216), UNIQUE (symbol, date, timestamp).
 *
 * Environment: CRON_SECRET, and the owner's Schwab login (its tokens live in
 * Redis).
 */

import { Sentry } from '../_lib/sentry.js';
import logger from '../_lib/logger.js';
import { getDb, withDbRetry } from '../_lib/db.js';
import { neonDateStr } from '../_lib/db-date.js';
import { schwabFetch, type ApiResult } from '../_lib/schwab-fetch.js';
import { bulkUpsert } from '../_lib/bulk-upsert.js';
import { isTradingDayET } from '../_lib/cron-helpers.js';
import {
  deriveCronStatus,
  withCronInstrumentation,
  type CronResult,
} from '../_lib/cron-instrumentation.js';
import { settleSessions } from '../_lib/market-internals-settle.js';
import {
  SettleFailure,
  fetchWindow,
  parsePriceHistory,
  pricehistoryPath,
  sessionBars,
  type SettleCandle,
  type SettleFailureKind,
} from '../_lib/schwab-minute-bars.js';
import {
  INDEX_ROW_COLUMNS,
  INDEX_SYMBOLS,
  type BarSource,
  type EtfBar,
  type IndexBarRow,
  type StoredBar,
  type StoredSymbol,
} from '../_lib/index-bar-rules.js';
import {
  planFillPass,
  planSettleSession,
  type SettleSessionPlan,
} from '../_lib/index-candles-settle.js';
import { alertOncePerSession } from '../_lib/index-candle-alerts.js';
import { isTradingDay } from '../../src/data/marketHours.js';
import { getETDateStr } from '../../src/utils/timezone.js';

const JOB = 'settle-index-candles';

/** The live cron: its first row in the revision log sets the floor. */
const LIVE_WRITER = 'fetch-spx-candles-1m';

// Per-attempt budget for each Neon call (the three reads, each write).
const DB_ATTEMPT_TIMEOUT_MS = 10_000;

const LOGGED_OUT = 'schwab_logged_out';

/** Columns a conflicting row takes from the write (the live cron's too). */
const UPDATE_COLUMNS = [
  'open',
  'high',
  'low',
  'close',
  'volume',
  'market_time',
  'source',
] as const satisfies readonly (keyof IndexBarRow)[];

/** Which stored rows each pass may overwrite (see the header). */
const FILL_FENCE = "index_candles_1m.source = 'etf_live'";
const SETTLE_FENCE = 'index_candles_1m.source IS NOT NULL';

type SymbolConfig = (typeof INDEX_SYMBOLS)[number];
type SymbolFailure = SettleFailureKind | 'db_write';

// ── Types ───────────────────────────────────────────────────

/** A stored row as the driver returns it: DATE as a Date, NUMERIC and BIGINT as strings. */
interface StoredRowDb {
  symbol: StoredSymbol;
  date: Date | string;
  timestamp: Date | string;
  open: string | number;
  high: string | number;
  low: string | number;
  close: string | number;
  volume: string | number;
  source: BarSource | null;
}

/** An etf_candles_1m row as the driver returns it; `volume` is nullable. */
interface EtfRowDb {
  ticker: SymbolConfig['etf'];
  timestamp: Date | string;
  open: string | number;
  high: string | number;
  low: string | number;
  close: string | number;
  volume: string | number | null;
}

/** What one run works on, decided once from one clock read. */
interface RunInput {
  sql: ReturnType<typeof getDb>;
  nowMs: number;
  /** The run's own session, or NULL when it is not a trading day or is before the floor. */
  today: string | null;
  /** Every session in play, oldest first: the settle's, then `today`. */
  sessions: string[];
  startMs: number;
  endMs: number;
  /** Stored regular rows, keyed by `dayKey(symbol, day)`, then the bar's start. */
  stored: Map<string, Map<number, StoredBar>>;
  /** etf_candles_1m bars, keyed by `dayKey(ticker, ET day)`, then the bar's start. */
  etf: Map<string, Map<number, EtfBar>>;
}

/** One settle-pass session in the report. */
interface SessionReport {
  date: string;
  status: 'settled' | 'incomplete';
  /** Rows written (the planned rows: 0 when incomplete). */
  rows: number;
  /** ISO starts of the halt minutes the session counted as complete with. */
  haltMinutes: string[];
  missing: number;
  untrusted: number;
  zeroBars: number;
  revisedSchwab: number;
  healed: number;
}

/** Per-symbol result for the response body and the Axiom `meta`. */
interface SymbolReport {
  symbol: StoredSymbol;
  /** Fill pass: rows written into missing or 'etf_live' minutes of today. */
  filled: number;
  /** Fill pass: such minutes with no trusted Schwab bar, left as they are. */
  unfilled: number;
  /** Settle pass: sessions written in full. */
  settled: number;
  /** Settle pass: sessions not complete, so not written. */
  incomplete: number;
  /** Over the settled sessions. */
  haltMinutes: number;
  revisedSchwab: number;
  healed: number;
  /** Rows the writes inserted or changed (from the revision log). */
  stored: number;
  /** Candles of Schwab's answer dropped for a missing or non-finite field. */
  malformed: number;
  /** The settle-pass sessions planned: settled ones once written, incomplete ones always. */
  sessions: SessionReport[];
  failure?: SymbolFailure;
  /** The failure's message. */
  error?: string;
}

interface SettlePlan {
  day: string;
  plan: SettleSessionPlan;
}

interface SymbolPlans {
  fill: (ReturnType<typeof planFillPass> & { day: string }) | null;
  settles: SettlePlan[];
}

function emptyReport(symbol: StoredSymbol): SymbolReport {
  return {
    symbol,
    filled: 0,
    unfilled: 0,
    settled: 0,
    incomplete: 0,
    haltMinutes: 0,
    revisedSchwab: 0,
    healed: 0,
    stored: 0,
    malformed: 0,
    sessions: [],
  };
}

const dayKey = (name: string, day: string): string => `${name} ${day}`;

const isoList = (minutes: readonly number[]): string[] =>
  minutes.map((m) => new Date(m).toISOString());

// ── Reads ───────────────────────────────────────────────────

/**
 * The first session the switched live cron wrote, `YYYY-MM-DD`, or NULL when
 * it has written none. The log is append-only, so the floor never moves
 * forward once set.
 */
async function readFloor(sql: RunInput['sql']): Promise<string | null> {
  const rows = (await withDbRetry(
    () => sql`
      SELECT MIN(date) AS floor
      FROM index_candles_1m_revisions
      WHERE writer = ${LIVE_WRITER}
    `,
    2,
    DB_ATTEMPT_TIMEOUT_MS,
  )) as { floor: Date | string | null }[];
  // MIN over no rows is one row holding NULL.
  const floor = rows
    .map((r) => r.floor)
    .find((f): f is Date | string => f !== null);
  return floor === undefined ? null : neonDateStr(floor);
}

/**
 * The stored regular rows of both symbols for `sessions`, keyed by symbol and
 * `date` (the conflict key's own column), then the bar's start in epoch ms.
 * Prices and volume are read as numbers: the driver returns NUMERIC and BIGINT
 * as strings.
 */
async function readStored(
  sql: RunInput['sql'],
  sessions: readonly string[],
): Promise<RunInput['stored']> {
  const rows = (await withDbRetry(
    () => sql`
      SELECT symbol, date, timestamp, open, high, low, close, volume, source
      FROM index_candles_1m
      WHERE symbol = ANY(${INDEX_SYMBOLS.map((s) => s.stored)}::text[])
        AND date = ANY(${sessions}::date[])
        AND market_time = 'r'
    `,
    2,
    DB_ATTEMPT_TIMEOUT_MS,
  )) as StoredRowDb[];

  const byDay: RunInput['stored'] = new Map();
  for (const r of rows) {
    const ts = new Date(r.timestamp).getTime();
    bucket(byDay, dayKey(r.symbol, neonDateStr(r.date))).set(ts, {
      ts,
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume),
      source: r.source,
    });
  }
  return byDay;
}

/**
 * The SPY and QQQ bars of etf_candles_1m in the request window, keyed by
 * ticker and ET day, then the bar's start. The table has no date column, so
 * the window bounds the read. A NULL volume stays NULL: the planners read it
 * as "no ETF volume" and keep the stored row's.
 */
async function readEtf(
  sql: RunInput['sql'],
  startMs: number,
  endMs: number,
): Promise<RunInput['etf']> {
  const rows = (await withDbRetry(
    () => sql`
      SELECT ticker, timestamp, open, high, low, close, volume
      FROM etf_candles_1m
      WHERE ticker = ANY(${INDEX_SYMBOLS.map((s) => s.etf)}::text[])
        AND timestamp >= ${new Date(startMs).toISOString()}::timestamptz
        AND timestamp < ${new Date(endMs).toISOString()}::timestamptz
    `,
    2,
    DB_ATTEMPT_TIMEOUT_MS,
  )) as EtfRowDb[];

  const byDay: RunInput['etf'] = new Map();
  for (const r of rows) {
    const ts = new Date(r.timestamp).getTime();
    const day = getETDateStr(new Date(ts));
    bucket(byDay, dayKey(r.ticker, day)).set(ts, {
      ts,
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: r.volume === null ? null : Number(r.volume),
    });
  }
  return byDay;
}

/** The inner map of `outer` at `key`, created empty on first use. */
function bucket<V>(
  outer: Map<string, Map<number, V>>,
  key: string,
): Map<number, V> {
  let inner = outer.get(key);
  if (inner === undefined) {
    inner = new Map();
    outer.set(key, inner);
  }
  return inner;
}

// ── Per symbol ──────────────────────────────────────────────

/** Record the failure on `report`; capture it unless it is a lapsed login. */
function fail(
  report: SymbolReport,
  failure: SymbolFailure,
  err: unknown,
): SymbolReport {
  report.failure = failure;
  report.error = err instanceof Error ? err.message : String(err);
  logger.warn({ err, symbol: report.symbol, failure }, `${JOB}: symbol failed`);
  if (failure !== LOGGED_OUT) {
    Sentry.captureException(err, {
      tags: { cron: JOB, stage: failure, symbol: report.symbol },
    });
  }
  return report;
}

/**
 * Plan both passes for one symbol from its Schwab candles: the fill pass on
 * `run.today`, the settle on every other session, oldest first. Pure.
 */
function planSymbol(
  run: RunInput,
  cfg: SymbolConfig,
  candles: readonly SettleCandle[],
): SymbolPlans {
  const plans: SymbolPlans = { fill: null, settles: [] };
  for (const [day, bars] of sessionBars(candles, run.sessions).bySession) {
    const input = {
      symbol: cfg.stored,
      day,
      bars,
      etf: run.etf.get(dayKey(cfg.etf, day)) ?? new Map<number, EtfBar>(),
      stored:
        run.stored.get(dayKey(cfg.stored, day)) ?? new Map<number, StoredBar>(),
    };
    if (day === run.today) {
      plans.fill = { day, ...planFillPass({ ...input, nowMs: run.nowMs }) };
    } else {
      plans.settles.push({ day, plan: planSettleSession(input) });
    }
  }
  return plans;
}

/** One fenced write through the revision log; returns the rows it changed. */
async function writeRows(
  sql: RunInput['sql'],
  rows: readonly IndexBarRow[],
  fence: string,
): Promise<number> {
  const counts = await withDbRetry(
    () =>
      bulkUpsert({
        sql,
        table: 'index_candles_1m',
        columns: INDEX_ROW_COLUMNS,
        rows,
        conflictTarget: '(symbol, date, timestamp)',
        conflictUpdateColumns: UPDATE_COLUMNS,
        conflictWhere: fence,
        revisionLog: { table: 'index_candles_1m_revisions', writer: JOB },
      }),
    2,
    DB_ATTEMPT_TIMEOUT_MS,
  );
  return counts.inserted + counts.updated;
}

function sessionReport(
  { day, plan }: SettlePlan,
  status: SessionReport['status'],
): SessionReport {
  return {
    date: day,
    status,
    rows: plan.rows.length,
    haltMinutes: isoList(plan.haltMinutes),
    missing: plan.missing.length,
    untrusted: plan.untrusted.length,
    zeroBars: plan.zeroBars,
    revisedSchwab: plan.revisedSchwab.length,
    healed: plan.healed.length,
  };
}

/**
 * Write the fill pass, then each complete session, oldest first, counting
 * each write on `report` and adding each written session to `written` as it
 * lands, so a later rejection leaves both true to what was stored. The first
 * rejection stops the symbol's writes and propagates. Retries are idempotent:
 * the revision log's change guard skips a row that already holds the values.
 */
async function writePlans(
  sql: RunInput['sql'],
  plans: SymbolPlans,
  report: SymbolReport,
  written: SettlePlan[],
): Promise<void> {
  if (plans.fill !== null) {
    report.stored += await writeRows(sql, plans.fill.rows, FILL_FENCE);
    report.filled = plans.fill.filled;
  }
  for (const settle of plans.settles) {
    if (settle.plan.status !== 'complete') continue;
    report.stored += await writeRows(sql, settle.plan.rows, SETTLE_FENCE);
    written.push(settle);
    report.settled += 1;
    report.haltMinutes += settle.plan.haltMinutes.length;
    report.revisedSchwab += settle.plan.revisedSchwab.length;
    report.healed += settle.plan.healed.length;
  }
}

/**
 * The owner alerts for one symbol, each once per session: every incomplete
 * session, and a revised or late-healed session only once it was written.
 */
async function raiseAlerts(
  symbol: StoredSymbol,
  incomplete: readonly SettlePlan[],
  written: readonly SettlePlan[],
): Promise<void> {
  for (const { day, plan } of incomplete) {
    await alertOncePerSession({
      cron: JOB,
      kind: 'settle_incomplete',
      symbol,
      date: day,
      message: `${JOB}: ${symbol} session ${day} is incomplete, nothing written (${plan.missing.length} minutes missing, ${plan.untrusted.length} untrusted)`,
      extra: {
        missing: isoList(plan.missing),
        untrusted: isoList(plan.untrusted),
        zeroBars: plan.zeroBars,
      },
    });
  }
  for (const { day, plan } of written) {
    if (plan.healed.length > 0) {
      await alertOncePerSession({
        cron: JOB,
        kind: 'late_healed',
        symbol,
        date: day,
        message: `${JOB}: ${symbol} session ${day} healed late: ${plan.healed.length} minutes were ETF fallback bars or missing until this settle`,
        extra: { minutes: isoList(plan.healed) },
      });
    }
    if (plan.revisedSchwab.length > 0) {
      await alertOncePerSession({
        cron: JOB,
        kind: 'settle_revised',
        symbol,
        date: day,
        message: `${JOB}: ${symbol} session ${day}: the settle revised ${plan.revisedSchwab.length} stored Schwab bar(s) that live readers saw`,
        extra: { minutes: isoList(plan.revisedSchwab) },
      });
    }
  }
}

/** Fetch, plan, write and alert one symbol. Never rejects. */
async function settleSymbol(
  run: RunInput,
  cfg: SymbolConfig,
): Promise<SymbolReport> {
  const report = emptyReport(cfg.stored);

  let result: ApiResult<unknown>;
  try {
    // schwabFetch answers every expected failure with `ok: false` (a 4xx, a
    // 5xx after its retries, a lapsed login, a body that is not JSON). A
    // reject is a bug inside it, recorded as a Schwab-side failure.
    result = await schwabFetch<unknown>(
      pricehistoryPath(cfg.schwab, run.startMs, run.endMs),
    );
  } catch (err) {
    return fail(report, 'schwab_error', err);
  }

  let plans: SymbolPlans;
  try {
    if (!result.ok) {
      throw new SettleFailure(
        result.code === 'SCHWAB_TOKEN_EXPIRED' ? LOGGED_OUT : 'schwab_error',
        `Schwab pricehistory ${result.status}: ${result.error}`,
      );
    }
    const parsed = parsePriceHistory(result.data);
    report.malformed = parsed.malformed;
    plans = planSymbol(run, cfg, parsed.candles);
  } catch (err) {
    // A SettleFailure names itself. Anything else came out of our own parse
    // or plan code, so it is `unexpected`, not a Schwab outage.
    return fail(
      report,
      err instanceof SettleFailure ? err.kind : 'unexpected',
      err,
    );
  }

  report.unfilled = plans.fill?.unfilled ?? 0;
  const incomplete = plans.settles.filter(
    (s) => s.plan.status === 'incomplete',
  );
  report.incomplete = incomplete.length;

  const written: SettlePlan[] = [];
  try {
    await writePlans(run.sql, plans, report, written);
  } catch (err) {
    fail(report, 'db_write', err);
  }
  report.sessions = plans.settles
    .filter((s) => s.plan.status === 'incomplete' || written.includes(s))
    .map((s) =>
      sessionReport(s, s.plan.status === 'complete' ? 'settled' : 'incomplete'),
    );

  // Monitoring only: the rows already landed, so a failure here is captured on
  // its own and does not fail the symbol.
  try {
    await raiseAlerts(cfg.stored, incomplete, written);
  } catch (err) {
    logger.warn({ err, symbol: cfg.stored }, `${JOB}: alerts failed`);
    Sentry.captureException(err, {
      tags: { cron: JOB, stage: 'monitoring', symbol: cfg.stored },
    });
  }
  return report;
}

// ── Handler ─────────────────────────────────────────────────

export default withCronInstrumentation(
  JOB,
  async (ctx): Promise<CronResult> => {
    // One clock read: which sessions to work on is decided once for the run.
    const now = new Date(ctx.startTimeMs);
    const sql = getDb();

    const floor = await readFloor(sql);
    if (floor === null) {
      return {
        status: 'success',
        metadata: { reason: 'no_switched_session_yet', floor, sessions: [] },
      };
    }

    const prior = settleSessions(now).filter((day) => day >= floor);
    const runDay = getETDateStr(now);
    const today = isTradingDay(runDay) && runDay >= floor ? runDay : null;
    const sessions = today === null ? prior : [...prior, today];
    if (sessions.length === 0) {
      return {
        status: 'success',
        metadata: { reason: 'no_session_since_floor', floor, sessions },
      };
    }

    const { startMs, endMs } = fetchWindow(sessions);
    const run: RunInput = {
      sql,
      nowMs: now.getTime(),
      today,
      sessions,
      startMs,
      endMs,
      stored: await readStored(sql, sessions),
      etf: await readEtf(sql, startMs, endMs),
    };

    // One symbol at a time: two requests a night need no fan-out. Each
    // symbol's failures stay its own (settleSymbol never rejects).
    const reports: SymbolReport[] = [];
    for (const cfg of INDEX_SYMBOLS) {
      reports.push(await settleSymbol(run, cfg));
    }

    const failed = reports.filter((r) => r.failure !== undefined);
    const derived = deriveCronStatus(failed.length, reports.length);
    const anyIncomplete = reports.some((r) => r.incomplete > 0);
    const status = derived === 'success' && anyIncomplete ? 'partial' : derived;
    const loggedOut = failed.some((r) => r.failure === LOGGED_OUT);
    const totalStored = reports.reduce((n, r) => n + r.stored, 0);
    const [spx, ndx] = reports;

    ctx.logger.info(
      {
        floor,
        sessions,
        today,
        status,
        totalStored,
        failed: failed.map((r) => ({ symbol: r.symbol, failure: r.failure })),
      },
      `${JOB} completed`,
    );

    return {
      status,
      rows: totalStored,
      ...(loggedOut
        ? { message: 'Schwab logged out — re-auth at /api/auth/init' }
        : {}),
      metadata: {
        ...(loggedOut ? { reason: LOGGED_OUT } : {}),
        floor,
        sessions,
        today,
        failureCount: failed.length,
        spx,
        ndx,
      },
    };
  },
  // Not the market-hours gate: this runs after the close, on a trading day.
  // `isTradingDayET` is false on a weekend or holiday, so those skip without
  // `?force=1`; 21:10 UTC is past the close in both DST regimes.
  { requireApiKey: false, timeCheck: isTradingDayET },
);
