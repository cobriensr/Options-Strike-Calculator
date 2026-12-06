/**
 * Date / number formatters shared across the Periscope chat panels.
 * Kept separate from PeriscopeProse.tsx so that file can stay
 * component-only (Vite's fast-refresh requires that).
 */

/**
 * Format a date-ish input ("YYYY-MM-DD" or full ISO timestamp) as a
 * terse "Mon DD" label. Postgres DATE columns come back as full ISO
 * timestamps via the Neon serverless driver's JSON serialization, but
 * test fixtures and some other code paths pass plain YYYY-MM-DD —
 * normalize both shapes here so callers don't have to.
 *
 * Falls back to the raw input if parsing fails (rather than rendering
 * "Invalid Date" to the user).
 */
export function fmtTradingDate(input: string | null | undefined): string {
  if (!input) return '—';
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) return input;
  // Force UTC to avoid the YYYY-MM-DD-as-UTC-midnight rollback in
  // negative-offset timezones rendering as the previous day.
  return d.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * "3h ago" / "5m ago" — relative capture time. A timestamp a week or more
 * old, or any time in the future, shows as an absolute "Mon D" label in the
 * viewer's timezone. Returns the raw input if it does not parse (rather than
 * rendering "Invalid Date" to the user): `new Date(string)` never throws, so
 * a NaN check is the only way to catch a bad value.
 */
export function fmtRelative(iso: string): string {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return iso;
  const diffMs = Date.now() - t;
  if (diffMs >= 0) {
    const min = Math.floor(diffMs / 60_000);
    if (min < 1) return 'just now';
    if (min < 60) return `${min}m ago`;
    const h = Math.floor(min / 60);
    if (h < 24) return `${h}h ago`;
    const d = Math.floor(h / 24);
    if (d < 7) return `${d}d ago`;
  }
  // Future timestamps also land here, rather than reporting "just now" for
  // everything ahead of now (the negative-diff `min` would otherwise satisfy
  // `min < 1`).
  return new Date(t).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
}
