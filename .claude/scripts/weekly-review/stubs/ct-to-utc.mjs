#!/usr/bin/env node
// Convert a Central time to UTC, taking the offset from the time-zone database for
// that day, so nobody subtracts 5 or 6 hours by hand (CDT is UTC-5, CST is UTC-6,
// and CST starts on the first Sunday of November).
//
//   node .claude/scripts/ct-to-utc.mjs 09:50              today (CT date)
//   node .claude/scripts/ct-to-utc.mjs 09:50 2026-11-06   a given CT date
//   node .claude/scripts/ct-to-utc.mjs 09:50 --hhmm       just the UTC HHMM, for `date -u +%H%M` waits
//
// On the two days the clocks change: the hour that happens twice (01:00 to 02:00 on the fall-back day) gets
// CST, and a time that does not exist (02:30 on the spring-forward day) comes out an hour later, as 03:30 CDT.
//
// --hhmm prints the time of day and not the date, so it is only right when the UTC date is the Central date.
// 20:00 CT is 0200 UTC the next day, and `[ "$(date -u +%H%M)" -ge 0200 ]` is true at any hour. When the two
// dates differ, --hhmm still prints HHMM alone on stdout and says so in one line on stderr.
//
// Refused (exit 2, usage on stderr): a bad time or date, a year outside 1970-2099, an extra argument or an
// unknown flag, and any answer whose offset from the database is not a whole 5 or 6 hours.

const TZ = 'America/Chicago';
const usage = () => {
  console.error('usage: node ct-to-utc.mjs HH:MM [YYYY-MM-DD] [--hhmm]');
  process.exit(2);
};

const args = process.argv.slice(2);
const hhmmOnly = args.includes('--hhmm');
const positional = args.filter((a) => a !== '--hhmm');
const [time, day] = positional;
const t = /^(\d{1,2}):(\d{2})$/.exec(time ?? '');
// A third argument (or a flag that is not --hhmm, which is one more) would be dropped and print an answer for something else.
if (positional.length > 2) usage();
if (
  !t ||
  Number(t[1]) > 23 ||
  Number(t[2]) > 59 ||
  (day !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(day))
)
  usage();

const fmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const parts = (ms) =>
  Object.fromEntries(fmt.formatToParts(ms).map((p) => [p.type, p.value]));
const HOUR = 3_600_000;

/** Hours Central is behind UTC at an instant: 5 in daylight time, 6 in standard time. */
function offsetAt(ms) {
  const p = parts(ms);
  const wallAsUtc = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour),
    Number(p.minute),
  );
  return (ms - (ms % 60_000) - wallAsUtc) / HOUR;
}

const date =
  day ??
  (({ year, month, day: d }) => `${year}-${month}-${d}`)(parts(Date.now()));
const [y, mo, d] = date.split('-').map(Number);
const asUtc = Date.UTC(y, mo - 1, d, Number(t[1]), Number(t[2]));
// An impossible date (2026-13-01, 2026-02-30) would roll over to a real one and print a wrong answer that looks right.
// Before 1970 the database holds local mean time, and past 2099 nobody is asking.
if (y < 1970 || y > 2099 || new Date(asUtc).toISOString().slice(0, 10) !== date)
  usage();
// Try the offset at the wall time read as UTC, then the offset at the instant that gives: right on either side of a change.
const instant = asUtc + offsetAt(asUtc + 6 * HOUR) * HOUR;
const utc = asUtc + offsetAt(instant) * HOUR;
const offset = offsetAt(utc);
if (offset !== 5 && offset !== 6) usage();

const out = new Date(utc);
const hh = String(out.getUTCHours()).padStart(2, '0');
const mm = String(out.getUTCMinutes()).padStart(2, '0');
const utcDate = out.toISOString().slice(0, 10);
if (hhmmOnly) {
  if (utcDate !== date)
    console.error(
      `ct-to-utc: ${hh}${mm} is on ${utcDate} UTC, not ${date}; HHMM alone does not say which day`,
    );
  console.log(`${hh}${mm}`);
} else {
  console.log(
    `${String(t[1]).padStart(2, '0')}:${t[2]} CT ${date} = ${hh}:${mm} UTC ${utcDate} (${offset === 5 ? 'CDT' : 'CST'}, UTC-${offset})`,
  );
}
