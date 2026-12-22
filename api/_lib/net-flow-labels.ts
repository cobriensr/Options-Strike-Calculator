/**
 * The net-flow label grid: the (label, cutoff) pairs one session's `spy_flow`
 * and `qqq_flow` rows are written on, and where the running total starts.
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
 * `SPXW` (REST's `SPX` is both chains), on this same grid. The repair does not
 * carry it yet, so `NET_FLOW_SOURCES` below stays SPY and QQQ; the fixture
 * marks `spx_flow` `repaired: false`, and the repair takes it on in a later
 * commit (Task 11, commit B1).
 */
import {
  getMarketCloseHourET,
  isTradingDay,
} from '../../src/data/marketHours.js';
import { etWallClockToUtcIso } from '../../src/utils/timezone.js';

/**
 * The `flow_data` source of each REST ticker the repair carries (SPY, QQQ). Not
 * a twin of `rollups.NET_FLOW_SOURCES`: that one is keyed by source and lists
 * websocket tickers.
 */
export const NET_FLOW_SOURCES: Readonly<Record<string, string>> = {
  SPY: 'spy_flow',
  QQQ: 'qqq_flow',
};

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
