/**
 * Analysis-related database operations.
 *
 * Handles saving Claude analysis responses, fetching previous
 * recommendations for analysis continuity, and reading the prior day's
 * settlement.
 */

import { getDb, withDbRetry } from './db.js';
import { parseEntryTimeAsUtc } from './analyze-context-helpers.js';
import logger from './logger.js';
import { priorTradingDay } from '../../src/data/marketHours.js';
import { getETDateStr } from '../../src/utils/timezone.js';
import type { AnalysisMode } from '../../src/types/analysis.js';

// ============================================================
// ANALYSIS
// ============================================================

/** Whether a value is one of the modes a call can ask for. */
function isAnalysisMode(value: unknown): value is AnalysisMode {
  return value === 'entry' || value === 'midday' || value === 'review';
}

/**
 * Save a Claude analysis response, linked to a snapshot if available.
 *
 * The `mode` column holds the mode the call asked for (`context.mode`), not
 * the model's label: `getPreviousRecommendation` trusts the column, and a
 * midday stored as 'entry' would be shown to its own re-run. `context.mode` is
 * unchecked request input, so any other value keeps the label. `full_response`
 * always holds the label.
 */
export async function saveAnalysis(
  context: {
    selectedDate?: string;
    entryTime?: string;
    mode?: unknown;
    spx?: number;
    vix?: number;
    vix1d?: number;
  },
  analysis: {
    mode?: string;
    structure: string;
    confidence: string;
    suggestedDelta: number | null | undefined;
    hedge?: { recommendation: string } | null;
    [key: string]: unknown;
  },
  snapshotId?: number | null,
  promptHash?: string,
) {
  const sql = getDb();

  const date = context.selectedDate ?? getETDateStr(new Date());
  const entryTime = context.entryTime ?? 'unknown';
  const mode = isAnalysisMode(context.mode)
    ? context.mode
    : (analysis.mode ?? 'entry');

  await withDbRetry(
    () => sql`
    INSERT INTO analyses (
      snapshot_id, date, entry_time, mode, structure, confidence,
      suggested_delta, spx, vix, vix1d, hedge, full_response,
      prompt_hash
    ) VALUES (
      ${snapshotId ?? null},
      ${date}, ${entryTime}, ${mode},
      ${analysis.structure}, ${analysis.confidence},
      ${analysis.suggestedDelta ?? 0},
      ${context.spx ?? null}, ${context.vix ?? null}, ${context.vix1d ?? null},
      ${analysis.hedge?.recommendation ?? null},
      ${JSON.stringify(analysis)},
      ${promptHash ?? null}
    )
  `,
    2,
    10_000,
  );
}

// ============================================================
// OUTCOMES (for future use)
// ============================================================

export interface OutcomeInput {
  date: string;
  settlement: number;
  dayOpen: number;
  dayHigh: number;
  dayLow: number;
  vixClose?: number;
  vix1dClose?: number;
  vix3mClose?: number;
}

/** The three columns an outcome row derives from its day's OHLC. */
function deriveOutcomeColumns(input: OutcomeInput) {
  return {
    rangePts: Math.round(input.dayHigh - input.dayLow),
    rangePct:
      input.dayOpen > 0 ? (input.dayHigh - input.dayLow) / input.dayOpen : null,
    closeVsOpen: input.settlement - input.dayOpen,
  };
}

/**
 * Save a day's outcome, replacing the stored row for that date (every
 * column, `vix1d_close` included, except `vix3m_close`: see below). The
 * end-of-day run uses it to re-save today. Never use it to fill history: a
 * caller without a VIX1D close would blank the stored one. That is
 * `insertOutcomeIfMissing`.
 *
 * `vix3m_close` is the one column a re-save without a value keeps: a run whose
 * $VIX3M quote missed must not blank the close an earlier run stored, so the
 * conflict takes the new value only when there is one. The row's close after
 * the write is returned (null when it holds none), so the caller can tell a
 * day with no close from a day whose first run stored one.
 */
export async function saveOutcome(
  input: OutcomeInput,
): Promise<{ vix3mClose: number | null }> {
  const sql = getDb();
  const { rangePts, rangePct, closeVsOpen } = deriveOutcomeColumns(input);

  const rows = await withDbRetry(
    () => sql`
    INSERT INTO outcomes (
      date, settlement, day_open, day_high, day_low,
      day_range_pts, day_range_pct, close_vs_open,
      vix_close, vix1d_close, vix3m_close
    ) VALUES (
      ${input.date}, ${input.settlement},
      ${input.dayOpen}, ${input.dayHigh}, ${input.dayLow},
      ${rangePts}, ${rangePct}, ${closeVsOpen},
      ${input.vixClose ?? null}, ${input.vix1dClose ?? null},
      ${input.vix3mClose ?? null}
    )
    ON CONFLICT (date) DO UPDATE SET
      settlement = EXCLUDED.settlement,
      day_open = EXCLUDED.day_open,
      day_high = EXCLUDED.day_high,
      day_low = EXCLUDED.day_low,
      day_range_pts = EXCLUDED.day_range_pts,
      day_range_pct = EXCLUDED.day_range_pct,
      close_vs_open = EXCLUDED.close_vs_open,
      vix_close = EXCLUDED.vix_close,
      vix1d_close = EXCLUDED.vix1d_close,
      vix3m_close = COALESCE(EXCLUDED.vix3m_close, outcomes.vix3m_close)
    RETURNING vix3m_close::float8 AS vix3m_close
  `,
    2,
    10_000,
  );
  const stored = rows[0] as { vix3m_close: number | null } | undefined;
  return { vix3mClose: stored?.vix3m_close ?? null };
}

/**
 * Insert a day's outcome only when the date has no row; an existing row is
 * left exactly as it is. Returns true when a row was inserted, false when
 * the date was already stored. A database error rejects, so a failed day is
 * never counted as present.
 *
 * The key is the trading date, so a re-run or a retry is idempotent: a retry
 * after a lost response finds the committed row and returns false.
 */
export async function insertOutcomeIfMissing(
  input: OutcomeInput,
): Promise<boolean> {
  const sql = getDb();
  const { rangePts, rangePct, closeVsOpen } = deriveOutcomeColumns(input);

  const inserted = await withDbRetry(
    () => sql`
    INSERT INTO outcomes (
      date, settlement, day_open, day_high, day_low,
      day_range_pts, day_range_pct, close_vs_open,
      vix_close, vix1d_close
    ) VALUES (
      ${input.date}, ${input.settlement},
      ${input.dayOpen}, ${input.dayHigh}, ${input.dayLow},
      ${rangePts}, ${rangePct}, ${closeVsOpen},
      ${input.vixClose ?? null}, ${input.vix1dClose ?? null}
    )
    ON CONFLICT (date) DO NOTHING
    RETURNING date
  `,
    2,
    10_000,
  );
  return inserted.length > 0;
}

/**
 * The SPX settlement stored for the trading day before `analysisDate`: the
 * previous close the overnight gap is measured from when the client sent none.
 * Null when that day has no row, no settlement, or one that is not a price
 * above zero (the gap line divides by it). `fetch-outcomes` writes the row at
 * 20:25 and 21:25 UTC, so it is there by the next morning.
 *
 * It rejects on a database error, and on a date that is not YYYY-MM-DD
 * (`priorTradingDay` throws), so the caller can tell "no row" from "the read
 * failed".
 */
export async function getPriorSettlement(
  analysisDate: string,
): Promise<number | null> {
  const priorDate = priorTradingDay(analysisDate);
  const sql = getDb();

  const rows = await withDbRetry(
    () => sql`
    SELECT settlement::float8 AS settlement
    FROM outcomes
    WHERE date = ${priorDate}
    LIMIT 1
  `,
    2,
    10_000,
  );
  const settlement = rows[0]?.settlement;
  return typeof settlement === 'number' &&
    Number.isFinite(settlement) &&
    settlement > 0
    ? settlement
    : null;
}

// ============================================================
// PREVIOUS RECOMMENDATION (for analysis continuity)
// ============================================================

/**
 * A bound on the read, not a tuning knob: no date held more than 9 entry and
 * midday rows (checked 2026-12-31). The cut is by `created_at`, so on a fuller
 * date it could drop the only row that qualifies. A read that fills it is
 * logged.
 */
const PREVIOUS_REC_ROW_LIMIT = 50;

interface PreviousRecRow {
  mode: string;
  entry_time: string;
  created_at: string | Date;
  [column: string]: unknown;
}

/**
 * A stored row's entry time as epoch ms, or null when it doesn't parse. The
 * parser also throws on an out-of-range time ("13:00 PM CT"), and one bad row
 * must not fail the whole read.
 */
function rowEntryMs(entryTime: string, date: string): number | null {
  try {
    const iso = parseEntryTimeAsUtc(entryTime, date);
    return iso === undefined ? null : Date.parse(iso);
  } catch {
    return null;
  }
}

/**
 * The row a midday or review call is shown, from the date's stored rows. A
 * `review` is never one.
 *
 * With `asOf` (the call's entry time), only a row from earlier in the day
 * counts: an earlier entry time, or the same minute under another mode, so a
 * re-run at the same entry time is never shown the run it repeats (a live
 * retry stamped later still is). The latest entry time wins, then the newest
 * `created_at`. Without `asOf`, the newest `created_at` wins. A review call
 * prefers a midday over an entry.
 */
function pickPreviousRow(
  rows: PreviousRecRow[],
  date: string,
  currentMode: 'midday' | 'review',
  asOf: string | undefined,
): PreviousRecRow | undefined {
  // The driver may hand `created_at` back as a Date or a string.
  const savedMs = (row: PreviousRecRow) => new Date(row.created_at).getTime();
  let candidates = rows
    .filter((row) => row.mode === 'entry' || row.mode === 'midday')
    .sort((a, b) => savedMs(b) - savedMs(a));

  if (asOf !== undefined) {
    const cutoffMs = Date.parse(asOf);
    candidates = candidates
      .flatMap((row) => {
        const entryMs = rowEntryMs(row.entry_time, date);
        if (entryMs === null) return [];
        const earlier =
          entryMs < cutoffMs ||
          (entryMs === cutoffMs && row.mode !== currentMode);
        return earlier ? [{ row, entryMs }] : [];
      })
      // The sort is stable, so equal entry times stay newest save first.
      .sort((a, b) => b.entryMs - a.entryMs)
      .map(({ row }) => row);
  }

  if (currentMode === 'midday') return candidates[0];
  return candidates.find((row) => row.mode === 'midday') ?? candidates[0];
}

/**
 * Fetch the previous recommendation of a date for a midday or review call:
 * an `entry` or `midday` analysis, picked by `pickPreviousRow`. `asOf` is the
 * call's entry time as `parseEntryTimeAsUtc` returns it.
 *
 * Returns a formatted string for Claude prompt context, or null when no row
 * qualifies (and for any other mode). A failed read rejects, so the caller can
 * tell it from "nothing found".
 */
export async function getPreviousRecommendation(
  date: string,
  currentMode: string,
  asOf?: string,
): Promise<string | null> {
  if (currentMode !== 'midday' && currentMode !== 'review') return null;

  const sql = getDb();
  const rows = (await withDbRetry(
    () => sql`
    SELECT mode, entry_time, structure, confidence, suggested_delta, hedge,
           spx, vix, vix1d, full_response, created_at
    FROM analyses
    WHERE date = ${date}
      AND mode IN ('entry', 'midday')
    ORDER BY created_at DESC
    LIMIT ${PREVIOUS_REC_ROW_LIMIT}
  `,
    2,
    10_000,
  )) as PreviousRecRow[];

  if (rows.length === PREVIOUS_REC_ROW_LIMIT) {
    logger.warn(
      { date, limit: PREVIOUS_REC_ROW_LIMIT },
      'previous recommendation read hit its row limit',
    );
  }

  const row = pickPreviousRow(rows, date, currentMode, asOf);
  if (!row) return null;

  const fullResponse = (
    typeof row.full_response === 'string'
      ? JSON.parse(row.full_response)
      : row.full_response
  ) as Record<string, unknown>;

  // Build a concise summary of the previous recommendation
  const lines: string[] = [
    `=== Previous ${row.mode.toUpperCase()} Analysis (${row.entry_time}) ===`,
    `Structure: ${row.structure} | Confidence: ${row.confidence} | Delta: ${row.suggested_delta}Δ`,
    `SPX at analysis: ${row.spx} | VIX: ${row.vix} | VIX1D: ${row.vix1d}`,
    `Hedge: ${row.hedge ?? 'N/A'}`,
  ];

  // Include the reasoning
  if (fullResponse.reasoning) {
    lines.push(`Reasoning: ${String(fullResponse.reasoning)}`);
  }

  // Include structure rationale for full context
  if (fullResponse.structureRationale) {
    lines.push(
      `Structure rationale: ${String(fullResponse.structureRationale)}`,
    );
  }

  // Include key management rules
  const mgmt = fullResponse.managementRules as
    Record<string, unknown> | undefined;
  if (mgmt) {
    if (mgmt.profitTarget)
      lines.push(`Profit target: ${String(mgmt.profitTarget)}`);
    if (Array.isArray(mgmt.stopConditions)) {
      lines.push('Stop conditions:');
      for (const stop of mgmt.stopConditions) {
        lines.push(`  - ${stop}`);
      }
    }
    if (mgmt.flowReversalSignal)
      lines.push(`Flow reversal signal: ${String(mgmt.flowReversalSignal)}`);
  }

  // Include entry plan status
  const plan = fullResponse.entryPlan as Record<string, unknown> | undefined;
  if (plan) {
    lines.push(
      'Entry plan (RECOMMENDED strikes — actual fills are in "Current Open Positions"):',
    );
    if (plan.maxTotalSize)
      lines.push(`Max total size: ${String(plan.maxTotalSize)}`);
    const e1 = plan.entry1 as Record<string, unknown> | undefined;
    const e2 = plan.entry2 as Record<string, unknown> | undefined;
    const e3 = plan.entry3 as Record<string, unknown> | undefined;
    if (e1?.sizePercent)
      lines.push(
        `Entry 1 (recommended): ${String(e1.structure)} ${String(e1.delta)}Δ at ${String(e1.sizePercent)}% — ${String(e1.note ?? '')}`,
      );
    if (e2?.condition) lines.push(`Entry 2 condition: ${String(e2.condition)}`);
    if (e3?.condition) lines.push(`Entry 3 condition: ${String(e3.condition)}`);
  }

  // Include observations (top 3 for context)
  if (Array.isArray(fullResponse.observations)) {
    lines.push('Key observations at that time:');
    for (const obs of fullResponse.observations.slice(0, 3)) {
      lines.push(`  - ${obs}`);
    }
  }

  // Include strike guidance
  const strikes = fullResponse.strikeGuidance as
    Record<string, unknown> | undefined;
  if (strikes) {
    if (strikes.putStrikeNote)
      lines.push(`Put strike guidance: ${String(strikes.putStrikeNote)}`);
    if (strikes.callStrikeNote)
      lines.push(`Call strike guidance: ${String(strikes.callStrikeNote)}`);
  }

  return lines.join('\n');
}
