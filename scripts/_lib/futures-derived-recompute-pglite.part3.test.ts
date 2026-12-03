// @vitest-environment node

/**
 * REAL-SQL test for the Phase 4 recompute, part 3 of 6. The reads, the
 * shared recompute functions (computeSnapshot, computeEsBasisChange5m,
 * queryGlobex), the attribution against a Phase 2 backup and the guarded
 * UPDATEs run against pglite (Postgres in WASM), with futures_snapshots and
 * ws_gamma_setup_fires built from the real migrations (#45, #179).
 *
 * This part holds:
 * - the check before each step writes, on every step
 * - --delete-junk-stale on real SQL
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

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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

import {
  markerPath,
  type RecomputeOptions,
} from './futures-derived-recompute.js';
import {
  createDatabase,
  closeDatabase,
  prepareTest,
  finishTest,
  ids,
  run,
  errored,
  backups,
  startedFile,
  dump,
  snapshotValues,
  fireValue,
  staleRowsNotJunk,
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

describe('the check before each step writes, on every step (pglite)', () => {
  /** The nth write transaction rejects; the next run is a fresh process. */
  async function failAt(nth: number, step: string): Promise<void> {
    hooks.failWriteAt = { nth, error: new Error('deadlock detected') };
    expect(await run()).toBe(1);
    expect(errored()).toMatch(
      new RegExp(`apply failed: ${step}: deadlock detected`),
    );
    // The step had recorded its start before the write that failed.
    expect(existsSync(startedFile(step))).toBe(true);
    expect(existsSync(markerPath(workDir, step as 'snapshots'))).toBe(false);
    hooks.failWriteAt = null;
    hooks.writes = 0;
    vi.mocked(console.log).mockClear();
    vi.mocked(console.error).mockClear();
  }

  it('refuses a snapshot row changed by hand, before the first step wrote a batch', async () => {
    await failAt(1, 'snapshots');
    expect(existsSync(startedFile('snapshots'))).toBe(true);
    await pg.query(`UPDATE futures_snapshots SET price = 1111 WHERE id = $1`, [
      ids.s10,
    ]);
    expect(await run()).toBe(1);
    expect(errored()).toMatch(
      /apply failed: snapshots: 1 of 4 row\(s\) hold neither the planned old value nor the new one, so snapshots is not written: id \d+: price holds 1111, planned /,
    );
    expect(hooks.writes).toBe(0);
    expect(existsSync(markerPath(workDir, 'snapshots'))).toBe(false);
  });

  it('refuses a pre-market row changed by hand, after the premarket step died', async () => {
    await failAt(2, 'premarket');
    await pg.query(
      `UPDATE market_snapshots
          SET pre_market_data = jsonb_set(pre_market_data, '{globexHigh}', '9999'::jsonb)
        WHERE id = $1`,
      [ids.p1],
    );
    expect(await run()).toBe(1);
    expect(errored()).toMatch(
      /apply failed: premarket: 1 of 1 row\(s\) hold neither the planned old value nor the new one, so premarket is not written: id \d+: globexHigh holds 9999, planned /,
    );
    expect(hooks.writes).toBe(0);
    expect(existsSync(markerPath(workDir, 'premarket'))).toBe(false);
  });

  it('refuses a fire changed by hand, after the fires step died', async () => {
    await failAt(3, 'fires');
    await pg.query(
      `UPDATE ws_gamma_setup_fires SET es_basis_change_5m = 9.99 WHERE id = $1`,
      [ids.f1],
    );
    expect(await run()).toBe(1);
    expect(errored()).toMatch(
      /apply failed: fires: 1 of 3 row\(s\) hold neither the planned old value nor the new one, so fires is not written: id \d+: es_basis_change_5m holds 9.99, planned /,
    );
    expect(hooks.writes).toBe(0);
    expect(existsSync(markerPath(workDir, 'fires'))).toBe(false);
  });

  it('names a read that rejects inside the check, and writes nothing', async () => {
    await failAt(2, 'premarket');
    hooks.failRead = new Error('read rejected');
    expect(await run()).toBe(1);
    expect(errored()).toMatch(/apply failed: premarket: read rejected/);
    expect(hooks.writes).toBe(0);
    expect(existsSync(markerPath(workDir, 'premarket'))).toBe(false);
  });
});

describe('--delete-junk-stale on real SQL (pglite)', () => {
  /** Rows of the whole table, by id. */
  const surviving = async (candidates: number[]): Promise<number[]> =>
    (
      await pg.query<{ id: number }>(
        `SELECT id FROM futures_snapshots WHERE id = ANY($1::int[]) ORDER BY id`,
        [candidates],
      )
    ).rows.map((r) => r.id);
  const countRows = async (): Promise<number> =>
    (
      await pg.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM futures_snapshots`,
      )
    ).rows[0]!.n;
  /** The options of the command the report prints: the snapshots store and the delete. */
  const junkRun = (over: Partial<RecomputeOptions> = {}) =>
    run({
      stores: ['snapshots'],
      expectPremarket: null,
      expectFires: null,
      deleteJunkStale: true,
      expectJunkDeletes: 2,
      ...over,
    });

  it('is off by default: a plain apply keeps the stale rows priced from a deleted bar', async () => {
    expect(await run()).toBe(0);
    expect(await surviving([ids.s6, ids.s9])).toEqual([ids.s6, ids.s9]);
    expect(existsSync(markerPath(workDir, 'junk'))).toBe(false);
  });

  it('deletes exactly the scoped rows, backs them up whole first, and leaves a stale row priced from a real bar', async () => {
    const { real, changed, hourOnly } = await staleRowsNotJunk();
    const rowsBefore = await countRows();
    let backedUp: string[] = [];
    hooks.beforeWrite = (texts) => {
      // Before the first write, and so before the DELETE, the backup holds the full rows.
      if (backedUp.length > 0 || texts.some((t) => /DELETE/.test(t))) return;
      backedUp = backups();
    };
    expect(await junkRun()).toBe(0);

    expect(await surviving([ids.s6, ids.s9])).toEqual([]);
    expect(await countRows()).toBe(rowsBefore - 2);
    // Kept: the stale row priced from a real bar, the stale row nothing matches,
    // and the fresh rows priced from a deleted bar (updated, not deleted).
    expect(
      await surviving([
        real,
        changed,
        hourOnly,
        ids.s4,
        ids.s1,
        ids.s10,
        ids.s11,
      ]),
    ).toHaveLength(7);
    expect(await snapshotValues(ids.s10)).toEqual([
      '6771.2500',
      null,
      null,
      '1.0000',
    ]);

    expect(backedUp).toHaveLength(1);
    const lines = readFileSync(join(workDir, backedUp[0]!), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(
        (l) =>
          JSON.parse(l) as {
            store: string;
            id: number;
            op?: string;
            to: unknown;
            row: Record<string, unknown>;
          },
      );
    expect(lines).toHaveLength(6); // 4 snapshot updates + 2 deleted rows
    const deleted = lines.filter((l) => l.op === 'delete');
    expect(deleted.map((l) => l.id).sort()).toEqual([ids.s6, ids.s9].sort());
    for (const l of deleted) {
      expect(l.store).toBe('snapshots');
      expect(l.to).toBeNull();
      expect(l.row).toMatchObject({
        id: l.id,
        symbol: 'ES',
        price: 7500,
        change_1h_pct: 0,
        volume_ratio: 1,
      });
    }
    expect(existsSync(markerPath(workDir, 'junk'))).toBe(true);
    expect(existsSync(markerPath(workDir, 'snapshots'))).toBe(true);
    // --stores snapshots: the other stores were not written.
    expect(await fireValue(ids.f1)).toBe('0.2');
    expect(existsSync(markerPath(workDir, 'fires'))).toBe(false);
  });

  it('refuses the flag without --expect-junk-deletes, before any write', async () => {
    const before = await dump();
    expect(await junkRun({ expectJunkDeletes: null })).toBe(1);
    expect(errored()).toMatch(
      /--delete-junk-stale needs --expect-junk-deletes J: the count of the dry run you approved/,
    );
    expect(hooks.writes).toBe(0);
    expect(backups()).toEqual([]);
    expect(await dump()).toBe(before);
  });

  it('refuses a count that is not the fresh plan, before any write', async () => {
    const before = await dump();
    expect(await junkRun({ expectJunkDeletes: 3 })).toBe(1);
    expect(errored()).toMatch(
      /the fresh plan deletes 2 junk-priced rows, --expect-junk-deletes 3 was given/,
    );
    expect(hooks.writes).toBe(0);
    expect(backups()).toEqual([]);
    expect(await dump()).toBe(before);
    expect(existsSync(markerPath(workDir, 'junk'))).toBe(false);
  });

  it('fails the step, unmarked, when the delete is silently dropped', async () => {
    hooks.beforeWrite = (texts) => {
      if (texts.some((t) => /DELETE FROM futures_snapshots/.test(t))) {
        hooks.dropWrites = true;
      }
    };
    expect(await junkRun()).toBe(1);
    expect(errored()).toMatch(
      /apply failed: junk: verify failed for junk: 2 of 2 row\(s\) are still there/,
    );
    expect(existsSync(markerPath(workDir, 'junk'))).toBe(false);
    expect(await surviving([ids.s6, ids.s9])).toHaveLength(2);
  });

  it('leaves a row alone that changed since the plan, and says so', async () => {
    hooks.beforeWrite = async (texts) => {
      if (texts.some((t) => /DELETE FROM futures_snapshots/.test(t))) {
        await pg.query(
          `UPDATE futures_snapshots SET price = 7501 WHERE id = $1`,
          [ids.s6],
        );
      }
    };
    expect(await junkRun()).toBe(1);
    expect(errored()).toMatch(/verify failed for junk: 1 of 2 row\(s\)/);
    expect(await surviving([ids.s6, ids.s9])).toEqual([ids.s6]);
    expect(existsSync(markerPath(workDir, 'junk'))).toBe(false);
  });

  it('fails the step, unmarked, when the delete itself rejects: the rows stay and the backup is on disk', async () => {
    // The snapshots update is the first write, the DELETE the second.
    hooks.failWriteAt = { nth: 2, error: new Error('deadlock detected') };
    expect(await junkRun()).toBe(1);
    expect(errored()).toMatch(/apply failed: junk: deadlock detected/);
    expect(existsSync(markerPath(workDir, 'junk'))).toBe(false);
    expect(await surviving([ids.s6, ids.s9])).toEqual([ids.s6, ids.s9]);
    // The snapshots store finished before the delete and is marked; the backup
    // holds the two rows that were to go.
    expect(existsSync(markerPath(workDir, 'snapshots'))).toBe(true);
    const files = backups();
    expect(files).toHaveLength(1);
    const lines = readFileSync(join(workDir, files[0]!), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { op?: string; id: number });
    expect(
      lines
        .filter((l) => l.op === 'delete')
        .map((l) => l.id)
        .sort(),
    ).toEqual([ids.s6, ids.s9].sort());
  });

  it('fails the step, unmarked, when anything else left the table during the delete', async () => {
    hooks.beforeWrite = async (texts) => {
      if (texts.some((t) => /DELETE FROM futures_snapshots/.test(t))) {
        await pg.query(`DELETE FROM futures_snapshots WHERE id = $1`, [ids.s4]);
      }
    };
    expect(await junkRun()).toBe(1);
    expect(errored()).toMatch(
      /verify failed for junk: \d+ rows in scope before, \d+ after, \d+ expected/,
    );
    expect(await surviving([ids.s6, ids.s9])).toEqual([]);
    expect(existsSync(markerPath(workDir, 'junk'))).toBe(false);
  });

  it('finishes the delete from the saved plan after a rejected delete, and refuses when a planned row changed meanwhile', async () => {
    hooks.failWriteAt = { nth: 2, error: new Error('deadlock detected') };
    expect(await junkRun()).toBe(1);
    expect(existsSync(join(workDir, 'junk.started'))).toBe(true);
    expect(await surviving([ids.s6, ids.s9])).toEqual([ids.s6, ids.s9]);
    hooks.failWriteAt = null;
    hooks.writes = 0;
    vi.mocked(console.error).mockClear();
    // A row changed by hand since the plan: the resume stops before deleting anything.
    await pg.query(`UPDATE futures_snapshots SET price = 7501 WHERE id = $1`, [
      ids.s6,
    ]);
    expect(await junkRun()).toBe(1);
    expect(errored()).toMatch(
      /apply failed: junk: 1 of 2 row\(s\) hold neither the planned old value nor the new one, so junk is not written: id \d+: price holds 7501/,
    );
    expect(hooks.writes).toBe(0);
    expect(await surviving([ids.s6, ids.s9])).toEqual([ids.s6, ids.s9]);
    // Put the row back, and let the other be gone already (a delete that failed
    // part way): the resume deletes what is left, from the plan, with no planning.
    await pg.query(`UPDATE futures_snapshots SET price = 7500 WHERE id = $1`, [
      ids.s6,
    ]);
    await pg.query(`DELETE FROM futures_snapshots WHERE id = $1`, [ids.s9]);
    vi.mocked(console.log).mockClear();
    vi.mocked(console.error).mockClear();
    expect(await junkRun()).toBe(0);
    expect(errored()).toBe('');
    expect(await surviving([ids.s6, ids.s9])).toEqual([]);
    expect(existsSync(markerPath(workDir, 'junk'))).toBe(true);
    const logged = vi
      .mocked(console.log)
      .mock.calls.map((c) => String(c[0]))
      .join('\n');
    expect(logged).toContain('Resuming from');
    expect(logged).not.toContain('rows in range');
  });

  it('is done once: the marker skips it, and the fresh plan then lists no row', async () => {
    expect(await junkRun()).toBe(0);
    vi.mocked(console.log).mockClear();
    expect(await junkRun({ expectSnapshots: 0, expectJunkDeletes: 0 })).toBe(0);
    const logged = vi
      .mocked(console.log)
      .mock.calls.map((c) => String(c[0]))
      .join('\n');
    expect(logged).toContain(
      'the junk delete is marked done and has nothing left to delete',
    );
    expect(backups()).toHaveLength(1);
  });
});
