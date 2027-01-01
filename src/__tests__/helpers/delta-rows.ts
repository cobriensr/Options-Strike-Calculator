import type {
  DeltaRow,
  DeltaRowError,
  DeltaTarget,
  StrikeError,
  StrikeResult,
} from '../../types';

/** `row` as a priced row. Throws with the row's own error text when it isn't. */
function notAnError(row: DeltaRow | DeltaRowError): DeltaRow {
  if ('error' in row) {
    throw new Error(`the row at delta ${row.delta} is an error: ${row.error}`);
  }
  return row;
}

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
  return notAnError(row);
}

/**
 * Every row, for a test that checks each one. Throws on the first error row and
 * on an empty list, so a loop over the result cannot pass by skipping rows or
 * by never running. Call it inside a test, as `rowAtDelta`.
 */
export function everyRow(
  rows: ReadonlyArray<DeltaRow | DeltaRowError>,
): DeltaRow[] {
  if (rows.length === 0) throw new Error('no rows');
  return rows.map(notAnError);
}

/**
 * The strikes, for a test that needs them. Throws the calculation's error text
 * instead, so a test cannot pass by skipping its checks. Call it inside a test,
 * as `rowAtDelta`.
 */
export function strikesOrThrow(
  result: StrikeResult | StrikeError,
): StrikeResult {
  if ('error' in result) {
    throw new Error(`calcStrikes returned an error: ${result.error}`);
  }
  return result;
}
