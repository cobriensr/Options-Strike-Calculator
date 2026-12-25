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
 */
import {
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
 * is. Not a twin of it: this one adds the REST ticker and the start date, and the
 * fixture pins the keys and the websocket tickers.
 */
export const NET_FLOW_SOURCES: Readonly<Record<string, NetFlowSource>> = {
  spy_flow: { restTicker: 'SPY', wsTickers: ['SPY'], checkFrom: 'always' },
  qqq_flow: { restTicker: 'QQQ', wsTickers: ['QQQ'], checkFrom: 'always' },
  spx_flow: {
    restTicker: 'SPX',
    wsTickers: ['SPX', 'SPXW'],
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
