/**
 * Client clock helpers for the GEXBot panels' after-close behavior: when the
 * session opens and closes, whether it is open now, when the one final fetch of
 * a session is due, and how a carried-over capture is labelled.
 *
 * Imported by `api/` too: the analyze schema takes its date-time rule from
 * `isIsoDateTimeWithOffset` here (this folder is in `API_COMPILED_SRC`), so
 * relative imports carry explicit `.js` extensions.
 */

import { z } from 'zod';
import {
  CASH_OPEN_MIN_ET,
  CLOSED_FINAL_FETCH_OFFSET_MIN,
  getMarketCloseHourET,
  isTradingDay,
} from '../data/marketHours.js';
import { formatSchwabExpiryCt } from './schwab-expiry.js';
import {
  etWallClockToUtcIso,
  getETDateStr,
  getETDayOfWeek,
  getETTotalMinutes,
} from './timezone.js';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/**
 * How many ET dates `nextFinalFetchMs` looks at. The longest closed run in the
 * calendar is a holiday beside a weekend, a few days; this is a generous bound
 * against a calendar that has run out. It also keeps the wait under
 * setTimeout's 24.8-day ceiling.
 */
const FINAL_FETCH_SEARCH_DAYS = 14;

/** A capture older than this is labelled with its date, not just its weekday. */
const DATED_LABEL_AFTER_MS = 6 * DAY_MS;

/** Epoch ms of the ET wall-clock minute on `etDate`, null off a trading day. */
function tradingDayInstantMs(
  etDate: string,
  etMinutesPastMidnight: number,
): number | null {
  if (!isTradingDay(etDate)) return null;
  const iso = etWallClockToUtcIso(etDate, etMinutesPastMidnight);
  return iso == null ? null : Date.parse(iso);
}

/** Epoch ms of 09:30 ET on etDate; null on a non-trading day. */
export function sessionOpenMs(etDate: string): number | null {
  return tradingDayInstantMs(etDate, CASH_OPEN_MIN_ET);
}

/**
 * Epoch ms of the cash close on etDate (13:00 ET on a half day), null off a
 * trading day. Also read by `strikeIvTimeToExpiryYears` (api/_lib/strike-iv-time.ts),
 * which counts an expiry's time to its real close.
 */
export function sessionCloseMs(etDate: string): number | null {
  const closeHour = getMarketCloseHourET(etDate);
  return closeHour == null ? null : tradingDayInstantMs(etDate, closeHour * 60);
}

/**
 * True from the open until the day's close in ET, on a trading day. Works in
 * ET so a DST change can't move the window: 08:30 CT is always 09:30 ET.
 * `getMarketCloseHourET` knows holidays (null) and half-days (13), but not
 * weekends, so the weekday is checked here. Holidays outside the years listed
 * in marketHours.ts read as trading days, so this reads as open; for a waiting
 * update that errs toward not reloading.
 *
 * Used by `sw-update-policy.ts` (a waiting update is not applied while this is
 * true), `live-session-signal.ts` (its open signal gates on the same window)
 * and `useTimeInputs.ts` (it seeds the calculator's entry time from the clock
 * only while this is true).
 */
export function isCashSessionOpen(now: Date): boolean {
  const weekday = getETDayOfWeek(now);
  if (weekday === 0 || weekday === 6) return false;
  const closeHour = getMarketCloseHourET(getETDateStr(now));
  if (closeHour === null) return false;
  const minutes = getETTotalMinutes(now);
  return minutes >= CASH_OPEN_MIN_ET && minutes < closeHour * 60;
}

/**
 * True when the market is open and `newestCapture` (the newest capture a
 * live-route response carries: its asOf, else its last listed minute or slot)
 * is before today's (ET) session open. null → false.
 */
export function isCarriedOver(
  newestCapture: string | null,
  marketOpen: boolean,
  now: Date,
): boolean {
  if (newestCapture == null || !marketOpen) return false;
  const openMs = sessionOpenMs(getETDateStr(now));
  if (openMs == null) return false;
  // An unparseable capture is NaN, and NaN < anything is false.
  return Date.parse(newestCapture) < openMs;
}

/**
 * An ISO 8601 date-time with a zone: seconds present, and a `Z` or a
 * `+hh:mm` offset. The analyze schema (`api/_lib/validation/snapshot.ts`)
 * checks the forwarded closed capture time with this same rule, so `asOfFrom`
 * can't keep a string the schema would refuse and 400 the whole analyze call.
 */
const ISO_DATETIME_WITH_OFFSET = z.iso.datetime({ offset: true });

/** True when `raw` is a string `ISO_DATETIME_WITH_OFFSET` accepts. */
export function isIsoDateTimeWithOffset(raw: unknown): raw is string {
  return ISO_DATETIME_WITH_OFFSET.safeParse(raw).success;
}

/**
 * `raw` when it is an ISO 8601 date-time with a zone that parses, else null.
 * The GEXBot hooks run an unchecked response body's `asOf` through it before
 * the closed label and `isCarriedOver` read it, and the landscape's value is
 * forwarded to the analyze call. A bare `Date.parse` is too loose for that: it
 * reads "2026" as a year and "5" as a month, and takes a zone-less time, one
 * with no seconds, a `+0000` offset or a lower-case `z`, none of which the
 * analyze schema accepts. Anything but a string (a number, an array holding a
 * timestamp) is rejected before it is parsed.
 */
export function asOfFrom(raw: unknown): string | null {
  return isIsoDateTimeWithOffset(raw) && Number.isFinite(Date.parse(raw))
    ? raw
    : null;
}

/** The ET calendar date after `etDate`. Steps from UTC noon, clear of DST. */
function nextEtDate(etDate: string): string {
  return new Date(Date.parse(`${etDate}T12:00:00Z`) + DAY_MS)
    .toISOString()
    .slice(0, 10);
}

/**
 * Epoch ms of the first close + CLOSED_FINAL_FETCH_OFFSET_MIN strictly after
 * `after`, searching up to 14 days; null if none.
 *
 * The close is the day's own (13:00 ET on a half day), not a fixed 16:00.
 */
export function nextFinalFetchMs(after: Date): number | null {
  const afterMs = after.getTime();
  let etDate = getETDateStr(after);
  for (let day = 0; day < FINAL_FETCH_SEARCH_DAYS; day++) {
    const closeMs = sessionCloseMs(etDate);
    if (closeMs != null) {
      const fetchMs = closeMs + CLOSED_FINAL_FETCH_OFFSET_MIN * MINUTE_MS;
      if (fetchMs > afterMs) return fetchMs;
    }
    etDate = nextEtDate(etDate);
  }
  return null;
}

const CT_MONTH_DAY = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago',
  month: 'short',
  day: 'numeric',
});

/**
 * "Fri 3:00 PM CT", or "Fri Nov 20 3:00 PM CT" when now − asOf > 6 days.
 * America/Chicago always. Empty when `asOf` is not a timestamp.
 */
export function formatClosedLabel(asOf: string, now: Date): string {
  const asOfMs = Date.parse(asOf);
  if (Number.isNaN(asOfMs)) return '';
  const label = formatSchwabExpiryCt(asOfMs);
  if (now.getTime() - asOfMs <= DATED_LABEL_AFTER_MS) return label;
  const [weekday, ...rest] = label.split(' ');
  const monthDay = CT_MONTH_DAY.format(new Date(asOfMs));
  return [weekday, monthDay, ...rest].join(' ');
}

/**
 * The one rule for "is there a closed label": `formatClosedLabel(asOf, now)`
 * when `asOf` is set and the label is not empty, else null. `ClosedBadge`
 * draws nothing on null, and a panel that swaps its LIVE badge for the closed
 * one (`ScrubControls`) asks this same function, so the two can't disagree and
 * leave a panel with neither badge.
 */
export function closedLabelOrNull(
  asOf: string | null | undefined,
  now: Date,
): string | null {
  if (asOf == null) return null;
  const label = formatClosedLabel(asOf, now);
  return label === '' ? null : label;
}

/**
 * A failure another try can clear: network, timeout or abort (status 0), 408,
 * 429 and 5xx. Any other 4xx is the request itself being refused.
 */
export function isTransientStatus(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

/**
 * A non-2xx answer. It carries the status so a failure handler can tell a
 * retryable failure (`isTransientStatus`) from a refused request, instead of
 * matching the message. The message is `HTTP <status>`, or
 * `<source>: HTTP <status>` when the caller names its source.
 */
export class HttpStatusError extends Error {
  constructor(
    public readonly status: number,
    source?: string,
  ) {
    super(source == null ? `HTTP ${status}` : `${source}: HTTP ${status}`);
    this.name = 'HttpStatusError';
  }
}
