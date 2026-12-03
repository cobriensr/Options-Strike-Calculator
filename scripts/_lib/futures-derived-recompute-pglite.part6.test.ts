// @vitest-environment node

/**
 * REAL-SQL test for the Phase 4 recompute, part 6 of 6. The reads, the
 * shared recompute functions (computeSnapshot, computeEsBasisChange5m,
 * queryGlobex), the attribution against a Phase 2 backup and the guarded
 * UPDATEs run against pglite (Postgres in WASM), with futures_snapshots and
 * ws_gamma_setup_fires built from the real migrations (#45, #179).
 *
 * This part holds:
 * - --rewrite-stale-at-write, after a partial apply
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

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  run,
  errored,
  backups,
  pointerFile,
  readPointer,
  writePointer,
  planFile,
  startedFile,
  resealPlan,
  loggedText,
  dump,
  snapshotValues,
  seedStale,
  staleRun,
  price,
  pg,
  dir,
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

describe('--rewrite-stale-at-write on real SQL (pglite)', () => {
  describe('after a partial apply', () => {
    /** The snapshots step commits, then the stale step's write rejects. */
    async function failAtTheStaleStep() {
      const s = await seedStale();
      hooks.failWriteAt = { nth: 2, error: new Error('deadlock detected') };
      expect(await staleRun()).toBe(1);
      expect(errored()).toMatch(/apply failed: stale: deadlock detected/);
      expect(existsSync(markerPath(workDir, 'snapshots'))).toBe(true);
      expect(existsSync(markerPath(workDir, 'stale'))).toBe(false);
      expect(existsSync(join(workDir, 'plan.json'))).toBe(true);
      // The next run is a fresh process: no failure armed, nothing counted.
      hooks.failWriteAt = null;
      hooks.writes = 0;
      vi.mocked(console.log).mockClear();
      vi.mocked(console.error).mockClear();
      return s;
    }

    it('finishes the stale writes from the saved plan, without planning and without writing anything twice', async () => {
      const s = await failAtTheStaleStep();
      const files = backups();
      expect(files).toHaveLength(1);
      // The snapshot step wrote VR's volume ratio; the stale step wrote nothing yet.
      const vrAfterFirst = await snapshotValues(s.vr);
      expect(vrAfterFirst[0]).toBe('7007.0000');
      expect(await price(s.f1c)).toBe('7007.0000');
      // A step that failed part way has some rows at the new value already: the resume takes them.
      await pg.query(
        `UPDATE futures_snapshots SET price = 7012 WHERE id = $1`,
        [s.f1c],
      );

      expect(await staleRun()).toBe(0);
      expect(errored()).toBe('');
      const logged = vi
        .mocked(console.log)
        .mock.calls.map((c) => String(c[0]))
        .join('\n');
      expect(logged).toContain(
        `Resuming from ${files[0]}: stale left of snapshots, stale; no planning`,
      );
      expect(logged).not.toContain('rows in range');
      // One write transaction: the stale step. The snapshot step and the backup are not repeated.
      expect(hooks.writes).toBe(1);
      expect(backups()).toEqual(files);
      expect(existsSync(markerPath(workDir, 'stale'))).toBe(true);
      // The stale fields are written, and the snapshot step's field is as it was.
      expect(await price(s.f1c)).toBe('7012.0000');
      expect(await price(s.vr)).toBe('7010.0000');
      const vrNow = await snapshotValues(s.vr);
      expect(vrNow[3]).toBe(vrAfterFirst[3]);
    });

    it('refuses to finish when a planned row holds neither its old value nor its new one, and writes nothing', async () => {
      const s = await failAtTheStaleStep();
      await pg.query(
        `UPDATE futures_snapshots SET price = 1234 WHERE id = $1`,
        [s.f1c],
      );
      const before = await dump();
      expect(await staleRun()).toBe(1);
      expect(errored()).toMatch(
        /apply failed: stale: 1 of 10 row\(s\) hold neither the planned old value nor the new one, so stale is not written: id \d+: price holds 1234, planned 7007 to 7012/,
      );
      expect(hooks.writes).toBe(0);
      expect(await dump()).toBe(before);
      expect(existsSync(markerPath(workDir, 'stale'))).toBe(false);
    });

    it('refuses to finish when a planned row is gone', async () => {
      const s = await failAtTheStaleStep();
      await pg.query(`DELETE FROM futures_snapshots WHERE id = $1`, [s.f1b]);
      expect(await staleRun()).toBe(1);
      expect(errored()).toMatch(
        /apply failed: stale: 1 of 10 row\(s\) hold neither the planned old value nor the new one, so stale is not written: id \d+: row is gone/,
      );
      expect(hooks.writes).toBe(0);
    });

    it('refuses a plan file or a pointer it cannot read, before writing anything', async () => {
      await failAtTheStaleStep();
      const refuses = async (pattern: RegExp): Promise<void> => {
        vi.mocked(console.error).mockClear();
        expect(await staleRun()).toBe(1);
        expect(errored()).toMatch(pattern);
      };
      resealPlan('not json\n');
      await refuses(/backup-.*\.jsonl line 1 is not JSON/);
      resealPlan(`${JSON.stringify({ step: 'bogus', id: 1, row: {} })}\n`);
      await refuses(/backup-.*\.jsonl line 1 is not a plan line/);
      resealPlan(
        `${JSON.stringify({ step: 'stale', id: 1, row: {}, symbol: 'ES', fields: ['bogus'], to: {} })}\n`,
      );
      await refuses(/line 1 names a field that is not a snapshot field/);
      resealPlan(
        `${JSON.stringify({ step: 'stale', id: 1, row: {}, to: {} })}\n`,
      );
      await refuses(/line 1 has no symbol or fields/);
      writeFileSync(pointerFile(), 'nope');
      await refuses(/plan\.json is not a plan pointer/);
      expect(hooks.writes).toBe(0);
    });

    it('refuses a plan file cut at a line boundary, before writing anything', async () => {
      await failAtTheStaleStep();
      const lines = readFileSync(planFile(), 'utf8')
        .split('\n')
        .filter(Boolean);
      writeFileSync(planFile(), `${lines.slice(0, -2).join('\n')}\n`);
      expect(await staleRun()).toBe(1);
      expect(errored()).toMatch(
        /backup-.*\.jsonl has 13 lines, plan\.json recorded 15/,
      );
      expect(hooks.writes).toBe(0);
      expect(existsSync(markerPath(workDir, 'stale'))).toBe(false);
    });

    it('refuses a plan file with one value edited, on its sha256', async () => {
      await failAtTheStaleStep();
      const text = readFileSync(planFile(), 'utf8');
      const edited = text.replace('"price":7012', '"price":7013');
      expect(edited).not.toBe(text);
      writeFileSync(planFile(), edited);
      expect(await staleRun()).toBe(1);
      expect(errored()).toMatch(
        /backup-.*\.jsonl has sha256 [0-9a-f]{64}, plan\.json recorded [0-9a-f]{64}/,
      );
      expect(hooks.writes).toBe(0);
    });

    it('refuses a plan.json whose expect differs from the rows its steps hold', async () => {
      await failAtTheStaleStep();
      const pointer = readPointer();
      pointer.expect.stale = 11;
      writePointer(pointer);
      // The command is the one the pointer now says; the rows are 10.
      expect(await staleRun({ expectStaleRewrites: 11 })).toBe(1);
      expect(errored()).toMatch(
        /step stale: plan\.json recorded 10 rows, its expect says 11/,
      );
      // And rows that differ from what the plan file holds.
      pointer.expect.stale = 10;
      pointer.rows.stale = 12;
      writePointer(pointer);
      vi.mocked(console.error).mockClear();
      expect(await staleRun()).toBe(1);
      expect(errored()).toMatch(
        /step stale: the plan file has 10 rows, plan\.json recorded 12/,
      );
      expect(hooks.writes).toBe(0);
    });

    it('names a plan file that is gone, and a pointer key that is missing or wrong', async () => {
      await failAtTheStaleStep();
      const pointer = readPointer();
      const file = planFile();
      const text = readFileSync(file, 'utf8');
      rmSync(file);
      expect(await staleRun()).toBe(1);
      expect(errored()).toMatch(
        /the plan file backup-.*\.jsonl that .*plan\.json names is missing from .*, though a step is started or applied \(snapshots, stale\)/,
      );
      writeFileSync(file, text);
      for (const [mutate, pattern] of [
        [(p: Record<string, unknown>) => delete p.expect, /it has no "expect"/],
        [
          (p: Record<string, unknown>) => delete p.command,
          /it has no "command"/,
        ],
        [(p: Record<string, unknown>) => delete p.sha256, /it has no "sha256"/],
        [
          (p: Record<string, unknown>) => (p.steps = ['bogus']),
          /"bogus" is not a step/,
        ],
        [
          (p: Record<string, unknown>) => (p.rows = {}),
          /it has no "rows" for "snapshots"/,
        ],
      ] as const) {
        const broken = { ...pointer } as unknown as Record<string, unknown>;
        mutate(broken);
        writePointer(broken);
        vi.mocked(console.error).mockClear();
        expect(await staleRun()).toBe(1);
        expect(errored()).toMatch(pattern);
      }
      expect(hooks.writes).toBe(0);
    });

    it('refuses to finish with another --stores, --backup, --detector-days or --work-dir than the plan was made with', async () => {
      await failAtTheStaleStep();
      const before = await dump();
      const refuses = async (
        over: Partial<RecomputeOptions>,
        pattern: RegExp,
      ): Promise<void> => {
        vi.mocked(console.error).mockClear();
        expect(await staleRun(over)).toBe(1);
        expect(errored()).toMatch(/Refusing to resume\. Nothing was written\./);
        expect(errored()).toMatch(pattern);
        expect(errored()).toMatch(
          /use --force to plan again, or remove plan\.json/,
        );
      };
      await refuses(
        { stores: ['snapshots', 'premarket'], expectPremarket: 1 },
        /--stores snapshots premarket was given, the saved plan was made with --stores snapshots\n/,
      );
      await refuses(
        { backup: join(dir, 'other-backup.jsonl') },
        /--backup .*other-backup\.jsonl was given, the saved plan was made with --backup .*phase2-backup\.jsonl/,
      );
      const other = join(dir, 'other-detector.json');
      writeFileSync(
        other,
        JSON.stringify({
          RTY: { contaminated: [], flagged: [] },
          CL: { contaminated: [], flagged: [] },
          GC: { contaminated: [], flagged: [] },
          ZN: { contaminated: [], flagged: [] },
        }),
      );
      await refuses(
        { detectorDays: other },
        /--detector-days .*other-detector\.json was given, the saved plan was made with --detector-days .*detector_days\.json/,
      );
      const pointer = readPointer();
      pointer.command.workDir = join(dir, 'elsewhere');
      writePointer(pointer);
      await refuses(
        {},
        /--work-dir .*work was given, the saved plan was made in .*elsewhere/,
      );
      expect(hooks.writes).toBe(0);
      expect(await dump()).toBe(before);
    });

    it('resumes a first step whose first write was rejected: it had started', async () => {
      await seedStale();
      hooks.failWriteAt = { nth: 1, error: new Error('deadlock detected') };
      expect(await staleRun()).toBe(1);
      expect(existsSync(startedFile('snapshots'))).toBe(true);
      expect(existsSync(markerPath(workDir, 'snapshots'))).toBe(false);
      hooks.failWriteAt = null;
      vi.mocked(console.log).mockClear();
      vi.mocked(console.error).mockClear();
      expect(await staleRun()).toBe(0);
      expect(loggedText()).toContain('Resuming from');
      expect(loggedText()).not.toContain('rows in range');
      expect(existsSync(markerPath(workDir, 'snapshots'))).toBe(true);
      expect(existsSync(markerPath(workDir, 'stale'))).toBe(true);
    });

    it('plans again when no step had started: the process died between the plan and its first step', async () => {
      await seedStale();
      hooks.failWriteAt = { nth: 1, error: new Error('deadlock detected') };
      expect(await staleRun()).toBe(1);
      // No step marker of any kind.
      rmSync(startedFile('snapshots'));
      expect(existsSync(join(workDir, 'plan.json'))).toBe(true);
      hooks.failWriteAt = null;
      vi.mocked(console.log).mockClear();
      vi.mocked(console.error).mockClear();
      expect(await staleRun()).toBe(0);
      expect(loggedText()).toContain('rows in range');
      expect(loggedText()).not.toContain('Resuming');
      expect(existsSync(markerPath(workDir, 'stale'))).toBe(true);
    });

    it('writes the stale fields of a row whose snapshot fields an earlier run left marked done', async () => {
      const s = await seedStale();
      expect(await run({ expectSnapshots: 5 })).toBe(0);
      // The volume ratio goes back to its old value: the fresh plan still has the snapshot step's change.
      await pg.query(
        `UPDATE futures_snapshots SET volume_ratio = 0.4615 WHERE id = $1`,
        [s.vr],
      );
      vi.mocked(console.log).mockClear();
      vi.mocked(console.error).mockClear();
      const code = await staleRun({ expectSnapshots: 1 });
      expect([code, errored()]).toEqual([0, '']);
      const logged = vi
        .mocked(console.log)
        .mock.calls.map((c) => String(c[0]))
        .join('\n');
      expect(logged).toContain(
        'WARNING: snapshots is marked done but the fresh plan still changes 1 row(s)',
      );
      expect(await price(s.vr)).toBe('7010.0000');
      expect((await snapshotValues(s.vr))[3]).toBe('0.4615');
    });

    it('refuses to finish with a command that is not the one the plan was made for', async () => {
      await failAtTheStaleStep();
      const before = await dump();
      expect(await staleRun({ expectStaleRewrites: 9 })).toBe(1);
      expect(errored()).toMatch(
        /Refusing to resume\. Nothing was written\.\n {2}--expect-stale-rewrites 9 was given, the saved plan has 10/,
      );
      vi.mocked(console.error).mockClear();
      expect(await staleRun({ expectSnapshots: 6 })).toBe(1);
      expect(errored()).toMatch(
        /--expect-snapshots 6 was given, the saved plan has 5/,
      );
      vi.mocked(console.error).mockClear();
      expect(
        await staleRun({
          rewriteStaleAtWrite: false,
          expectStaleRewrites: null,
        }),
      ).toBe(1);
      expect(errored()).toMatch(
        /the saved plan has a stale rewrite, --rewrite-stale-at-write was not given/,
      );
      expect(hooks.writes).toBe(0);
      expect(await dump()).toBe(before);
    });
  });
});
