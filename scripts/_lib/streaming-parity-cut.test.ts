// @vitest-environment node
/**
 * The parity dump's print cut against the study's `in_cut` (scripts/_cumvol_engine.py), as the
 * fixture's `inCut` table records it. scripts/gen_streaming_parity_fixture.py writes the table from
 * the Python ticker sets, one row for every root of either set at DTE 0 to 4.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  LOTTERY_EXTENDED_TICKERS,
  LOTTERY_V3_TICKERS,
} from '../../api/_lib/lottery-finder.js';
import { inCutStudy } from './streaming-parity-cut.js';

const { inCut } = JSON.parse(
  readFileSync(
    new URL(
      '../../api/__tests__/fixtures/lottery-streaming-parity.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as { inCut: [root: string, dte: number, cut: boolean][] };

describe('inCutStudy', () => {
  it("gives the study's answer for every row of the fixture's table", () => {
    const wrong = inCut.filter(
      ([root, dte, cut]) => inCutStudy(root, dte) !== cut,
    );
    expect(wrong).toEqual([]);
    expect(new Set(inCut.map(([, , cut]) => cut))).toEqual(
      new Set([true, false]),
    );
  });

  // The table is built from the Python sets, so a root only the TypeScript sets hold would be
  // missing from it, and a root only Python holds would give a row the TypeScript answers false.
  it('takes its roots from sets that hold exactly the ones in the table', () => {
    expect(new Set(inCut.map(([root]) => root))).toEqual(
      new Set([...LOTTERY_V3_TICKERS, ...LOTTERY_EXTENDED_TICKERS]),
    );
    expect(new Set(inCut.map(([, dte]) => dte))).toEqual(
      new Set([0, 1, 2, 3, 4]),
    );
  });

  it.each([
    ['a root in neither set', 'ZZZZ', 0],
    ['a root in neither set', 'ZZZZ', 2],
    ['an expiry already past', 'SPY', -1],
    ['an expiry already past', 'NVDA', -1],
    ['a root in lower case, which the study does not fold', 'spy', 0],
  ])('cuts %s: %s at %i DTE', (_why, root, dte) => {
    expect(inCutStudy(root, dte)).toBe(false);
  });
});
