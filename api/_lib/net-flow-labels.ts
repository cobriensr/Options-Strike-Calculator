/**
 * The net-flow label grid: the (label, cutoff) pairs one session's `spy_flow`,
 * `qqq_flow` and `spx_flow` rows are written on, and where the running total
 * starts.
 *
 * The live writer is uw-stream's `rollups.py`; this module is its TypeScript
 * twin, so an after-close repair in `api/` rebuilds rows on the same grid.
 * `_label_grid`, `NET_FLOW_SOURCES`, `NET_FLOW_SESSION_START` and the
 * `NET_FLOW_*` times there are the reference. The shared fixture
 * `api/__tests__/fixtures/net-flow-label-grid.json` pins the two together:
 * `api/__tests__/net-flow-labels.test.ts` and `uw-stream/tests/test_net_flow_grid_parity.py`
 * both assert it, so a rule changed on one side fails a test. A change to the
 * grid runs both suites and regenerates the fixture.
 *
 * The writer also rolls `spx_flow`, summed from the websocket tickers `SPX` and
 * `SPXW` (REST's `SPX` is both chains), on this same grid. `NET_FLOW_SOURCES`
 * below carries all three sources, each with its REST ticker and its websocket
 * tickers, and the fixture holds the same three.
 *
 * The module also says when each source's options trade
 * (`netFlowTradingSpans`, from `tradesPreOpen`), which the repair's check 6
 * reads. That part is the repair's own: the writer has no twin of it, so the
 * fixture does not pin it.
 */
import {
  CASH_OPEN_MIN_ET,
  getMarketCloseHourET,
  isTradingDay,
} from '../../src/data/marketHours.js';
import { etWallClockToUtcIso } from '../../src/utils/timezone.js';

/**
 * The first session the repair checks a source against its stored rows:
 * `always` (no limit), `not_yet` (no date is picked, so every day is before it)
 * or an ISO date. A day before it is still checked, in shadow (see
 * `NetFlowSource.checkFrom`).
 */
export type NetFlowCheckFrom =
  'always' | 'not_yet' | `${number}-${number}-${number}`;

export interface NetFlowSource {
  /** The ticker UW's REST `net-prem-ticks` is asked for; REST's `SPX` is both chains. */
  restTicker: string;
  /** The `ws_net_flow_per_ticker` tickers the rollup sums into the source (`rollups.NET_FLOW_SOURCES`). */
  wsTickers: readonly string[];
  /**
   * Whether the source's options also trade before the 08:30 CT open, as SPY's
   * and QQQ's do. `netFlowTradingSpans` adds the pre-open minutes for one that
   * does. `SPX` has no flow before 08:30 CT.
   */
  tradesPreOpen: boolean;
  /**
   * Until this session the stored rows are not the rollup's. `spx_flow` is the
   * cron's REST value until the cron is deleted (Task 11, commit B2, which sets
   * the date), and a comparison of that with websocket sums would trip on the
   * normal gap between the two series. So a day before it is a SHADOW check: the
   * same check, but against the websocket-only rebuild (what the rollup would
   * have stored) instead of `flow_data`. It shows what REST's replacement of
   * short minutes would change. The owner chose this (2026-12-22) so that live
   * SPX check sessions exist before they decide whether the repair may write the
   * source.
   *
   * A date is also the switch for the source's writes: the repair writes every
   * check that is not a shadow check and trips (`evaluateRepair`), so setting a
   * date for a source is the moment the repair starts rewriting its `flow_data`
   * rows. Set one only with the owner's yes to that source.
   */
  checkFrom: NetFlowCheckFrom;
}

/**
 * The repair's sources, keyed by `flow_data` source as `rollups.NET_FLOW_SOURCES`
 * is. Not a twin of it: this one adds the REST ticker, whether the options trade
 * before the open and the start date, and the fixture pins the keys and the
 * websocket tickers.
 */
export const NET_FLOW_SOURCES: Readonly<Record<string, NetFlowSource>> = {
  spy_flow: {
    restTicker: 'SPY',
    wsTickers: ['SPY'],
    tradesPreOpen: true,
    checkFrom: 'always',
  },
  qqq_flow: {
    restTicker: 'QQQ',
    wsTickers: ['QQQ'],
    tradesPreOpen: true,
    checkFrom: 'always',
  },
  spx_flow: {
    restTicker: 'SPX',
    wsTickers: ['SPX', 'SPXW'],
    tradesPreOpen: false,
    checkFrom: 'not_yet',
  },
};

/**
 * How many trading days before today each run of the repair re-checks (looks 1
 * to 3). A day's own run is its first check, so a day gets up to four: its own
 * run, then the next three, and the last of them is its last look. Owner,
 * 2026-12-24 (spec open question 8): "look back 3 days", so that a repair that
 * failed is retried by the next runs, with no one acting. Build-features reads
 * it too, to find the days a later look repaired (`repairedDaysToRebuild`).
 */
export const REPAIR_LOOKBACK_DAYS = 3;

/** Whether `date` (an ISO date) is a session before the source's first checked one. */
export function isBeforeCheckFrom(
  checkFrom: NetFlowCheckFrom,
  date: string,
): boolean {
  if (checkFrom === 'always') return false;
  if (checkFrom === 'not_yet') return true;
  return date < checkFrom;
}

/** Where the running total starts: ET midnight, not the 09:30 open (`rollups.NET_FLOW_SESSION_START`). */
export const NET_FLOW_SESSION_START = 'et_midnight' as const;

export interface NetFlowGridLabel {
  /** The label as a UTC instant, from `toISOString()`. */
  label: string;
  /** How far past the label the ticks summed into it run, in seconds. */
  cutoffS: number;
}

// The first label of a session, 07:30 ET: `NET_FLOW_FIRST_LABEL`.
const FIRST_LABEL_MIN = 7 * 60 + 30;
// Labels sit five minutes apart: `_LABEL_STEP`.
const LABEL_STEP_MIN = 5;
// A label whose window closed by the cron's first live run, 09:26 ET, holds its
// whole window: `NET_FLOW_FIRST_LIVE_RUN`.
const FIRST_LIVE_RUN_MIN = 9 * 60 + 26;
// Every other label's cutoff: `NET_FLOW_CUTOFF`, 90 s.
const CUTOFF_S = 90;
// A whole-window label's cutoff is one label step.
const WHOLE_WINDOW_CUTOFF_S = LABEL_STEP_MIN * 60;
// The pre-open trading minutes, 06:30 up to 08:25 CT, in ET. SPY and QQQ
// options pause from there to the open, and the 08:25 CT minute has REST flow
// on only some days, so a silence in it cannot be told from a quiet minute.
const PRE_OPEN_FROM_MIN = 7 * 60 + 30;
const PRE_OPEN_TO_MIN = 9 * 60 + 25;

/**
 * ET wall-clock minute of a trading `date` as a UTC ISO string; throws on any
 * other date (weekend, holiday, malformed). `etWallClockToUtcIso` reads the UTC
 * offset at noon, so a DST-change Sunday would get a midnight an hour off.
 */
function tradingDayEtIso(date: string, etMinutes: number): string {
  const iso = isTradingDay(date) ? etWallClockToUtcIso(date, etMinutes) : null;
  if (iso == null)
    throw new Error(`net-flow-labels: not a trading day: ${date}`);
  return iso;
}

/**
 * Every (label, cutoff) of `date`'s session, from 07:30 ET through the close
 * label every five minutes, so a half day ends at its early close. Empty on a
 * weekend, a holiday or a malformed date. Twin of `rollups._label_grid`.
 */
export function netFlowLabelGrid(date: string): NetFlowGridLabel[] {
  const closeHourEt = getMarketCloseHourET(date);
  // The close hour is null on a holiday; isTradingDay adds the weekend and malformed-date cases.
  if (closeHourEt == null || !isTradingDay(date)) return [];
  const closeMin = closeHourEt * 60;
  const grid: NetFlowGridLabel[] = [];
  for (let m = FIRST_LABEL_MIN; m <= closeMin; m += LABEL_STEP_MIN) {
    const wholeWindow = m + LABEL_STEP_MIN <= FIRST_LIVE_RUN_MIN;
    grid.push({
      label: tradingDayEtIso(date, m),
      cutoffS: wholeWindow ? WHOLE_WINDOW_CUTOFF_S : CUTOFF_S,
    });
  }
  return grid;
}

/** A span of minutes as epoch ms: a minute belongs when it starts in [`startMs`, `endMs`). */
export interface NetFlowTradingSpan {
  startMs: number;
  endMs: number;
}

/**
 * Check 6's trading minutes: when `date`'s options trade, earliest first. The
 * session runs from the 08:30 CT open to the close label's cutoff, so the minute
 * holding that cutoff is in (15:01 CT on a full day, 12:01 on a half day). A
 * source that trades before the open (`tradesPreOpen`) also has 06:30 up to
 * 08:25 CT. Throws on a date that is not a trading day, as
 * `netFlowSessionStartIso` does.
 */
export function netFlowTradingSpans(
  date: string,
  tradesPreOpen: boolean,
): NetFlowTradingSpan[] {
  const etMs = (etMinutes: number): number =>
    Date.parse(tradingDayEtIso(date, etMinutes));
  // A day with no session has an empty grid, and `etMs` throws on it.
  const session = {
    startMs: etMs(CASH_OPEN_MIN_ET),
    // The grid's latest cutoff is the close label's.
    endMs: Math.max(
      ...netFlowLabelGrid(date).map(
        (g) => Date.parse(g.label) + g.cutoffS * 1000,
      ),
    ),
  };
  if (!tradesPreOpen) return [session];
  return [
    { startMs: etMs(PRE_OPEN_FROM_MIN), endMs: etMs(PRE_OPEN_TO_MIN) },
    session,
  ];
}

/**
 * Where `date`'s running total starts, ET midnight as a UTC ISO string
 * (`NET_FLOW_SESSION_START` is `et_midnight`). Twin of `rollups._session_start`.
 * Throws on a date that is not a trading day: a weekend, a holiday or a
 * malformed date. A trading day never falls on a DST change, so its ET
 * midnight is exact; a DST-change Sunday's would be an hour off.
 */
export function netFlowSessionStartIso(date: string): string {
  return tradingDayEtIso(date, 0);
}
