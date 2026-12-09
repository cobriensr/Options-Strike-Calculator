/**
 * Session-window gate shared by the flow backfill scripts
 * (backfill-greek-flow-ticker.mjs, backfill-net-prem-ticks.mjs).
 *
 * UW returns ticks across the whole day; the backfills keep only the
 * 08:30-14:59 CT session, to match the EDA's session-scoped flow (the live
 * cron, api/cron/fetch-net-flow-history.ts, applies the same window).
 */

// CT is UTC-6 (CST) or UTC-5 (CDT), so the check reads the wall-clock
// minute-of-day in America/Chicago rather than shifting by a fixed offset.
const CT_HOUR_MINUTE = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago',
  hour: 'numeric',
  minute: 'numeric',
  hour12: false,
});

/**
 * True when a UTC instant falls inside 08:30-14:59 CT (minute-of-day 510 to
 * 899). Takes whatever `new Date()` takes: a string, epoch milliseconds or a
 * Date. An instant that does not parse is outside the session (false): the
 * formatter throws a RangeError on an invalid Date, and one bad timestamp must
 * drop its own row, not abort the whole backfill.
 *
 * @param {string | number | Date | undefined} tapeTimeUtc
 * @returns {boolean}
 */
export function isInSessionCT(tapeTimeUtc) {
  const at = new Date(tapeTimeUtc);
  if (Number.isNaN(at.getTime())) return false;
  // Parts: [{type:'hour',value:'8'}, {type:'literal',value:':'}, {type:'minute',value:'30'}]
  const parts = CT_HOUR_MINUTE.formatToParts(at);
  const h = Number.parseInt(
    parts.find((p) => p.type === 'hour')?.value ?? '-1',
    10,
  );
  const m = Number.parseInt(
    parts.find((p) => p.type === 'minute')?.value ?? '-1',
    10,
  );
  if (h < 0 || m < 0) return false;
  // Intl may print the midnight hour as "24" with hour12:false. It needs no
  // special case: 24:xx and 0:xx are both far outside the window.
  const mod = h * 60 + m;
  return mod >= 510 && mod < 900; // 08:30 .. 14:59
}
