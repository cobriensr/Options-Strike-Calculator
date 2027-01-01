import type { DeltaRow, DeltaRowError, DeltaTarget } from '../../types';

/**
 * The row at `delta`, for a test that needs one. Throws when there is none, so
 * a test whose lookup finds nothing fails instead of returning early and
 * passing. Call it inside a test: a throw at file or describe scope is a load
 * error, not a failed test.
 */
export function rowAtDelta(
  rows: ReadonlyArray<DeltaRow | DeltaRowError>,
  delta: DeltaTarget,
): DeltaRow {
  const row = rows.find((r) => r.delta === delta);
  if (row == null) throw new Error(`no row at delta ${delta}`);
  if ('error' in row) {
    throw new Error(`the row at delta ${delta} is an error: ${row.error}`);
  }
  return row;
}
