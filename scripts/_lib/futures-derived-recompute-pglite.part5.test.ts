// @vitest-environment node

/**
 * REAL-SQL test for the Phase 4 recompute, part 5 of 6. The reads, the
 * shared recompute functions (computeSnapshot, computeEsBasisChange5m,
 * queryGlobex), the attribution against a Phase 2 backup and the guarded
 * UPDATEs run against pglite (Postgres in WASM), with futures_snapshots and
 * ws_gamma_setup_fires built from the real migrations (#45, #179).
 *
 * This part holds:
 * - --rewrite-stale-at-write, its direct tests
 * - --rewrite-stale-at-write, a step that dies after some batches committed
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

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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

import { markerPath } from './futures-derived-recompute.js';
import {
  createDatabase,
  closeDatabase,
  prepareTest,
  finishTest,
  bar,
  snapshotRow,
  run,
  dry,
  errored,
  report,
  backups,
  startedFile,
  loggedText,
  dump,
  snapshotValues,
  touches,
  frozenDay,
  at,
  seedStale,
  detector,
  staleRun,
  price,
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
  it('is off by default: a plain apply leaves the frozen rows, and the dry run lists them', async () => {
    const s = await seedStale();
    expect(await run({ expectSnapshots: 5 })).toBe(0);
    for (const id of [s.f1a, s.f1b, s.f1c, s.vr, s.post, s.thinPost]) {
      expect(await price(id)).toBe('7007.0000');
    }
    expect(existsSync(markerPath(workDir, 'stale'))).toBe(false);
  });

  it('reports, per root, the planned rows in the span and after it, the largest changes with the bar age, the frozen runs and the printed command', async () => {
    const s = await seedStale();
    const before = await dump();
    const detectorPath = detector();
    expect(await dry({ detectorDays: detectorPath })).toBe(0);
    expect(await dump()).toBe(before);
    const text = report();
    const head =
      'stale-at-write rows (opt-in --rewrite-stale-at-write; the stored price is the close of a bar older than 15 min at the row, the recompute is fresh, every differing field the normal step does not write)';
    expect(text).toContain(
      `${head}: 7 planned (6 in the span, 1 after it, up to 2026-10-01T00:00:00Z)`,
    );
    // The thin root: only the row after the span end is planned; the one in the span is left.
    expect(text).toContain(
      `${head}: 1 planned (0 in the span, 1 after it, up to 2026-10-01T00:00:00Z); 1 more before the span end are left (D1: this root's bars there are still month-mixed)`,
    );
    // Every root has the line.
    expect(text.match(/stale-at-write rows \(/g)).toHaveLength(6);
    // The rows touched reconcile: the VR row is in both steps, so it counts once in the distinct total.
    const touched = (
      /rows touched, ES: normal step only (\d+), stale step only (\d+), both (\d+), junk delete (\d+); distinct rows (\d+) \((\d+) \+ (\d+) \+ (\d+) - (\d+)\)/.exec(
        text,
      ) ?? []
    )
      .slice(1)
      .map(Number);
    const [
      normalOnly = -1,
      staleOnly = -1,
      both = -1,
      junkDel = -1,
      distinct = -1,
    ] = touched;
    // The base fixture has two ES rows priced from a deleted bar.
    expect([staleOnly, both, junkDel]).toEqual([6, 1, 2]);
    expect(distinct).toBe(normalOnly + staleOnly + both + junkDel);
    expect(touched.slice(5)).toEqual([normalOnly + both, 7, 2, 1]);
    expect(text).toContain('rows touched, all roots: normal step only');
    // F1c rewrites 7007 to 7012 (the 14:30 bar is 30 minutes older), all four fields.
    expect(text).toContain(
      `ES 2026-06-10T15:00:00.250Z id ${s.f1c}: price 7007 -> 7012 (5.00), the matched bar of 2026-06-10T14:30:00Z is 30 min older; writes price, change1hPct, changeDayPct, volumeRatio`,
    );
    // FX is frozen on the 14:42 bar, 24 minutes older.
    expect(text).toContain(
      `ES 2026-06-10T15:06:00.250Z id ${s.fx}: price 7010 -> 7012 (2.00), the matched bar of 2026-06-10T14:42:00Z is 24 min older`,
    );
    // The volume ratio of VR is the normal step's: the stale step lists the other three.
    expect(text).toContain(
      `ES 2026-05-20T14:50:00.250Z id ${s.vr}: price 7007 -> 7010 (3.00), the matched bar of 2026-05-20T14:30:00Z is 20 min older; writes price, change1hPct, changeDayPct\n`,
    );
    // The row after the span end is in the list too.
    expect(text).toContain(
      `ES 2026-06-22T14:50:00.250Z id ${s.post}: price 7007 -> 7010 (3.00)`,
    );
    // The thin root's line carries the bar used and its neighbours.
    expect(text).toContain(
      `RTY 2026-07-06T14:50:00.250Z id ${s.thinPost}: price 7007 -> 7010 (3.00), the matched bar of 2026-07-06T14:30:00Z is 20 min older; writes price, change1hPct, changeDayPct, volumeRatio; the bar used (2026-07-06T14:42:00Z) closed at 7010, the minutes before and after at none and none`,
    );
    // One run of three rows (F1a-c) with the range of its recompute; F1d is cut off from it by U2, and FX has another price.
    expect(text).toContain(
      'frozen runs (consecutive rows with the same stored price): 1 runs hold 3 of the 7 rows; the 1 longest:',
    );
    expect(text).toContain(
      '2026-06-10T14:50:00.250Z .. 2026-06-10T15:00:00.250Z, 3 rows, price 7007, recompute 7010 to 7012',
    );
    // The frozen-run clause adds nothing here: every stale row has a matching bar.
    expect(text).toContain(
      'the frozen-run clause (consecutive rows with one stored price spanning more than 15 min, a fresh recompute that differs) adds 0 of these rows, 0 of them in the 2026-09-04 to 09-28 outage',
    );
    // The thin root's contaminated day: its rows there are left, two of the three after-span stale rows.
    expect(text).toContain(
      'contaminated days (Phase 1 detector, 1 listed): 2 stale rows on 1 of them are left, 66.7% of the 3 after-span stale rows, OVER 10%: stop and report before committing: 2026-07-07 (2)',
    );
    // Information: a day with a single flagged bar is not left; its row stays planned.
    expect(text).toContain(
      'information, days with a flagged bar (2 listed; one flagged bar is the clean-day false-positive rate, so these are not left): 3 stale rows on 2 of them: 2026-07-06 (1), 2026-07-07 (2)',
    );
    // A thin root with nothing to leave out and nothing planned has a share of 0, not NaN.
    expect(text).toContain(
      'contaminated days (Phase 1 detector, 0 listed): 0 stale rows on 0 of them are left, 0.0% of the 0 after-span stale rows, within 10%',
    );
    // The printed command carries the file, after the counts it changes.
    expect(text).toContain(
      `--rewrite-stale-at-write --expect-stale-rewrites 8 --detector-days ${detectorPath}`,
    );
    // F2, SEP, U, U2, the RTY row in the span, the contaminated-day rows and the 10-01 row are not in the list.
    for (const id of [
      s.f2,
      s.sep,
      s.u,
      s.u2,
      s.rty,
      s.thinFlagged,
      s.thinFlagged2,
      s.oct1,
    ]) {
      expect(text).not.toContain(`id ${id}: price`);
    }
    // The drift safety net leaves out the rows in the plan and keeps the rows nothing will write.
    for (const id of [s.f1a, s.f1b, s.f1c, s.f1d, s.fx, s.vr, s.post]) {
      expect(text).not.toMatch(
        new RegExp(
          `id ${id}: stored [\\d.]+, recomputed [\\d.]+, difference [\\d.]+, recomputable`,
        ),
      );
    }
    expect(text).toContain(
      `id ${s.f2}: stored 7007, recomputed 7010, difference 3.00, recomputable, price not affected`,
    );
    expect(text).toContain(
      `id ${s.u}: stored 7123, recomputed 7007, difference 116.00, recomputable, price not affected`,
    );
    // A row the stale step leaves on a contaminated day stays on the safety-net list.
    expect(text).toContain(
      `id ${s.thinFlagged}: stored 7007, recomputed 7010, difference 3.00, recomputable, price not affected`,
    );
  });

  it("leaves a thin root's rows after the span end when no detector-days file is given, and says so", async () => {
    const s = await seedStale();
    expect(await dry()).toBe(0);
    const text = report();
    const head =
      'stale-at-write rows (opt-in --rewrite-stale-at-write; the stored price is the close of a bar older than 15 min at the row, the recompute is fresh, every differing field the normal step does not write)';
    expect(text).toContain(
      `${head}: 0 planned (0 in the span, 0 after it, up to 2026-10-01T00:00:00Z); 1 more before the span end are left (D1: this root's bars there are still month-mixed); 3 more after it are left (no --detector-days file: the source is unchecked)`,
    );
    expect(text).not.toContain('contaminated days (Phase 1 detector');
    const command = text
      .split('\n')
      .find((l) => l.includes('npx tsx scripts/recompute-futures-derived.ts'));
    expect(command).toBeDefined();
    expect(command).not.toContain('--detector-days');
    // ES is unaffected by the file: its rows after the span end stay planned.
    expect(text).toContain(`ES 2026-06-22T14:50:00.250Z id ${s.post}: price`);
    expect(text).not.toContain(
      `RTY 2026-07-06T14:50:00.250Z id ${s.thinPost}: price`,
    );
  });

  it('states a contaminated share of exactly 10% as within, and a listed day with no stale row as nothing left', async () => {
    // RTY on 07-06: 9 stale rows a minute apart; on 07-07 one more, on a contaminated day. 1 of 10 is 10%.
    await frozenDay('RTY', '2026-07-06', '2026-07-03');
    await frozenDay('RTY', '2026-07-07', '2026-07-06');
    for (let m = 48; m < 57; m += 1) {
      await at('RTY', '2026-07-06', `14:${m}:00.250`, 7007);
    }
    await at('RTY', '2026-07-07', '14:50:00.250', 7007);
    const on = (contaminated: string[]) =>
      detector({ RTY: { contaminated, flagged: contaminated } });
    expect(await dry({ detectorDays: on(['2026-07-07']) })).toBe(0);
    expect(report()).toContain(
      'contaminated days (Phase 1 detector, 1 listed): 1 stale rows on 1 of them are left, 10.0% of the 10 after-span stale rows, within 10%: 2026-07-07 (1)',
    );
    // A listed day that holds no stale row leaves nothing out.
    expect(await dry({ detectorDays: on(['2026-07-20']) })).toBe(0);
    expect(report()).toContain(
      'contaminated days (Phase 1 detector, 1 listed): 0 stale rows on 0 of them are left, 0.0% of the 10 after-span stale rows, within 10%',
    );
  });

  it('refuses a detector-days file that is missing or malformed, before the database is read', async () => {
    await seedStale();
    const before = await dump();
    expect(await dry({ detectorDays: join(dir, 'no-such-file.json') })).toBe(1);
    expect(errored()).toMatch(/ENOENT/);
    const bad = join(dir, 'bad.json');
    writeFileSync(
      bad,
      JSON.stringify({ RTY: { contaminated: [], flagged: [] } }),
    );
    expect(await dry({ detectorDays: bad })).toBe(1);
    expect(errored()).toMatch(
      /must list ZN as \{"contaminated": \[\.\.\.\], "flagged": \[\.\.\.\]\} of YYYY-MM-DD days/,
    );
    expect(hooks.calls).toEqual([]);
    expect(hooks.plainFetch).toEqual([]);
    expect(await dump()).toBe(before);
  });

  it('names every drifting row up to the list cap, not only the first 10', async () => {
    // Twelve ES rows with 12 different stored prices no bar has: no run, no matched
    // bar, nothing writes them. The times keep a bar under 15 minutes old at each row
    // (14:57 and 14:58 would be stale: the 14:58 bar closes at 14:59).
    await frozenDay('ES', '2026-06-18', '2026-06-17');
    const times = [
      ...[50, 51, 52, 53, 54, 55, 56].map((m) => `14:${m}:00.250`),
      ...[0, 1, 2, 3, 4].map((m) => `15:0${m}:00.250`),
    ];
    const rows: { id: number; stored: number }[] = [];
    for (const [k, time] of times.entries()) {
      rows.push({
        id: await at('ES', '2026-06-18', time, 7100 + k),
        stored: 7100 + k,
      });
    }
    expect(await dry({ detectorDays: detector() })).toBe(0);
    const text = report();
    for (const { id, stored } of rows) {
      expect(text).toContain(`id ${id}: stored ${stored}, recomputed `);
    }
    expect(text).toMatch(
      /the (\d+) largest price drifts on rows that can be recomputed \(price not affected, not written, not in the stale-at-write plan; (\d+) rows over 0\.15% of the price\):/,
    );
    const heading = /the (\d+) largest price drifts/.exec(text);
    expect(Number(heading?.[1])).toBeGreaterThanOrEqual(12);
  });

  it("refuses --apply when more than 10% of a thin root's after-span stale rows are on contaminated days", async () => {
    await seedStale();
    const before = await dump();
    // 07-07 is contaminated for RTY: 2 of its 3 after-span stale rows.
    expect(
      await staleRun({ detectorDays: detector(), expectStaleRewrites: 8 }),
    ).toBe(1);
    expect(errored()).toMatch(
      /RTY: 66\.7% of its after-span stale rows fall on contaminated days, over 10%: its source is not clean enough for --rewrite-stale-at-write/,
    );
    expect(hooks.writes).toBe(0);
    expect(backups()).toEqual([]);
    expect(await dump()).toBe(before);
  });

  it('reaches the last millisecond before 2026-10-01 and not the first after', async () => {
    await frozenDay('ES', '2026-09-30', '2026-09-29');
    // A bar under 15 minutes old at the edge row, so its recompute is fresh.
    await bar('ES', '2026-09-30T23:55:00Z', 7015, 100);
    const last = await snapshotRow(
      'ES',
      '2026-09-30T23:59:59.999Z',
      '2026-09-30',
      [7007, 0.1, 0.1, 0.4615],
    );
    const first = await snapshotRow(
      'ES',
      '2026-10-01T00:00:00.000Z',
      '2026-10-01',
      [7007, 0.1, 0.1, 0.4615],
    );
    const code = await staleRun({ expectSnapshots: 4, expectStaleRewrites: 1 });
    expect([code, errored()]).toEqual([0, '']);
    expect(await price(last)).toBe('7015.0000');
    expect(await price(first)).toBe('7007.0000');
  });

  it("leaves a thin root's stale row 10 days after the span end next to a price step at the span end, and rewrites one 21 days after", async () => {
    // A step at the span end, as CL had (71.87 to 80.15): 7000 before it, 7200 from the first bar after.
    await bar('RTY', '2026-06-15T14:10:00Z', 7000, 100);
    await bar('RTY', '2026-06-15T14:11:00Z', 7200, 100);
    await frozenDay('RTY', '2026-06-25', '2026-06-24');
    await frozenDay('RTY', '2026-07-06', '2026-07-03');
    const tenDays = await at('RTY', '2026-06-25', '14:50:00.250', 7007);
    const twentyOneDays = await at('RTY', '2026-07-06', '14:50:00.250', 7007);
    expect(await dry({ detectorDays: detector() })).toBe(0);
    const head =
      'stale-at-write rows (opt-in --rewrite-stale-at-write; the stored price is the close of a bar older than 15 min at the row, the recompute is fresh, every differing field the normal step does not write)';
    expect(report()).toContain(
      `${head}: 1 planned (0 in the span, 1 after it, up to 2026-10-01T00:00:00Z); 1 more inside the 20-day window after the span (thin root, inside the 20-day window after the span: their 1h change, day change and volume window read bars inside the span, D1) are left`,
    );
    const code = await staleRun({ expectSnapshots: 4, expectStaleRewrites: 1 });
    expect([code, errored()]).toEqual([0, '']);
    expect(await price(tenDays)).toBe('7007.0000');
    expect(await price(twentyOneDays)).toBe('7010.0000');
  });

  it('starts a thin root at the first millisecond of the 20 days after the span end', async () => {
    // 2026-07-05T14:11:00.000Z is the span end + 20 days: the row at that instant is
    // rewritten, the one a millisecond before it is not. Phase 5a has not applied
    // for RTY here: a month-mixed bar is left in the span, so ruling 9 holds.
    await bar('RTY', '2026-07-05T13:30:00Z', 7007, 100);
    await bar('RTY', '2026-07-05T14:00:00Z', 7005, 100);
    const before = await snapshotRow(
      'RTY',
      '2026-07-05T14:10:59.999Z',
      '2026-07-05',
      [7007, 0.1, 0.1, 0.4615],
    );
    const exact = await snapshotRow(
      'RTY',
      '2026-07-05T14:11:00.000Z',
      '2026-07-05',
      [7007, 0.1, 0.1, 0.4615],
    );
    const code = await staleRun({ expectSnapshots: 4, expectStaleRewrites: 1 });
    expect([code, errored()]).toEqual([0, '']);
    expect(await price(before)).toBe('7007.0000');
    expect(await price(exact)).toBe('7005.0000');
  });

  describe('a step that dies after some of its batches committed', () => {
    /** Four ES rows on 05-20, whose 20-day volume window holds the deleted bar: the snapshot step writes their volume ratio and the stale step the rest. */
    async function seedOverlap(): Promise<number[]> {
      await frozenDay('ES', '2026-05-20', '2026-05-19');
      const ids: number[] = [];
      for (const time of [
        '14:50:00.250',
        '14:55:00.250',
        '15:00:00.250',
        '15:05:00.250',
      ]) {
        ids.push(await at('ES', '2026-05-20', time, 7007));
      }
      return ids;
    }
    // Four plus the four rows of the base fixture are 8 snapshot rows; 4 stale rows.
    const overlapRun = () =>
      staleRun({ expectSnapshots: 8, expectStaleRewrites: 4 });

    /** The finished state: every planned field at its new value, and no row written twice by one step. */
    async function expectFinished(overlap: number[]): Promise<void> {
      const finalPrice = ['7010.0000', '7010.0000', '7012.0000', '7012.0000'];
      const finalDay = ['0.1429', '0.1429', '0.1714', '0.1714'];
      for (const [i, id] of overlap.entries()) {
        const [price, hour, day, ratio] = await snapshotValues(id);
        expect(price).toBe(finalPrice[i]);
        expect(hour).toBeNull();
        expect(day).toBe(finalDay[i]);
        // The snapshot step's field: not the 0.4615 the row was seeded with.
        expect(ratio).not.toBeNull();
        expect(ratio).not.toBe('0.4615');
      }
      // The overlap rows are written by two steps, every other row by one, and no step writes a row twice.
      const counts = new Map<number, number>();
      for (const id of await touches('futures_snapshots')) {
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
      expect(counts.size).toBe(8);
      for (const [id, n] of counts) {
        expect(n, `row ${id}`).toBe(overlap.includes(id) ? 2 : 1);
      }
      expect(existsSync(markerPath(workDir, 'snapshots'))).toBe(true);
      expect(existsSync(markerPath(workDir, 'stale'))).toBe(true);
      // One plan file, the first run's.
      expect(backups()).toHaveLength(1);
    }

    it('resumes the snapshots step after its first batches committed, and still writes the stale fields of the overlap rows', async () => {
      const overlap = await seedOverlap();
      hooks.writeChunk = 2;
      hooks.chunksPerTransaction = 1;
      // 8 rows take 4 transactions: two commit (4 rows), the third dies.
      hooks.failWriteAt = { nth: 3, error: new Error('deadlock detected') };
      expect(await overlapRun()).toBe(1);
      expect(errored()).toMatch(/apply failed: snapshots: deadlock detected/);
      expect(existsSync(startedFile('snapshots'))).toBe(true);
      expect(existsSync(markerPath(workDir, 'snapshots'))).toBe(false);
      expect(await touches('futures_snapshots')).toHaveLength(4);

      hooks.failWriteAt = null;
      hooks.writes = 0;
      vi.mocked(console.log).mockClear();
      vi.mocked(console.error).mockClear();
      expect(await overlapRun()).toBe(0);
      expect(errored()).toBe('');
      expect(loggedText()).toContain(
        'snapshots, stale left of snapshots, stale; no planning',
      );
      expect(loggedText()).not.toContain('rows in range');
      await expectFinished(overlap);
    });

    it('resumes the stale step after its first batch committed', async () => {
      const overlap = await seedOverlap();
      hooks.writeChunk = 2;
      hooks.chunksPerTransaction = 1;
      // 4 transactions for the snapshot step, then the stale step's first (2 rows) commits and its second dies.
      hooks.failWriteAt = { nth: 6, error: new Error('deadlock detected') };
      expect(await overlapRun()).toBe(1);
      expect(errored()).toMatch(/apply failed: stale: deadlock detected/);
      expect(existsSync(markerPath(workDir, 'snapshots'))).toBe(true);
      expect(existsSync(startedFile('stale'))).toBe(true);
      expect(existsSync(markerPath(workDir, 'stale'))).toBe(false);
      expect(await touches('futures_snapshots')).toHaveLength(10);

      hooks.failWriteAt = null;
      hooks.writes = 0;
      vi.mocked(console.log).mockClear();
      vi.mocked(console.error).mockClear();
      expect(await overlapRun()).toBe(0);
      expect(errored()).toBe('');
      expect(loggedText()).toContain(
        'stale left of snapshots, stale; no planning',
      );
      await expectFinished(overlap);
    });
  });

  it('writes what the normal step leaves: each field once, by one step, both recorded in the backup', async () => {
    const s = await seedStale();
    let backedUp: string[] = [];
    hooks.beforeWrite = () => {
      if (backedUp.length === 0) backedUp = backups();
    };
    expect(await staleRun()).toBe(0);
    // Each frozen row now says what the table's latest closed bar says.
    expect(await price(s.f1a)).toBe('7010.0000');
    expect(await price(s.f1b)).toBe('7010.0000');
    expect(await price(s.f1c)).toBe('7012.0000');
    expect(await price(s.fx)).toBe('7012.0000');
    expect(await price(s.f1d)).toBe('7012.0000');
    // F1a's hour-ago bar is 19 minutes before 13:50: no 1h change now; the day change is from the 13:30 bar.
    const [, c1, cd, vr] = await snapshotValues(s.f1a);
    expect(c1).toBeNull();
    expect(cd).toBe('0.1429');
    expect(vr).not.toBe('0.4615');
    // VR: the normal step wrote its volume ratio, the stale step its price, 1h and day.
    const [vp, vc1, vcd, vvr] = await snapshotValues(s.vr);
    expect(vp).toBe('7010.0000');
    expect(vc1).toBeNull();
    expect(vcd).toBe('0.1429');
    expect(vvr).not.toBe('0.4615');
    // After the span end: the ES row and the thin root's row are rewritten.
    expect(await price(s.post)).toBe('7010.0000');
    expect(await price(s.thinPost)).toBe('7010.0000');
    // The two rows on 06-23 have a flagged bar there, not a contaminated day: rewritten too.
    expect(await price(s.thinFlagged)).toBe('7010.0000');
    expect(await price(s.thinFlagged2)).toBe('7010.0000');
    // Left: exactly 15 minutes old, no matching bar, a thin root in the span, the freshness gate's day.
    for (const id of [s.f2, s.rty, s.oct1]) {
      expect(await price(id)).toBe('7007.0000');
    }
    for (const id of [s.u, s.u2]) {
      expect(await price(id)).toBe('7123.0000');
    }
    // One backup file, written before the first write: 5 normal lines and 10 stale lines.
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
            step?: string;
            to: Record<string, unknown> | null;
          },
      );
    // Every line says which step wrote it.
    expect(lines.map((l) => l.step).sort()).toEqual([
      ...Array<string>(5).fill('snapshots'),
      ...Array<string>(10).fill('stale'),
    ]);
    expect(lines).toHaveLength(15);
    const ofVr = lines.filter((l) => l.id === s.vr);
    expect(ofVr).toHaveLength(2);
    const normal = ofVr.find((l) => l.step === 'snapshots')!;
    const stale = ofVr.find((l) => l.step === 'stale')!;
    expect(Object.keys(normal.to ?? {})).toEqual(['volumeRatio']);
    expect(Object.keys(stale.to ?? {}).sort()).toEqual(
      ['change1hPct', 'changeDayPct', 'price'].sort(),
    );
    const f1c = lines.find((l) => l.id === s.f1c)!;
    expect(f1c.step).toBe('stale');
    expect(Object.keys(f1c.to ?? {}).sort()).toEqual(
      ['change1hPct', 'changeDayPct', 'price', 'volumeRatio'].sort(),
    );
    expect(existsSync(markerPath(workDir, 'stale'))).toBe(true);
    expect(existsSync(markerPath(workDir, 'snapshots'))).toBe(true);
  });

  it('refuses the flag without --expect-stale-rewrites, and a count that is not the fresh plan, before any write', async () => {
    await seedStale();
    const before = await dump();
    expect(await staleRun({ expectStaleRewrites: null })).toBe(1);
    expect(errored()).toMatch(
      /--rewrite-stale-at-write needs --expect-stale-rewrites S: the count of the dry run you approved/,
    );
    expect(await staleRun({ expectStaleRewrites: 7 })).toBe(1);
    expect(errored()).toMatch(
      /the fresh plan rewrites 10 stale-at-write rows, --expect-stale-rewrites 7 was given/,
    );
    expect(hooks.writes).toBe(0);
    expect(backups()).toEqual([]);
    expect(await dump()).toBe(before);
    expect(existsSync(markerPath(workDir, 'stale'))).toBe(false);
  });

  it('fails the step, unmarked, when the write rejects: the rows stay and the backup is on disk', async () => {
    const s = await seedStale();
    // The snapshots update is the first write, the stale rewrite the second.
    hooks.failWriteAt = { nth: 2, error: new Error('deadlock detected') };
    expect(await staleRun()).toBe(1);
    expect(errored()).toMatch(/apply failed: stale: deadlock detected/);
    expect(existsSync(markerPath(workDir, 'stale'))).toBe(false);
    expect(existsSync(markerPath(workDir, 'snapshots'))).toBe(true);
    for (const id of [s.f1a, s.f1b, s.f1c, s.f1d, s.post, s.thinPost]) {
      expect(await price(id)).toBe('7007.0000');
    }
    expect(backups()).toHaveLength(1);
  });

  it('is done once: the marker skips it, and the fresh plan then lists no row', async () => {
    await seedStale();
    expect(await staleRun()).toBe(0);
    vi.mocked(console.log).mockClear();
    expect(await staleRun({ expectSnapshots: 0, expectStaleRewrites: 0 })).toBe(
      0,
    );
    const logged = vi
      .mocked(console.log)
      .mock.calls.map((c) => String(c[0]))
      .join('\n');
    expect(logged).toContain(
      'the stale-at-write rewrite is marked done and has nothing left to rewrite',
    );
    expect(backups()).toHaveLength(1);
  });
});
