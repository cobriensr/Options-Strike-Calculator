/**
 * The two rules for turning a rebuilt minute of prints into a stored
 * `futures_bars` row: `toBar` builds the bar, `storableContract` says which
 * contract name the column can hold. They live in `api/_lib` so `api/` code
 * and the backfill scripts (`scripts/_lib/futures-bar-backfill.ts` and
 * `futures-bar-repair.ts`) share one copy.
 */

import type { FuturesBarRow } from './futures-bars.js';
import { parseContract, type FuturesRoot } from './futures-contracts.js';
import type { FlowMinute } from './futures-flow-repair.js';

/**
 * The bar for a minute of the scheduled contract, or null when its prices
 * aren't known. Flow is NULL (unknown) unless some print had a known side.
 */
export function toBar(m: FlowMinute): FuturesBarRow | null {
  if (m.ohlc === null) return null;
  return {
    ts: m.ts,
    ...m.ohlc,
    volume: m.volume,
    buyVolume: m.sideSeen ? m.buyVolume : null,
    sellVolume: m.sideSeen ? m.sellVolume : null,
    buyPrints: m.sideSeen ? m.buyPrints : null,
    sellPrints: m.sideSeen ? m.sellPrints : null,
  };
}

/**
 * The scheduled contract as the column can store it. A name that is no
 * outright of the root would fail the column's CHECK for the whole 500-row
 * chunk, bars already stored included, so it is stored as NULL (unknown).
 * A decision row is canonical by construction; a bad one is warned about.
 */
export function storableContract(
  root: FuturesRoot,
  contract: string,
  tsIso: string,
): string | null {
  return parseContract(root, contract, tsIso) === null ? null : contract;
}
