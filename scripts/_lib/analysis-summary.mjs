/**
 * The text scripts/backfill-analysis-embeddings.mjs embeds for an `analyses`
 * row. It mirrors buildAnalysisSummary in api/_lib/embeddings.ts, which the
 * fetch-outcomes cron and the analyze path embed live, field for field and
 * guard for guard: a day re-embedded here must land where the same day
 * analysed live does. scripts/_lib/analysis-summary.test.mjs holds the two
 * against each other on DB-shaped rows.
 *
 * Neon returns the DECIMAL columns (vix, vix1d, spx, settlement) as strings
 * with their trailing zeros ('18.50'), where the app passes numbers (18.5).
 * Every figure goes through Number() first, as the fetch-outcomes cron does,
 * so a re-embedded day and a freshly analysed one read the same text.
 */

/**
 * @param {{
 *   date: string,
 *   mode: string,
 *   structure: string,
 *   confidence: string,
 *   suggested_delta?: number | string | null,
 *   spx?: string | number | null,
 *   vix?: string | number | null,
 *   vix1d?: string | number | null,
 *   hedge?: string | null,
 *   vix_term_signal?: string | null,
 *   regime_zone?: string | null,
 *   dow_label?: string | null,
 *   settlement?: string | number | null,
 *   was_correct?: boolean | null,
 * }} row  An `analyses` row with its snapshot and outcome joins, as the
 *   script's SELECT returns it.
 * @returns {string}
 */
export function buildSummary(row) {
  const parts = [];

  // Market state
  parts.push(`date:${row.date}`);
  parts.push(`mode:${row.mode}`);
  if (row.vix != null) parts.push(`VIX:${Number(row.vix)}`);
  if (row.vix1d != null) parts.push(`VIX1D:${Number(row.vix1d)}`);
  if (row.spx != null) parts.push(`SPX:${Number(row.spx)}`);
  if (row.vix_term_signal) parts.push(`term:${row.vix_term_signal}`);
  if (row.regime_zone) parts.push(`GEX:${row.regime_zone}`);
  if (row.dow_label) parts.push(`dow:${row.dow_label}`);

  // Recommendation
  parts.push(`structure:${row.structure}`);
  if (row.suggested_delta != null)
    parts.push(`delta:${Number(row.suggested_delta)}`);
  parts.push(`confidence:${row.confidence}`);
  if (row.hedge) parts.push(`hedge:${row.hedge}`);

  // Outcome (from outcomes table + review in full_response)
  if (row.settlement != null)
    parts.push(`settlement:${Number(row.settlement)}`);
  if (row.was_correct != null)
    parts.push(`correct:${row.was_correct ? 'yes' : 'no'}`);

  return parts.join(' | ');
}
