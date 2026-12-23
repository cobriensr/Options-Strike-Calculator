// Time helpers for the weekly review. The owner works on Central time (CT), so
// windows start at CT midnight and market hours are read in CT. Everything
// else in the miners is epoch milliseconds (UTC).

export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
export const WEEK = 7 * DAY;
export const TZ = 'America/Chicago';

const partsFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  weekday: 'short',
});

/** CT wall-clock parts of an instant. */
function ctParts(ms) {
  const p = {};
  for (const { type, value } of partsFormat.formatToParts(new Date(ms)))
    p[type] = value;
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour),
    minute: Number(p.minute),
    second: Number(p.second),
    weekday: p.weekday, // Mon..Sun
  };
}

/** CT offset from UTC in ms at an instant (negative: CT is behind UTC). */
function ctOffsetMs(ms) {
  const p = ctParts(ms);
  const asUtc = Date.UTC(
    p.year,
    p.month - 1,
    p.day,
    p.hour,
    p.minute,
    p.second,
  );
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Hours CT is behind UTC at an instant: 5 in daylight time (CDT), 6 otherwise (CST). */
export function ctOffsetHours(ms) {
  return -ctOffsetMs(ms) / (60 * MINUTE);
}

/** The instant of a CT wall-clock time. Handles both sides of a DST change. */
export function ctWallToMs(year, month, day, hour = 0, minute = 0) {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  // The CT offset is -5h or -6h; try the offset at the guess, then correct once.
  let ms = guess - ctOffsetMs(guess);
  ms = guess - ctOffsetMs(ms);
  return ms;
}

/** Midnight CT at the start of a YYYY-MM-DD date. */
export function ctMidnight(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) throw new Error(`bad date "${dateStr}", expected YYYY-MM-DD`);
  return ctWallToMs(Number(m[1]), Number(m[2]), Number(m[3]));
}

/** YYYY-MM-DD in CT. */
export function ctDate(ms) {
  const p = ctParts(ms);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** "11-05 00:30 CT" style stamp, for the report. */
export function ctStamp(ms) {
  const p = ctParts(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)} CT`;
}

/**
 * Minutes of [startMs, endMs) that fall inside US market hours: Mon-Fri
 * 08:30-15:00 CT. Holidays are not modelled.
 */
export function marketMinutesBetween(startMs, endMs) {
  if (!(endMs > startMs)) return 0;
  let total = 0;
  const first = ctParts(startMs);
  let day = ctWallToMs(first.year, first.month, first.day);
  while (day < endMs) {
    const p = ctParts(day + 12 * 60 * MINUTE); // noon CT: safely inside the date
    if (p.weekday !== 'Sat' && p.weekday !== 'Sun') {
      const open = ctWallToMs(p.year, p.month, p.day, 8, 30);
      const close = ctWallToMs(p.year, p.month, p.day, 15, 0);
      const lo = Math.max(open, startMs);
      const hi = Math.min(close, endMs);
      if (hi > lo) total += (hi - lo) / MINUTE;
    }
    // Next CT midnight: 36 h past this one lands inside the next date even across DST.
    const next = ctParts(day + 36 * 60 * MINUTE);
    day = ctWallToMs(next.year, next.month, next.day);
  }
  return total;
}

/** A YYYY-MM-DD date moved by whole calendar days. */
export function addDays(dateStr, days) {
  const ms = Date.parse(`${dateStr}T00:00:00Z`);
  if (!Number.isFinite(ms))
    throw new Error(`bad date "${dateStr}", expected YYYY-MM-DD`);
  return new Date(ms + days * DAY).toISOString().slice(0, 10);
}

/**
 * The review windows. With neither date: the 7 days ending now (plain instant
 * arithmetic) and the 7 before. With `since` and/or `until` (YYYY-MM-DD, CT):
 * calendar days from CT midnight to CT midnight, 7 of them unless both are
 * given, so a window that crosses a daylight-saving change still starts and
 * ends at midnight rather than at 23:00 or 01:00. The previous window is the
 * same number of calendar days before.
 */
export function reviewWindows({ since = null, until = null, now }) {
  let start;
  let end;
  let previousStart;
  if (since || until) {
    const first = since ?? addDays(until, -7);
    const days = until
      ? Math.round(
          (Date.parse(`${until}T00:00:00Z`) -
            Date.parse(`${first}T00:00:00Z`)) /
            DAY,
        )
      : 7;
    start = ctMidnight(first);
    end = until
      ? ctMidnight(until)
      : Math.min(now, ctMidnight(addDays(first, days)));
    previousStart = ctMidnight(addDays(first, -days));
  } else {
    end = now;
    start = now - WEEK;
    previousStart = start - WEEK;
  }
  if (!(end > start))
    throw new Error(
      'the review window is empty: --since must be before --until and now',
    );
  return {
    current: { start, end },
    previous: { start: previousStart, end: start },
  };
}
