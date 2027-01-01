// @vitest-environment node
import { describe, it, expect } from 'vitest';
import type { DeltaRow, DeltaRowError, StrikeResult } from '../types';
import { everyRow, rowAtDelta, strikesOrThrow } from './helpers/delta-rows';

// Made up: the helpers read only `delta` and `error`.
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

describe('everyRow', () => {
  it('returns every row, in order', () => {
    expect(everyRow([ten, twenty])).toEqual([ten, twenty]);
  });

  it("throws with the first error row's delta and text", () => {
    const later: DeltaRowError = { delta: 15, error: 'a second one' };
    expect(() => everyRow([ten, failed, later])).toThrow(
      'the row at delta 5 is an error: no strike here',
    );
  });

  it('throws on an empty list, so a loop over it cannot pass', () => {
    expect(() => everyRow([])).toThrow('no rows');
  });
});

describe('strikesOrThrow', () => {
  const strikes: StrikeResult = {
    putStrike: 5750,
    callStrike: 5850,
    putStrikeSnapped: 5750,
    callStrikeSnapped: 5850,
  };

  it('returns the strikes', () => {
    expect(strikesOrThrow(strikes)).toBe(strikes);
  });

  it("throws with the calculation's own error text", () => {
    expect(() => strikesOrThrow({ error: 'no strike here' })).toThrow(
      'calcStrikes returned an error: no strike here',
    );
  });
});
