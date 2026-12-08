/**
 * Analysis-related database operations.
 *
 * Handles saving Claude analysis responses, fetching previous
 * recommendations for analysis continuity, and reading the prior day's
 * settlement.
 */

import { getDb, withDbRetry } from './db.js';
import { priorTradingDay } from '../../src/data/marketHours.js';
import { getETDateStr } from '../../src/utils/timezone.js';

// ============================================================
// ANALYSIS
// ============================================================

/**
 * Save a Claude analysis response, linked to a snapshot if available.
 */
export async function saveAnalysis(
  context: {
    selectedDate?: string;
    entryTime?: string;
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
  const mode = analysis.mode ?? 'entry';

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
 * Fetch the previous recommendation for a given date based on the current mode.
 *
 * Logic:
 *   - "entry" mode: No previous recommendation needed (returns null)
 *   - "midday" mode: Get the most recent analysis for this date
 *     (could be an entry or a previous midday — whatever came last)
 *   - "review" mode: Get the most recent midday analysis for this date,
 *     falling back to the most recent entry if no midday exists
 *
 * Returns a formatted string for Claude prompt context, or null if nothing found.
 */
export async function getPreviousRecommendation(
  date: string,
  currentMode: string,
): Promise<string | null> {
  if (currentMode === 'entry') return null;

  const sql = getDb();

  let rows;

  if (currentMode === 'midday') {
    // Get the most recent analysis for this date (any mode)
    rows = await withDbRetry(
      () => sql`
      SELECT mode, entry_time, structure, confidence, suggested_delta, hedge,
             spx, vix, vix1d, full_response, created_at
      FROM analyses
      WHERE date = ${date}
      ORDER BY created_at DESC
      LIMIT 1
    `,
      2,
      10_000,
    );
  } else if (currentMode === 'review') {
    // Prefer the most recent midday, fall back to most recent entry
    rows = await withDbRetry(
      () => sql`
      SELECT mode, entry_time, structure, confidence, suggested_delta, hedge,
             spx, vix, vix1d, full_response, created_at
      FROM analyses
      WHERE date = ${date}
        AND mode IN ('midday', 'entry')
      ORDER BY
        CASE WHEN mode = 'midday' THEN 0 ELSE 1 END,
        created_at DESC
      LIMIT 1
    `,
      2,
      10_000,
    );
  } else {
    return null;
  }

  if (!rows || rows.length === 0) return null;

  const row = rows[0]!;
  const fullResponse = (
    typeof row.full_response === 'string'
      ? JSON.parse(row.full_response)
      : row.full_response
  ) as Record<string, unknown>;

  // Build a concise summary of the previous recommendation
  const lines: string[] = [
    `=== Previous ${(row.mode as string).toUpperCase()} Analysis (${row.entry_time}) ===`,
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
    | Record<string, unknown>
    | undefined;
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
    | Record<string, unknown>
    | undefined;
  if (strikes) {
    if (strikes.putStrikeNote)
      lines.push(`Put strike guidance: ${String(strikes.putStrikeNote)}`);
    if (strikes.callStrikeNote)
      lines.push(`Call strike guidance: ${String(strikes.callStrikeNote)}`);
  }

  return lines.join('\n');
}
