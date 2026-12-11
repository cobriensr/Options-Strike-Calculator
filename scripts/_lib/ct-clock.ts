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
