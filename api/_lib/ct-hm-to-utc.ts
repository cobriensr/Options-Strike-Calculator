/**
 * Shared by the two per-fire chart endpoints (`lottery-contract-tape`,
 * `net-flow-history`), whose `from` / `to` params are HH:MM CT wall-clock
 * strings that must line up across both when the chart layer fetches them in
 * parallel.
 */

import { ctToUtc } from '../../src/components/LotteryFinder/ct-window.js';

/** The number at `index` of an `HH:MM` split; 0 for a part that is missing. */
function partAt(parts: string[], index: number): number {
  return Number(parts[index] ?? 0);
}

/**
 * Convert an HH:MM CT wall-clock string on the given date to a UTC ISO
 * timestamp. `ctToUtc` reads the Chicago offset in force at that wall-clock
 * time, so it holds for any time of day, including either side of a DST
 * change.
 */
export function ctHmToUtc(date: string, hm: string): string {
  const parts = hm.split(':');
  return ctToUtc(date, partAt(parts, 0), partAt(parts, 1));
}
