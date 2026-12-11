/**
 * The Central-time labels the index-candle history commands print (H1's report
 * and H5's, and the ones after them): every clock time a command shows is CT,
 * labelled, never UTC or the machine's zone. A leaf with one dependency, so a
 * command can import it without pulling in another command.
 */

import { getCTTime } from '../../src/utils/timezone.js';

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** A minute's Central clock time, `08:30` (an instant in epoch ms; seconds and the date are not shown). */
export function ctTime(ms: number): string {
  const { hour, minute } = getCTTime(new Date(ms));
  return `${pad2(hour)}:${pad2(minute)}`;
}

/** A minute's Central clock time, labelled: `08:30 CT`. */
export const ctClock = (ms: number): string => `${ctTime(ms)} CT`;

/** Most runs of minutes a list prints before it says how many more. */
const MAX_RUNS_SHOWN = 8;

/**
 * Minutes (epoch ms) as Central time runs: `08:30-14:59 CT (390 min)` for a
 * run of consecutive minutes, `10:15 CT` for a single one, the runs joined by
 * commas, in time order. A day with nothing for all of its minutes lists as one
 * run, not 390 lines; past 8 runs it ends `and N more run(s)`.
 */
export function minuteRuns(minutes: readonly number[]): string {
  const sorted = [...minutes].sort((a, b) => a - b);
  const runs: string[] = [];
  let start = 0;
  while (start < sorted.length) {
    let end = start;
    while (
      end + 1 < sorted.length &&
      (sorted[end + 1] as number) - (sorted[end] as number) === 60_000
    ) {
      end++;
    }
    const first = sorted[start] as number;
    const last = sorted[end] as number;
    runs.push(
      end === start
        ? ctClock(first)
        : `${ctTime(first)}-${ctClock(last)} (${end - start + 1} min)`,
    );
    start = end + 1;
  }
  const shown = runs.slice(0, MAX_RUNS_SHOWN).join(', ');
  return runs.length > MAX_RUNS_SHOWN
    ? `${shown} and ${runs.length - MAX_RUNS_SHOWN} more run(s)`
    : shown;
}
