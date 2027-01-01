// @vitest-environment node
import { describe, it, expect } from 'vitest';
import type { DeltaRow, DeltaRowError } from '../types';
import { rowAtDelta } from './helpers/delta-rows';

// Made up: the helper reads only `delta` and `error`.
const failed: DeltaRowError = { delta: 5, error: 'no strike here' };
const ten = { delta: 10 } as DeltaRow;
const twenty = { delta: 20 } as DeltaRow;
const rows = [failed, ten, twenty];

describe('rowAtDelta', () => {
  it('returns the row at the delta, not the first one', () => {
    expect(rowAtDelta(rows, 10)).toBe(ten);
    expect(rowAtDelta(rows, 20)).toBe(twenty);
  });

  it('throws, naming the delta, when no row has it', () => {
    expect(() => rowAtDelta(rows, 12)).toThrow('no row at delta 12');
    expect(() => rowAtDelta([], 10)).toThrow('no row at delta 10');
  });

  it("throws with the row's own error text when it is an error row", () => {
    expect(() => rowAtDelta(rows, 5)).toThrow(
      'the row at delta 5 is an error: no strike here',
    );
  });
});
