// Small Markdown helpers shared by the signal renderers.

const cell = (v) =>
  String(v ?? '')
    .replaceAll('|', '\\|')
    .replaceAll('\n', ' ');

export const table = (head, rows) =>
  [
    `| ${head.join(' | ')} |`,
    `|${head.map(() => '---').join('|')}|`,
    ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`),
  ].join('\n');

/** "47 (-252 vs 299)": this window's number and the change from the one before. */
export function change(cur, prev) {
  const d = cur - prev;
  return `${cur} (${d > 0 ? '+' : ''}${d} vs ${prev})`;
}

/** Minutes as "45 min", or hours from 2 h up. */
export const minutes = (m) =>
  m >= 120 ? `${Math.round(m / 6) / 10} h` : `${Math.round(m)} min`;

/** A transcript reference: file under the project folder plus line number. */
export const ref = (r) =>
  `\`${String(r).replace(/^F--dev-strike-calculator\//i, '')}\``;

export const quote = (s) => (s ? `"${String(s).replaceAll('"', "'")}"` : '');

export const tokens = (n) =>
  n >= 1e6
    ? `${Math.round(n / 1e5) / 10}M`
    : n >= 1e3
      ? `${Math.round(n / 100) / 10}k`
      : String(n);
