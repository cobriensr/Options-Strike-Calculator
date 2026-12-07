/**
 * The pure helpers of scripts/grade-periscope-day.mjs, kept apart so the
 * scripts suite can test them: that script connects to Neon when it loads.
 *
 *   - eodForDate: the UTC instant of 15:00 CT (the 0DTE SPX cash-settle
 *     reference) on a trading date, right in both CDT and CST;
 *   - formatSlotLine: the one line per graded slot that `--dry-run` prints,
 *     so a few slots can be hand-checked against the candles before a
 *     re-grade writes.
 */

import { GRADER_THRESHOLDS } from '../../api/_lib/periscope-grades-types.js';
import type { Grade } from '../../api/_lib/periscope-grades-types.js';
import { ctWallClockToUtcIso, getCTTime } from '../../src/utils/timezone.js';

/** 15:00 CT as minutes past CT midnight. */
const EOD_CT_MINUTES =
  GRADER_THRESHOLDS.EOD_HOUR_CT * 60 + GRADER_THRESHOLDS.EOD_MINUTE_CT;

/**
 * EOD for a trading date: 15:00 CT as a `Date`. It is 20:00 UTC in CDT
 * (March to November) and 21:00 UTC in CST; the script once pinned 20:00 UTC
 * for every date, an hour early from November to March.
 *
 * Returns `null` when `dateStr` is not a real YYYY-MM-DD calendar date, so
 * the caller can stop and name it.
 */
export function eodForDate(dateStr: string): Date | null {
  const iso = ctWallClockToUtcIso(dateStr, EOD_CT_MINUTES);
  return iso == null ? null : new Date(iso);
}

/** The fields of a `Grade` that `formatSlotLine` prints. */
type SlotLineGrade = Pick<
  Grade,
  | 'periscopeAnalysisId'
  | 'slotCapturedAt'
  | 'mode'
  | 'biasCall'
  | 'biasCorrect'
  | 'regimeCorrect'
>;

/**
 * One `--dry-run` line per graded slot: analysis id, slot time (CT), mode,
 * the bias call and the two verdicts. A verdict the grader left ungraded
 * (a `no-trade` bias, an unmapped regime, no candles) prints `null`, never
 * `false`.
 */
export function formatSlotLine(grade: SlotLineGrade): string {
  const { hour, minute } = getCTTime(new Date(grade.slotCapturedAt));
  const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  return [
    `  #${grade.periscopeAnalysisId}`,
    `${time} CT`,
    grade.mode,
    `bias=${grade.biasCall}`,
    `bias_correct=${grade.biasCorrect}`,
    `regime_correct=${grade.regimeCorrect}`,
  ].join('  ');
}
