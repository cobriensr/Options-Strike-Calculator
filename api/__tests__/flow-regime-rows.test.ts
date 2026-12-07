// @vitest-environment node

/**
 * runAggWindow's handling of what a runner hands back: the three result shapes
 * (neon's row array, pglite's `{ rows }`, anything else) and a row whose NUMERIC
 * columns arrive as text, NULL or not a number. The SQL the statement runs is
 * exercised on pglite in flow-regime-sql-integration.test.ts; this file passes
 * a hand-written runner, so no database is involved.
 */

import { describe, expect, it, vi } from 'vitest';

import { runAggWindow } from '../_lib/flow-regime-rows.js';

type Runner = Parameters<typeof runAggWindow>[0];

const START = '2026-06-05T13:30:00.000Z';
const END = '2026-06-05T13:35:00.000Z';
const DATE = '2026-06-05';

/** A result row as neon returns it: every NUMERIC column is a string. */
const RAW = {
  n_trades: '12',
  nd_num: '1.5',
  nd_den: '2',
  idx_put_premium: '3',
  total_premium: '4',
};

const PARSED = {
  nTrades: 12,
  ndNum: 1.5,
  ndDen: 2,
  idxPutPremium: 3,
  totalPremium: 4,
};

const ZERO = {
  nTrades: 0,
  ndNum: 0,
  ndDen: 0,
  idxPutPremium: 0,
  totalPremium: 0,
};

const runWith = (result: unknown): Runner => vi.fn(async () => result);

describe('runAggWindow', () => {
  it('hands the runner the statement text and its parameters', async () => {
    const run = vi.fn(async () => [RAW]);

    await runAggWindow(run, START, END, DATE);

    expect(run).toHaveBeenCalledTimes(1);
    const [text, params] = run.mock.calls[0] as unknown as [string, unknown[]];
    expect(text).toContain('FROM ws_option_trades');
    expect(params.slice(-3)).toEqual([START, END, DATE]);
  });

  it('parses a row array (the neon driver), NUMERIC text to numbers', async () => {
    expect(await runAggWindow(runWith([RAW]), START, END, DATE)).toEqual(
      PARSED,
    );
  });

  it('parses the { rows } shape (the pglite driver)', async () => {
    expect(
      await runAggWindow(runWith({ rows: [RAW] }), START, END, DATE),
    ).toEqual(PARSED);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['an object with no rows', {}],
    ['an object whose rows is not an array', { rows: 'x' }],
    ['a number', 42],
    ['an empty row array', []],
    ['an empty { rows }', { rows: [] }],
  ])('answers all-zero sums for %s', async (_name, result) => {
    expect(await runAggWindow(runWith(result), START, END, DATE)).toEqual(ZERO);
  });

  it.each([
    ['n_trades', 'nTrades'],
    ['nd_num', 'ndNum'],
    ['nd_den', 'ndDen'],
    ['idx_put_premium', 'idxPutPremium'],
    ['total_premium', 'totalPremium'],
  ] as const)(
    'reads a NULL or non-numeric %s as 0 and keeps the other four',
    async (column, field) => {
      for (const bad of [null, 'abc']) {
        const agg = await runAggWindow(
          runWith([{ ...RAW, [column]: bad }]),
          START,
          END,
          DATE,
        );

        expect(agg).toEqual({ ...PARSED, [field]: 0 });
      }
    },
  );
});
