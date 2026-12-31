/**
 * The study's print cut, `in_cut` in scripts/_cumvol_engine.py with nothing
 * excluded (so RUTW stays in), over the detector's ticker lists. The streaming
 * parity dump (scripts/streaming-parity-dump.ts) keeps the prints it accepts, as
 * the study's `load_ws_jsonl_day` does.
 */
import {
  LOTTERY_EXTENDED_TICKERS,
  LOTTERY_V3_TICKERS,
} from '../../api/_lib/lottery-finder.js';

const V3 = new Set<string>(LOTTERY_V3_TICKERS);
const EXTENDED = new Set<string>(LOTTERY_EXTENDED_TICKERS);
// The extended names that fire at 0 DTE only (`_MODE_B_EXCLUDED`).
const MODE_B_EXCLUDED = new Set(['SPY', 'IWM']);
const MAX_DTE = 3;

/**
 * Whether a print of `root` at `dte` can fire in Lottery Finder's universe: a
 * V3 name at 0 DTE, or an extended name other than SPY and IWM at 1 to 3 DTE.
 */
export function inCutStudy(root: string, dte: number): boolean {
  if (dte === 0) return V3.has(root);
  if (dte >= 1 && dte <= MAX_DTE) {
    return EXTENDED.has(root) && !MODE_B_EXCLUDED.has(root);
  }
  return false;
}
