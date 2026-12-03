// @vitest-environment node

/**
 * REAL-SQL test for the Phase 4 recompute, part 2 of 6. The reads, the
 * shared recompute functions (computeSnapshot, computeEsBasisChange5m,
 * queryGlobex), the attribution against a Phase 2 backup and the guarded
 * UPDATEs run against pglite (Postgres in WASM), with futures_snapshots and
 * ws_gamma_setup_fires built from the real migrations (#45, #179).
 *
 * This part holds:
 * - --apply on real SQL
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

import { existsSync, readdirSync, readFileSync } from 'node:fs';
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
import { neonConfig } from '@neondatabase/serverless';

import { markerPath, readOnlyFetch } from './futures-derived-recompute.js';
import {
  createDatabase,
  closeDatabase,
  prepareTest,
  finishTest,
  ids,
  ALL,
  run,
  dry,
  errored,
  report,
  backups,
  loggedText,
  dump,
  snapshotValues,
  premarketData,
  fireValue,
  touches,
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

// ── --apply ─────────────────────────────────────────────────────────────────

describe('--apply on real SQL (pglite)', () => {
  it("keeps the dry run's report.txt through an --apply: the apply writes its own copy under a name with its time", async () => {
    expect(await dry()).toBe(0);
    const dryReport = readFileSync(join(workDir, 'report.txt'));

    expect(await run()).toBe(0);

    // The approved report is byte for byte what the dry run wrote.
    expect(readFileSync(join(workDir, 'report.txt'))).toEqual(dryReport);
    const copies = readdirSync(workDir).filter((f) =>
      /^apply-.*-report\.txt$/.test(f),
    );
    expect(copies).toHaveLength(1);
    const applied = readFileSync(join(workDir, copies[0] ?? ''), 'utf8');
    expect(applied).toContain('Apply gate: every check passes.');
    // The run printed the copy's path, and `report()` follows it.
    expect(report()).toBe(applied);
    // The plan, the backup and the markers are where they were.
    expect(existsSync(join(workDir, 'plan.json'))).toBe(true);
    expect(backups()).toHaveLength(1);
    expect(existsSync(markerPath(workDir, 'snapshots'))).toBe(true);
  });

  it('writes only the repair-affected fields of the rows that differ, and keeps everything else', async () => {
    const hand = JSON.stringify(await premarketData(ids.p1hand));
    const untouchedP3 = JSON.stringify(await premarketData(ids.p3));
    const untouchedP4 = JSON.stringify(await premarketData(ids.p4));
    expect(await run()).toBe(0);

    // Planning ran through the read-only fetch; the writes did not (it would
    // have turned them into read-only batches).
    const writes = hooks.calls.filter((c) => !c.readOnly);
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((c) => c.fetchFn === undefined)).toBe(true);
    expect(hooks.plainFetch.every((f) => f === readOnlyFetch)).toBe(true);
    expect(neonConfig.fetchFunction).toBeUndefined();

    // futures_snapshots: S1 follows the recompute in all four fields; S3 in three.
    expect(await snapshotValues(ids.s1)).toEqual([
      '7007.0000',
      '0.1000',
      '0.1000',
      '0.4615',
    ]);
    // S3's volume ratio is not repaired: it keeps its stored 0.3 though today's method says 0.4615.
    expect(await snapshotValues(ids.s3)).toEqual([
      '24024.0000',
      '0.1000',
      '0.1000',
      '0.3000',
    ]);
    // The Sunday 04-12 rows stored the close of a junk bar Phase 2 deleted a
    // day earlier: ES and RTY both follow today's bars (no 1h or day change
    // exists that early in the session).
    expect(await snapshotValues(ids.s10)).toEqual([
      '6771.2500',
      null,
      null,
      '1.0000',
    ]);
    expect(await snapshotValues(ids.s11)).toEqual([
      '2001.7500',
      null,
      null,
      '1.0000',
    ]);
    // The right row, the stale rows (one with an affected price), the information row and the controls were not written.
    expect(await touches('futures_snapshots')).toEqual(
      [ids.s1, ids.s3, ids.s10, ids.s11].sort((a, b) => a - b),
    );
    expect(await snapshotValues(ids.s6)).toEqual([
      '7500.0000',
      '0.0000',
      '0.0000',
      '1.0000',
    ]);
    expect(await snapshotValues(ids.s4)).toEqual([
      '7000.0000',
      '0.0000',
      '0.0000',
      '1.0000',
    ]);
    expect(await snapshotValues(ids.info)).toEqual([
      '7001.0000',
      '0.1000',
      '0.1000',
      '0.4615',
    ]);

    // pre_market_data: only the high changes (the vwap already equals the recompute), every other key kept.
    expect(await premarketData(ids.p1)).toEqual({
      globexHigh: 7250,
      globexLow: 7100,
      globexClose: 7205,
      globexVwap: 7203.75,
      savedAt: '2026-05-13T13:30:30.000Z',
      autoFilled: true,
      extra: 7,
    });
    expect(await touches('market_snapshots')).toEqual([ids.p1]);
    const { rows } = await pg.query<{ spx: string; notes: string }>(
      `SELECT spx::text, notes FROM market_snapshots WHERE id = $1`,
      [ids.p1],
    );
    expect(rows[0]).toEqual({ spx: '5800.50', notes: 'keep' });
    // The hand-saved row on the same date, the row with no bars and the row
    // that differs with no repaired bar in its window are untouched.
    expect(JSON.stringify(await premarketData(ids.p1hand))).toBe(hand);
    expect(JSON.stringify(await premarketData(ids.p3))).toBe(untouchedP3);
    expect(JSON.stringify(await premarketData(ids.p4))).toBe(untouchedP4);

    // Fires: three change; the NULL stays NULL; the unrecomputable and right ones stay.
    expect(await fireValue(ids.f1)).toBe('0.5');
    expect(await fireValue(ids.f2)).toBe('0.25');
    expect(await fireValue(ids.f3)).toBe('0.75');
    expect(await fireValue(ids.f4)).toBeNull();
    expect(await fireValue(ids.f5)).toBe('0.4');
    expect(await fireValue(ids.f6)).toBe('0.5');
    expect(await touches('ws_gamma_setup_fires')).toEqual([
      ids.f1,
      ids.f2,
      ids.f3,
    ]);

    for (const store of ALL)
      expect(existsSync(markerPath(workDir, store))).toBe(true);
  });

  it('writes the backup, with every changed row in full and only the written values, before the first write', async () => {
    let seen: string[] = [];
    hooks.beforeWrite = () => {
      if (seen.length > 0) return;
      seen = backups();
      expect(seen).toHaveLength(1);
      const lines = readFileSync(join(workDir, seen[0]!), 'utf8')
        .split('\n')
        .filter(Boolean);
      expect(lines).toHaveLength(8); // 4 snapshots + 1 pre-market + 3 fires
    };
    expect(await run()).toBe(0);
    expect(seen).toHaveLength(1);

    const lines = readFileSync(join(workDir, seen[0]!), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(
        (l) =>
          JSON.parse(l) as {
            store: string;
            id: number;
            row: Record<string, unknown>;
            to: Record<string, unknown>;
          },
      );
    const s1 = lines.find((l) => l.store === 'snapshots' && l.id === ids.s1)!;
    expect(s1.row).toMatchObject({
      symbol: 'ES',
      price: 7067,
      change_1h_pct: 0.9,
      trade_date: '2026-04-14',
    });
    expect(s1.to).toEqual({
      price: 7007,
      change1hPct: 0.1,
      changeDayPct: 0.1,
      volumeRatio: 0.4615,
    });
    // S3: the recompute of the unaffected volume ratio is not in what is written.
    const s3 = lines.find((l) => l.store === 'snapshots' && l.id === ids.s3)!;
    expect(s3.to).toEqual({
      price: 24024,
      change1hPct: 0.1,
      changeDayPct: 0.1,
    });
    const p1 = lines.find((l) => l.store === 'premarket')!;
    expect(p1.row).toMatchObject({ id: ids.p1, spx: 5800.5, notes: 'keep' });
    expect((p1.row.pre_market_data as Record<string, unknown>).globexHigh).toBe(
      7300,
    );
    expect(
      lines
        .filter((l) => l.store === 'fires')
        .map((l) => l.row.es_basis_change_5m),
    ).toEqual([0.2, 0.9, 0.6]);
  });

  it('--stores limits what is written: --apply --stores fires writes the fires and no snapshot or pre-market row', async () => {
    expect(
      await run({
        stores: ['fires'],
        expectSnapshots: null,
        expectPremarket: null,
        expectFires: 3,
      }),
    ).toBe(0);
    expect(await fireValue(ids.f1)).toBe('0.5');
    expect(await touches('futures_snapshots')).toEqual([]);
    expect(await touches('market_snapshots')).toEqual([]);
    expect(existsSync(markerPath(workDir, 'fires'))).toBe(true);
    expect(existsSync(markerPath(workDir, 'snapshots'))).toBe(false);
    expect(existsSync(markerPath(workDir, 'premarket'))).toBe(false);
    // The report still shows every store's checks.
    expect(report()).toContain('futures_snapshots (ES, NQ, RTY, CL, GC, ZN)');
    expect(report()).toContain('Apply gate: every check passes.');
  });

  it('is idempotent: a second dry run plans no write, and a forced rerun writes nothing', async () => {
    expect(await run()).toBe(0);
    const after = await dump();
    const touched = (await pg.query(`SELECT count(*)::int AS n FROM touch_log`))
      .rows[0] as { n: number };

    expect(await dry()).toBe(0);
    expect(report()).toContain('rows in range: 8, rows to write: 0');
    expect(report()).toMatch(/rows in scope: 5, rows to change: 0/);
    expect(report()).toContain('rows in scope: 4, rows to write: 0');

    hooks.writes = 0;
    expect(
      await run({
        force: true,
        expectSnapshots: 0,
        expectPremarket: 0,
        expectFires: 0,
      }),
    ).toBe(0);
    expect(hooks.writes).toBe(0);
    expect(await dump()).toBe(after);
    expect(
      (await pg.query(`SELECT count(*)::int AS n FROM touch_log`)).rows[0],
    ).toEqual(touched);
  });

  it('skips a store that has a done marker, and says so when it still has changes', async () => {
    expect(await run()).toBe(0);
    await pg.query(
      `UPDATE ws_gamma_setup_fires SET es_basis_change_5m = 0.1 WHERE id = $1`,
      [ids.f3],
    );
    expect(
      await run({ expectSnapshots: 0, expectPremarket: 0, expectFires: 1 }),
    ).toBe(0);
    expect(loggedText()).toMatch(
      /fires is marked done but the fresh plan still changes 1 row\(s\)/,
    );
    expect(await fireValue(ids.f3)).toBe('0.1');
  });

  it('does not rewrite a row that already holds the value when it reaches the UPDATE', async () => {
    // The plan is read, then the database changes (another run, or a replayed
    // transaction): the guard must leave the now-equal rows alone.
    hooks.beforeWrite = async (texts) => {
      if (texts.some((t) => t.includes('UPDATE futures_snapshots'))) {
        await pg.query(
          `UPDATE futures_snapshots SET price = 7007, change_1h_pct = 0.1, change_day_pct = 0.1, volume_ratio = 0.4615 WHERE id = $1`,
          [ids.s1],
        );
        await pg.query(`DELETE FROM touch_log`);
      }
    };
    expect(await run()).toBe(0);
    expect(await touches('futures_snapshots')).toEqual(
      [ids.s3, ids.s10, ids.s11].sort((a, b) => a - b),
    );
  });

  it('never overwrites a row that became hand-saved after the plan was read', async () => {
    hooks.beforeWrite = async (texts) => {
      if (texts.some((t) => t.includes('UPDATE market_snapshots'))) {
        await pg.query(
          `UPDATE market_snapshots SET pre_market_data = pre_market_data - 'autoFilled' WHERE id = $1`,
          [ids.p1],
        );
      }
    };
    expect(await run()).toBe(1);
    expect(errored()).toMatch(
      /apply failed: premarket: verify failed for premarket/,
    );
    const pm = await premarketData(ids.p1);
    expect(pm.globexHigh).toBe(7300); // the guard skipped it
    expect(pm.autoFilled).toBeUndefined();
    // The earlier store is done and marked; the failed one and the next are not.
    expect(existsSync(markerPath(workDir, 'snapshots'))).toBe(true);
    expect(existsSync(markerPath(workDir, 'premarket'))).toBe(false);
    expect(existsSync(markerPath(workDir, 'fires'))).toBe(false);
    expect(await fireValue(ids.f1)).toBe('0.2');
  });

  it('never sets a NULL basis, and never sets a value onto a row that went NULL', async () => {
    expect(await fireValue(ids.f4)).toBeNull();
    hooks.beforeWrite = async (texts) => {
      if (texts.some((t) => t.includes('UPDATE ws_gamma_setup_fires'))) {
        await pg.query(
          `UPDATE ws_gamma_setup_fires SET es_basis_change_5m = NULL WHERE id = $1`,
          [ids.f3],
        );
      }
    };
    expect(await run()).toBe(1);
    expect(errored()).toMatch(/apply failed: fires: verify failed for fires/);
    expect(await fireValue(ids.f3)).toBeNull();
    expect(await fireValue(ids.f4)).toBeNull();
  });

  it('fails the store, unmarked, when a write is silently dropped', async () => {
    hooks.dropWrites = true;
    expect(await run()).toBe(1);
    expect(errored()).toMatch(
      /apply failed: snapshots: verify failed for snapshots: 4 of 4 row\(s\) differ/,
    );
    expect(existsSync(markerPath(workDir, 'snapshots'))).toBe(false);
  });

  it('exits non-zero with the store and reason when a write rejects', async () => {
    hooks.failWriteAt = { nth: 1, error: new Error('deadlock detected') };
    expect(await run()).toBe(1);
    expect(errored()).toMatch(/apply failed: snapshots: deadlock detected/);
    expect(existsSync(markerPath(workDir, 'snapshots'))).toBe(false);
    expect(await snapshotValues(ids.s1)).toEqual([
      '7067.0000',
      '0.9000',
      '1.0000',
      '0.3000',
    ]);
  });

  it('stops between stores, exit 2, when market hours begin', async () => {
    hooks.beforeWrite = () => {
      vi.setSystemTime(new Date('2026-11-09T16:00:00Z')); // Monday 11:00 ET
    };
    expect(await run()).toBe(2);
    expect(errored()).toMatch(
      /apply stopped before premarket: market hours began/,
    );
    expect(existsSync(markerPath(workDir, 'snapshots'))).toBe(true);
    expect(existsSync(markerPath(workDir, 'premarket'))).toBe(false);
  });
});
