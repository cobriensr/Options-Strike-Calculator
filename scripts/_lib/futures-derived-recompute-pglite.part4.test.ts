// @vitest-environment node

/**
 * REAL-SQL test for the Phase 4 recompute, part 4 of 6. The reads, the
 * shared recompute functions (computeSnapshot, computeEsBasisChange5m,
 * queryGlobex), the attribution against a Phase 2 backup and the guarded
 * UPDATEs run against pglite (Postgres in WASM), with futures_snapshots and
 * ws_gamma_setup_fires built from the real migrations (#45, #179).
 *
 * This part holds:
 * - --apply refuses before any write
 * - --rewrite-stale-at-write, the frozen-run clause
 *
 * The suite is six files so that they run in parallel, one file being about a
 * sixth of the time (docs/superpowers/specs/test-speed-2026-12-02.md, Phase
 * 2.1). Vitest hoists `vi.mock` and `vi.hoisted` per file, so each part keeps
 * its own hooks, its six mocks and its beforeAll, afterAll, beforeEach and
 * afterEach; the mock bodies are in futures-derived-recompute.mocks.ts and the
 * fixtures in futures-derived-recompute.fixtures.ts. getDb() emulates
 * production, with the session in UTC like Neon, because computeSnapshot
 * groups days with DATE(ts).
 */

import { existsSync } from 'node:fs';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { markerPath } from './futures-derived-recompute.js';
import {
  createDatabase,
  closeDatabase,
  prepareTest,
  finishTest,
  bar,
  snapshotDay,
  ids,
  ALL,
  run,
  dry,
  errored,
  report,
  backups,
  dump,
  snapshotValues,
  frozenDay,
  detector,
  run20,
  staleRun,
  price,
  pg,
  workDir,
} from './futures-derived-recompute.fixtures.js';

// `await import()`: a hoisted block and a mock factory run before this file's
// imports, and the mocks module imports nothing this file mocks.
const hooks = await vi.hoisted(async () =>
  (await import('./futures-derived-recompute.mocks.js')).createHooks(),
);

vi.mock('./futures-derived-batch.js', async () =>
  (await import('./futures-derived-recompute.mocks.js')).batchMock(hooks),
);
vi.mock('node:fs', async (importOriginal) =>
  (await import('./futures-derived-recompute.mocks.js')).fsMock(
    hooks,
    await importOriginal<typeof import('node:fs')>(),
  ),
);
vi.mock('../../api/_lib/db.js', async (importOriginal) =>
  (await import('./futures-derived-recompute.mocks.js')).dbMock(
    hooks,
    await importOriginal<typeof import('../../api/_lib/db.js')>(),
  ),
);
vi.mock('../../api/_lib/api-helpers.js', async (importOriginal) =>
  (await import('./futures-derived-recompute.mocks.js')).apiHelpersMock(
    hooks,
    await importOriginal<typeof import('../../api/_lib/api-helpers.js')>(),
  ),
);
vi.mock('../../api/_lib/axiom.js', async () =>
  (await import('./futures-derived-recompute.mocks.js')).axiomMock(),
);
vi.mock('../../api/_lib/logger.js', async () =>
  (await import('./futures-derived-recompute.mocks.js')).loggerMock(),
);

// Six roots, a 1,296-row control and the information window make each run take
// seconds, and some tests run the tool three times.
vi.setConfig({ testTimeout: 90_000 });

beforeAll(async () => {
  await createDatabase(hooks);
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

beforeEach(async () => {
  await prepareTest(hooks);
}, 60_000);

afterEach(() => {
  finishTest();
});

// ── --apply refusals ────────────────────────────────────────────────────────

describe('--apply refuses before any write', () => {
  const expectNothingWritten = async (before: string) => {
    expect(hooks.writes).toBe(0);
    expect(backups()).toEqual([]);
    expect(await dump()).toBe(before);
    for (const store of ALL)
      expect(existsSync(markerPath(workDir, store))).toBe(false);
  };

  it('when a total differs from the approved dry run', async () => {
    const before = await dump();
    expect(await run({ expectFires: 4 })).toBe(1);
    expect(errored()).toMatch(
      /fires: the fresh plan changes 3 rows, --expect-fires 4 was given/,
    );
    await expectNothingWritten(before);
  });

  it('when the snapshot method control does not reproduce what is stored', async () => {
    await pg.query(
      `UPDATE futures_snapshots SET volume_ratio = 0.5 WHERE id = (SELECT max(id) FROM futures_snapshots WHERE symbol = 'ES')`,
    );
    const before = await dump();
    expect(await run()).toBe(1);
    expect(errored()).toMatch(
      /snapshots: control set matches \(a thin root: or is explained by a late bar\) 1295 of 1296 \(99\.9%\), not 100%/,
    );
    await expectNothingWritten(before);
  });

  it('when the method control is too small: under 200 rows or 3 days per symbol', async () => {
    await pg.query(
      `DELETE FROM futures_snapshots WHERE symbol = 'ES' AND ts >= '2026-11-04'`,
    );
    const before = await dump();
    expect(await run()).toBe(1);
    expect(errored()).toMatch(
      /snapshots: ES: the method control has 72 rows over 1 days, 200 rows over 3 days are needed/,
    );
    await expectNothingWritten(before);
  });

  it("when a stored pre-market high is above what today's bars give", async () => {
    await pg.query(
      `UPDATE market_snapshots SET pre_market_data = jsonb_set(pre_market_data, '{globexHigh}', '7500') WHERE id = $1`,
      [ids.pc],
    );
    const before = await dump();
    expect(await run()).toBe(1);
    expect(errored()).toMatch(
      /premarket: subset check holds for 1 of 2 \(50\.0%\), not 100%/,
    );
    expect(report()).toContain(
      'mismatch stored high above the recomputed high: 1',
    );
    await expectNothingWritten(before);
  });

  it("when a stored pre-market low is below what today's bars give", async () => {
    await pg.query(
      `UPDATE market_snapshots SET pre_market_data = jsonb_set(pre_market_data, '{globexLow}', '7370') WHERE id = $1`,
      [ids.pc],
    );
    const before = await dump();
    expect(await run()).toBe(1);
    expect(errored()).toMatch(
      /premarket: subset check holds for 1 of 2 \(50\.0%\), not 100%/,
    );
    expect(report()).toContain(
      'mismatch stored low below the recomputed low: 1',
    );
    await expectNothingWritten(before);
  });

  it('when a store has no control rows at all', async () => {
    await pg.query(
      `DELETE FROM ws_gamma_setup_fires WHERE id = ANY($1::bigint[])`,
      [[ids.fc1, ids.fc2]],
    );
    expect(await run({ expectFires: 3 })).toBe(1);
    expect(errored()).toMatch(/fires: the control set is empty/);
    expect(hooks.writes).toBe(0);
  });

  it('when the backup file comes out short: the count in the file is checked before the first UPDATE', async () => {
    hooks.shortBackup = true;
    const before = await dump();
    expect(await run()).toBe(1);
    expect(errored()).toMatch(/backup .*backup-.* has 1 lines, expected 8/);
    expect(hooks.writes).toBe(0);
    expect(await dump()).toBe(before);
    for (const store of ALL)
      expect(existsSync(markerPath(workDir, store))).toBe(false);
  });

  it('whatever --stores says: --apply --stores fires still refuses on a failing snapshot control', async () => {
    await pg.query(
      `UPDATE futures_snapshots SET price = price + 1 WHERE id = (SELECT max(id) FROM futures_snapshots)`,
    );
    const before = await dump();
    expect(
      await run({
        stores: ['fires'],
        expectSnapshots: null,
        expectPremarket: null,
        expectFires: 3,
      }),
    ).toBe(1);
    expect(errored()).toMatch(
      /snapshots: control set matches \(a thin root: or is explained by a late bar\) 1295 of 1296 \(99\.9%\), not 100%/,
    );
    await expectNothingWritten(before);
  });

  it('whatever --stores says: --apply --stores fires still refuses on a failing pre-market subset check', async () => {
    await pg.query(
      `UPDATE market_snapshots SET pre_market_data = jsonb_set(pre_market_data, '{globexHigh}', '7500') WHERE id = $1`,
      [ids.pc],
    );
    const before = await dump();
    expect(
      await run({
        stores: ['fires'],
        expectSnapshots: null,
        expectPremarket: null,
        expectFires: 3,
      }),
    ).toBe(1);
    expect(errored()).toMatch(/premarket: subset check holds for 1 of 2/);
    await expectNothingWritten(before);
  });

  it('during market hours, before it reads anything', async () => {
    vi.setSystemTime(new Date('2026-11-09T16:00:00Z')); // Monday 11:00 ET
    const calls = hooks.calls.length;
    expect(await run()).toBe(1);
    expect(errored()).toMatch(/Refusing to --apply during market hours/);
    expect(hooks.calls.length).toBe(calls);
    expect(hooks.writes).toBe(0);
  });
});

describe('--rewrite-stale-at-write on real SQL (pglite)', () => {
  describe('the frozen-run clause', () => {
    it('writes a run of 20 minutes at a price no bar has, and not a run of exactly 15, and reports the clause rows and the run', async () => {
      await frozenDay('ES', '2026-06-11', '2026-06-10');
      await frozenDay('ES', '2026-06-12', '2026-06-09');
      const long = await run20('ES', '2026-06-11', 7123);
      const short = await run20('ES', '2026-06-12', 7124, 4);
      expect(await dry({ detectorDays: detector() })).toBe(0);
      const text = report();
      const head =
        'stale-at-write rows (opt-in --rewrite-stale-at-write; the stored price is the close of a bar older than 15 min at the row, the recompute is fresh, every differing field the normal step does not write)';
      expect(text).toContain(
        `${head}: 5 planned (5 in the span, 0 after it, up to 2026-10-01T00:00:00Z)`,
      );
      expect(text).toContain(
        'adds 5 of these rows, 0 of them in the 2026-09-04 to 09-28 outage',
      );
      // No bar has 7123, so the line names the run, not a matched bar.
      expect(text).toContain(
        `ES 2026-06-11T14:50:00.250Z id ${long[0]}: price 7123 -> 7010 (113.00), no bar has the stored price, the row is in a frozen run of 5 rows from 2026-06-11T14:50:00.250Z to 2026-06-11T15:10:00.250Z; writes price, change1hPct, changeDayPct, volumeRatio`,
      );
      expect(text).toContain(
        '2026-06-11T14:50:00.250Z .. 2026-06-11T15:10:00.250Z, 5 rows, price 7123, recompute 7010 to 7012',
      );
      // The run of exactly 15 minutes stays on the safety-net list and in the other
      // not-written lists; the 20-minute run, which the stale step writes, is in none of them.
      expect(text).toContain(
        `id ${short[0]}: stored 7124, recomputed 7010, difference 114.00, recomputable, price not affected`,
      );
      expect(text).toContain(
        `id ${short[0]}: stored 7124, recomputed 7010, difference 114.00, method drift, price not affected [over 0.15% of the price]`,
      );
      expect(text).toContain(
        `id ${short[0]}: stored 7124, recomputed 7010, difference 114.00, no pre-repair bar has the stored price [over 0.15% of the price]`,
      );
      for (const id of long) {
        expect(text).not.toContain(`id ${id}: stored 7123, recomputed`);
      }
      const code = await staleRun({
        expectSnapshots: 4,
        expectStaleRewrites: 5,
      });
      expect([code, errored()]).toEqual([0, '']);
      expect(await price(long[0]!)).toBe('7010.0000');
      expect(await price(long[1]!)).toBe('7010.0000');
      expect(await price(long[2]!)).toBe('7012.0000');
      expect(await price(long[4]!)).toBe('7012.0000');
      for (const id of short) expect(await price(id)).toBe('7124.0000');
    });

    it('reports the range of the recompute over a run, whichever way the bars move', async () => {
      // The bars fall after the first rows: the recompute goes 7010, 7010, 6990, 6990, 6990.
      await snapshotDay('ES', '2026-06-17', '2026-06-16', 7000, 7007);
      await bar('ES', '2026-06-17T14:42:00Z', 7010, 100);
      await bar('ES', '2026-06-17T14:58:00Z', 6990, 100);
      await run20('ES', '2026-06-17', 7123);
      expect(await dry({ detectorDays: detector() })).toBe(0);
      expect(report()).toContain(
        '2026-06-17T14:50:00.250Z .. 2026-06-17T15:10:00.250Z, 5 rows, price 7123, recompute 6990 to 7010',
      );
    });

    it('leaves the rows the stale step writes out of the unaffected-field counts', async () => {
      await frozenDay('ES', '2026-06-11', '2026-06-10');
      const long = await run20('ES', '2026-06-11', 7123);
      const driftPrice = (t: string): number =>
        Number(
          /ES: rows in range[\s\S]*?\(not written, after every planned step with the opt-in steps on\): price=(\d+)/.exec(
            t,
          )?.[1],
        );
      expect(await dry({ detectorDays: detector() })).toBe(0);
      const withRun = driftPrice(report());
      // The five rows are in the stale plan, so taking them away changes nothing here.
      await pg.query(
        `DELETE FROM futures_snapshots WHERE id = ANY($1::int[])`,
        [long],
      );
      expect(await dry({ detectorDays: detector() })).toBe(0);
      expect(driftPrice(report())).toBe(withRun);
      expect(Number.isNaN(withRun)).toBe(false);
    });

    it('leaves a flat run whose recompute equals the stored values: a second plan writes nothing', async () => {
      // A market that really was flat: every bar closes 6900. The first apply writes
      // the 1h change and the volume ratio of the five rows (the price is already 6900);
      // after it each row equals its recompute, the run is still 20 minutes of one
      // price, and nothing is left to write.
      await snapshotDay('ES', '2026-06-16', '2026-06-15', 6900, 6900);
      await bar('ES', '2026-06-16T14:42:00Z', 6900, 100);
      await bar('ES', '2026-06-16T14:58:00Z', 6900, 100);
      const ids = await run20('ES', '2026-06-16', 6900);
      const first = await staleRun({
        expectSnapshots: 4,
        expectStaleRewrites: 5,
      });
      expect([first, errored()]).toEqual([0, '']);
      const settled = await Promise.all(ids.map((id) => snapshotValues(id)));
      for (const [p, , day] of settled) {
        expect(p).toBe('6900.0000');
        expect(day).toBe('0.0000');
      }
      const second = await staleRun({
        expectSnapshots: 0,
        expectStaleRewrites: 0,
        force: true,
      });
      expect([second, errored()]).toEqual([0, '']);
      expect(await Promise.all(ids.map((id) => snapshotValues(id)))).toEqual(
        settled,
      );
    });

    it("leaves a thin root's run in the span, and rewrites the same run after the span end", async () => {
      await frozenDay('RTY', '2026-06-11', '2026-06-10');
      await frozenDay('RTY', '2026-07-08', '2026-07-07');
      const inSpan = await run20('RTY', '2026-06-11', 7123);
      const after = await run20('RTY', '2026-07-08', 7123);
      expect(await dry({ detectorDays: detector() })).toBe(0);
      const head =
        'stale-at-write rows (opt-in --rewrite-stale-at-write; the stored price is the close of a bar older than 15 min at the row, the recompute is fresh, every differing field the normal step does not write)';
      expect(report()).toContain(
        `${head}: 5 planned (0 in the span, 5 after it, up to 2026-10-01T00:00:00Z); 5 more before the span end are left (D1: this root's bars there are still month-mixed)`,
      );
      const code = await staleRun({
        expectSnapshots: 4,
        expectStaleRewrites: 5,
      });
      expect([code, errored()]).toEqual([0, '']);
      for (const id of inSpan) expect(await price(id)).toBe('7123.0000');
      expect(await price(after[0]!)).toBe('7010.0000');
      expect(await price(after[4]!)).toBe('7012.0000');
    });

    it('counts the rows of the September outage on their own, by day', async () => {
      // 09-03 and 09-29 are just outside the window, 09-10 inside.
      for (const [date, prior] of [
        ['2026-09-03', '2026-09-02'],
        ['2026-09-10', '2026-09-09'],
        ['2026-09-29', '2026-09-28'],
      ] as const) {
        await frozenDay('ES', date, prior);
        await run20('ES', date, 7123);
      }
      expect(await dry({ detectorDays: detector() })).toBe(0);
      expect(report()).toContain(
        'adds 15 of these rows, 5 of them in the 2026-09-04 to 09-28 outage',
      );
    });
  });
});
