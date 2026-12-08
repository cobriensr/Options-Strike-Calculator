/**
 * One CSV cell, per RFC 4180: quoted when it holds a comma, a quote or a line
 * break (LF or CR), with inner quotes doubled. Shared by the CSV export
 * endpoints.
 *
 * `null` and `undefined` are an empty cell. An object or array (a JSONB
 * column, which Neon returns parsed) is written as its JSON text, not
 * `[object Object]`. Dates must already be strings: the exports normalize
 * them before they get here.
 */
export function csvField(val: unknown): string {
  if (val == null) return '';
  const str = typeof val === 'object' ? JSON.stringify(val) : String(val);
  if (
    str.includes(',') ||
    str.includes('"') ||
    str.includes('\n') ||
    str.includes('\r')
  ) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}
