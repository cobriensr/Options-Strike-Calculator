// @vitest-environment node

/**
 * scripts/derive-vega-spike-floors.mjs against a real Postgres (PGlite): which
 * minutes of vega_flow_etf its percentiles are taken over. The monitor judges
 * the regular session only, so a floor must not come from the hours around it.
 * Made-up values throughout; the script runs on import, as from the shell.
 */

import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { applyMigration } from '../../api/__tests__/pglite-migrations';

const state = vi.hoisted(() => ({ db: null }));

vi.mock('@neondatabase/serverless', () => ({
  neon:
    () =>
    async (strings, ...values) => {
      const text = strings.reduce((sql, part, i) => `${sql}$${i}${part}`);
      return (await state.db.query(text, values)).rows;
    },
}));

/** A flow of `flow` at each of `minutes` one-minute bars from a UTC instant. */
async function addBars(ticker, fromUtc, flow, minutes = 1) {
  await state.db.query(
    `INSERT INTO vega_flow_etf
       (ticker, date, timestamp, dir_vega_flow, otm_dir_vega_flow,
        total_vega_flow, otm_total_vega_flow, dir_delta_flow,
        otm_dir_delta_flow, total_delta_flow, otm_total_delta_flow,
        transactions, volume)
     SELECT $1, (t.ts AT TIME ZONE 'America/New_York')::date, t.ts, $3,
            0, 0, 0, 0, 0, 0, 0, 1, 1
       FROM generate_series(0, $4::int - 1) AS n
      CROSS JOIN LATERAL (
        SELECT $2::timestamptz + make_interval(mins => n) AS ts) AS t`,
    [ticker, fromUtc, flow, minutes],
  );
}

/** A flow far above the session's, so a bar read outside it shows in `max`. */
const OUTSIDE = 9_000_000;

let lines = [];
const env = process.env;

beforeAll(async () => {
  state.db = new PGlite();
  for (const id of [92, 129]) await applyMigration(state.db, id);

  for (const ticker of ['SPY', 'QQQ']) {
    // Winter full day (ET = UTC-5): 120 bars from 09:30, and the last at 15:59.
    await addBars(ticker, '2026-11-25T14:30:00Z', -20_000, 120);
    await addBars(ticker, '2026-11-25T20:59:00Z', 30_000);
    await addBars(ticker, '2026-11-25T14:29:00Z', OUTSIDE); // 09:29
    await addBars(ticker, '2026-11-25T21:00:00Z', OUTSIDE); // 16:00
    // Half day: the last bar is 12:59.
    await addBars(ticker, '2026-11-27T17:59:00Z', 40_000);
    await addBars(ticker, '2026-11-27T18:00:00Z', OUTSIDE); // 13:00
    // Summer (ET = UTC-4).
    await addBars(ticker, '2026-05-01T13:30:00Z', 25_000); // 09:30
    await addBars(ticker, '2026-05-01T13:29:00Z', OUTSIDE); // 09:29
  }

  process.env = { ...env, DATABASE_URL: 'postgres://u:p@ep-test.neon.tech/db' };
  vi.spyOn(console, 'log').mockImplementation((...args) => {
    lines.push(args.join(' '));
  });
  await import('../derive-vega-spike-floors.mjs');
}, 60_000);

afterAll(async () => {
  process.env = env;
  lines = [];
  vi.restoreAllMocks();
  await state.db.close();
});

describe('derive-vega-spike-floors', () => {
  it('takes each ticker’s percentiles from the regular session only, half days to 13:00 ET', () => {
    const text = lines.join('\n');
    // 120 + 15:59 + the half day's 12:59 + the summer 09:30.
    expect(text).toContain('SPY: n_bars = 123');
    expect(text).toContain('QQQ: n_bars = 123');
    expect(lines.filter((l) => l.trim().startsWith('max'))).toEqual([
      '    max   = +40.0K\n',
      '    max   = +40.0K\n',
    ]);
  });
});
