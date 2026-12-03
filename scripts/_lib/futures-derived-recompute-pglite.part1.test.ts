// @vitest-environment node

/**
 * REAL-SQL test for the Phase 4 recompute, part 1 of 6. The reads, the
 * shared recompute functions (computeSnapshot, computeEsBasisChange5m,
 * queryGlobex), the attribution against a Phase 2 backup and the guarded
 * UPDATEs run against pglite (Postgres in WASM), with futures_snapshots and
 * ws_gamma_setup_fires built from the real migrations (#45, #179).
 *
 * This part holds:
 * - the dry run
 * - the pre-market recompute is the cron's own method
 * - the snapshot recompute is the cron's own method in daylight time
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

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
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

import { mockRequest, mockResponse } from '../../api/__tests__/helpers';
import premarketCron from '../../api/cron/auto-prefill-premarket.js';
import snapshotCron from '../../api/cron/fetch-futures-snapshot.js';
import { computeSnapshot } from '../../api/_lib/futures-derive.js';
import { getETDateStr } from '../../src/utils/timezone.js';
import {
  compareSnapshot,
  markerPath,
  readOnlyFetch,
} from './futures-derived-recompute.js';
import {
  createDatabase,
  closeDatabase,
  prepareTest,
  finishTest,
  bar,
  leaveThinBarsInSpan,
  snapshotDay,
  snapshotRow,
  backupLine,
  BACKUP,
  ids,
  CONTROL_LABEL,
  run,
  dry,
  errored,
  report,
  backups,
  dump,
  snapshotValues,
  touches,
  staleRowsNotJunk,
  pg,
  workDir,
  backupPath,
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

// ── Dry run ─────────────────────────────────────────────────────────────────

describe('dry run on real SQL (pglite)', () => {
  it('reports each store and writes nothing', async () => {
    const before = await dump();
    expect(await dry()).toBe(0);

    expect(await dump()).toBe(before);
    expect(hooks.writes).toBe(0);
    expect(hooks.calls.every((c) => c.readOnly)).toBe(true);
    // Every query of the planning went through the read-only fetch, and it is
    // taken off again when the run ends.
    expect(hooks.calls.every((c) => c.fetchFn === readOnlyFetch)).toBe(true);
    expect(hooks.plainFetch.length).toBeGreaterThan(0);
    expect(hooks.plainFetch.every((f) => f === readOnlyFetch)).toBe(true);
    expect(neonConfig.fetchFunction).toBeUndefined();
    expect(await touches('futures_snapshots')).toEqual([]);
    expect(backups()).toEqual([]);
    expect(existsSync(markerPath(workDir, 'fires'))).toBe(false);

    const text = report();
    // Session proof: both paths read-only, and the backup that drives the attribution.
    expect(text).toContain('read-only transaction: on');
    expect(text).toContain('plain query during planning: on');
    expect(text).toContain('bar backup');
    expect(text).toContain(
      '7 rows (4 updated, 3 deleted; deleted by root: ES 2, NQ 0, ZN 0, RTY 1, CL 0, GC 0)',
    );
    // Snapshots: ES has 6 rows in range, NQ 1 (S3) and RTY 1; four are written.
    expect(text).toContain('rows in range: 8, rows to write: 4');
    expect(text).toContain(
      'ES: rows in range 6, rows to write 2 (price=2 change1hPct=2 changeDayPct=1 volumeRatio=2)',
    );
    expect(text).toContain(
      'NQ: rows in range 1, rows to write 1 (price=1 change1hPct=1 changeDayPct=1 volumeRatio=0)',
    );
    // RTY: Phase 2 only deleted its Saturday junk bars, and one priced the Sunday row.
    expect(text).toContain(
      'RTY: rows in range 1, rows to write 1 (price=1 change1hPct=1 changeDayPct=0 volumeRatio=1)',
    );
    // The value rule finds the two Sunday rows that the ruling 1 rule cannot
    // (the junk bar is older than today's latest closed bar).
    expect(
      text.match(
        /newly affected by the value rule \(the stored input found by value, a bar Phase 2 deleted or changed\): 1 rows \(price=1 change1hPct=1 changeDayPct=1 volumeRatio=0\), matched bars deleted 1, close-changed 0/g,
      ),
    ).toHaveLength(2);
    expect(text).toMatch(
      /ES 2026-04-12T22:30:02\.641Z id \d+: stored price matches the deleted bar of 2026-04-11T19:52:00Z \(close 8283\.5 before Phase 2, gone now\), 1598 min older; newly affected: price, change1hPct, changeDayPct/,
    );
    // Each Sunday row matched a bar 27 hours older: over the 15-minute gate and over 60 minutes.
    expect(
      text.match(
        /matched bars older than the 15-minute gate: deleted 1, close-changed 0; older than 60 min: deleted 1, close-changed 0/g,
      ),
    ).toHaveLength(2);
    // The largest written price difference is the ES Sunday row.
    expect(text).toMatch(
      /ES 2026-04-12T22:30:02\.641Z id \d+ price\/1h\/day\/vr 8283\.5\/0\/null\/null -> 6771\.25\/null\/null\/1 \[writes price, change1hPct, volumeRatio\]/,
    );
    // The largest price differences that are not written, with the flag over 0.15%.
    // The two ES rows priced from a deleted bar are in the junk plan (the opt-in
    // delete removes them), so they are not "not written": one row is left.
    expect(text).toContain(
      'the 1 largest price differences not written, after every planned step with the opt-in steps on',
    );
    expect(text).toMatch(
      /ES 2026-06-24T14:31:30\.250Z id \d+: stored 7000, recomputed 7490, difference 490\.00, left alone, stale \(nothing affected\), against the latest closed bar \[over 0\.15% of the price\]/,
    );
    expect(text).not.toMatch(
      /ES 2026-05-14T14:31:30\.250Z id \d+: stored 7500, recomputed 7290/,
    );
    expect(text).toContain('unmatched (no pre-repair bar matched');
    // The NQ volume ratio is stored 0.3, today's method says 0.4615, and no
    // repaired bar feeds it: information, not written.
    expect(text).toMatch(
      /unaffected fields where today's method differs[^\n]*: price=0 change1hPct=0 changeDayPct=0 volumeRatio=1/,
    );
    // S6 and S9 are stale with an affected price (a deleted bar) and are in the junk
    // plan, which the opt-in delete removes: they are not "left alone". S4 is stale
    // with nothing affected, and is.
    expect(text).toContain(
      'left alone, stale or missing recompute (the rows in the junk plan are not counted here): 0 with an affected field, 1 with none',
    );
    expect(text).not.toMatch(
      /id \d+ price\/1h\/day\/vr 7500\/0\/0\/1 -> stale[^\n]*\[affected: /,
    );
    // The method control: every clean-era row, 216 per symbol over 3 days.
    expect(text).toContain(
      'rows from 2026-11-02T00:00:00Z: 216 of 216 match over 3 days',
    );
    expect(text).toContain(`${CONTROL_LABEL}: 1296 of 1296 (100.0%)`);
    expect(text).toContain('matched/rows by month: 2026-11 1296/1296');
    // The largest written price diff is the NQ row: 24100 -> 24024.
    expect(text).toMatch(
      /NQ 2026-04-14T14:31:30\.250Z id \d+ price\/1h\/day\/vr 24100\/0.9\/1\/0.3 -> 24024\/0.1\/0.1\/0.4615 \[writes price, change1hPct, changeDayPct\]/,
    );
    // Information window: every row before the control start, one class each.
    expect(text).toContain(
      'information, ES, rows 2026-10-02T00:00:00Z to 2026-11-02T00:00:00Z (every row, not gated): 4 rows, 0 match, 4 do not',
    );
    expect(text).toContain(
      'mismatches by class: september-window 1, late-bar 1, unexplained 2',
    );
    // The 10-20 row stores the close of the 14:27 bar; the latest closed bar is 14:30.
    expect(text).toContain(
      'late-bar age, minutes older than the latest closed bar: min 3, median 3, p90 3, max 3 (1:0 2:0 3:1 4:0',
    );
    expect(text).toContain(
      'by day, matched/rows (september-window/late-bar/unexplained): 10-06 0/1 (1/0/0), 10-20 0/1 (0/1/0), 10-21 0/1 (0/0/1), 10-22 0/1 (0/0/1)',
    );
    expect(text).toContain(
      'unexplained rows whose stored price equals the latest closed bar and also an older bar (late-bar only under a looser rule): 1',
    );
    expect(text).toContain('UNEXPLAINED rows, first 2 of 2');
    // The one price miss that is not a late bar is named, with every field.
    expect(text).toContain(
      'price misses that are not late bars: 1 (first 1, every field, * where it differs)',
    );
    expect(text).toMatch(
      /ES 2026-10-22T14:31:30\.250Z id \d+: price 7099 -> 7007 \*, change1hPct 0\.1 -> 0\.1, changeDayPct 0\.1 -> 0\.1, volumeRatio 0\.4615 -> [\d.]+/,
    );
    // The volume-ratio writes: ES one (0.3 -> 0.4615), NQ none.
    expect(text).toContain(
      'volume-ratio writes: 2; |relative change| median 53.83%, p90 53.83%, max 53.83%; under 1%: 0; from or to null: 1',
    );
    expect(text).toContain('volume-ratio writes: 1; from or to null: 1');
    expect(text).toContain('volume-ratio writes: 0; from or to null: 0');
    // S6 and S9, the stale rows with an affected field, are in the junk plan: not in this breakdown.
    expect(text).not.toContain('the 2 with an affected field (kept as stored)');
    expect(text).toContain(
      'the 0 with an affected field (kept as stored): stale 0, missing 0;',
    );
    expect(text).toMatch(
      /ES 2026-10-21T14:31:30\.250Z id \d+: price 7007 -> 7007, change1hPct 0\.1 -> 0\.1, changeDayPct 0\.1 -> 0\.1, volumeRatio 0\.1111 -> 0\.\d+ \*/,
    );
    expect(text).toContain(
      'information, NQ, rows 2026-10-02T00:00:00Z to 2026-11-02T00:00:00Z (every row, not gated): 0 rows, 0 match, 0 do not',
    );
    // Pre-market: 4 auto-filled rows in scope, 1 written, 1 equal, 1 not affected, 1 with no bars.
    expect(text).toContain(
      'rows in scope: 4, rows to write: 1, equal to the recompute: 1',
    );
    expect(text).toContain(
      'differ from the recompute with no repaired bar in the window (not written): 1',
    );
    expect(text).toContain('2026-05-27');
    expect(text).toContain(
      `2026-05-13 id ${ids.p1} (8:30 AM CT) 7300/7100/7205/7203.75 -> 7250/7100/7205/7203.75 [pre-repair bars reproduce the stored values]`,
    );
    expect(text).toContain('2026-05-15 id');
    expect(text).toContain('no overnight bars');
    // The subset check over the two rows outside the span.
    expect(text).toContain('subset check holds for: 2 of 2 (100.0%)');
    expect(text).toContain('exact four-key match (information): 1 of 2');
    // Fires: 5 with a value in scope (F4 is NULL), 3 change, 2 gate flips.
    expect(text).toMatch(/rows in scope: 5, rows to change: 3/);
    expect(text).toContain(': 2 (1 pcs_monday)');
    expect(text).toContain(
      `fire ${ids.f1} 2026-06-01T15:00:00Z pcs_monday 0.2 -> 0.5: blocked -> passes`,
    );
    expect(text).toContain(
      `fire ${ids.f2} 2026-06-02T15:00:00Z e1_long_call 0.9 -> 0.25: passed -> blocked`,
    );
    expect(text).toContain('Apply gate: every check passes.');
  });

  it('runs only the stores it was given, and needs no backup for fires alone', async () => {
    expect(await dry({ stores: ['fires'], backup: null })).toBe(0);
    const text = report();
    expect(text).toContain('ws_gamma_setup_fires.es_basis_change_5m');
    expect(text).not.toContain('futures_snapshots (ES, NQ)');
    expect(text).not.toContain('market_snapshots.pre_market_data');
    expect(text).not.toContain('bar backup');
    // The command names only the planned store, and offers no junk delete (it needs snapshots).
    expect(text).toContain(
      `--apply --work-dir ${workDir} --stores fires --expect-fires 3`,
    );
    expect(text).not.toContain('--delete-junk-stale');
  });

  it('reports the stale rows priced from a deleted junk bar, and the command that would delete them', async () => {
    // A bar on 05-15 gives that day's stale row a different latest closed bar
    // (7300, 200 away) from the 05-14 row's (the 05:00 bar, 7290, 210 away).
    await bar('ES', '2026-05-15T20:00:00Z', 7300, 10);
    // Stale rows with a repaired bar behind them that are not priced from a deleted one.
    const { real, changed, hourOnly } = await staleRowsNotJunk();
    const before = await dump();
    expect(await dry()).toBe(0);
    expect(await dump()).toBe(before);
    const lines = report().split('\n');
    const at = lines.findIndex((l) =>
      l.includes('stale rows priced from a deleted junk bar'),
    );
    // The heading and the indented lines under it, up to the next section.
    const under: string[] = [];
    for (const l of lines.slice(at + 1)) {
      if (!l.startsWith('    ')) break;
      under.push(l);
    }
    const block = under.join('\n');
    expect(lines[at]).toBe(
      '  stale rows priced from a deleted junk bar (not recomputable; --delete-junk-stale deletes them, off by default): 2',
    );
    expect(block).toContain(
      "ES: 2, first 2026-05-14T14:31:30.250Z, last 2026-05-15T21:31:30.250Z; |stored - the latest closed bar's close| min 200.00, median 210.00, max 210.00",
    );
    expect(block).toContain(
      `ES 2026-05-14T14:31:30.250Z id ${ids.s6}: stored price 7500, the deleted bar of 2026-05-14T14:30:00Z closed at 7500; the latest closed bar then closed at 7290`,
    );
    expect(block).toContain(
      `ES 2026-05-15T21:31:30.250Z id ${ids.s9}: stored price 7500, the deleted bar of 2026-05-14T14:30:00Z closed at 7500; the latest closed bar then closed at 7300`,
    );
    // Not the stale row priced from a real bar, the stale row nothing matches, or the fresh Sunday rows.
    for (const id of [real, changed, hourOnly, ids.s4, ids.s10, ids.s11]) {
      expect(block).not.toContain(`id ${id}:`);
    }
    // One command, the delete's count next to the three totals.
    const text = report();
    const apply = `npx tsx scripts/recompute-futures-derived.ts --apply --work-dir ${workDir} --backup ${backupPath} --expect-snapshots 4 --expect-premarket 1 --expect-fires 3`;
    expect(text).toContain(
      `each total is the count above):\n  ${apply} --delete-junk-stale --expect-junk-deletes 2\n`,
    );
    expect(text).not.toContain('without it');
  });

  it("lists every match to a bar whose close Phase 2 changed, with the bar's age and a mark over 60 minutes", async () => {
    // The 14:30 bar of 04-14 closed at 7067 before Phase 2 and 7007 now. A newer,
    // unrepaired bar exists, so only the value rule finds it. The rows are 17, 60,
    // 61 and 91 minutes after it.
    await bar('ES', '2026-04-14T14:45:00Z', 7010, 10);
    const at = async (ts: string) =>
      snapshotRow('ES', ts, '2026-04-14', [7067, 0, 0, 1]);
    const near = await at('2026-04-14T14:46:30.250Z');
    const edge = await at('2026-04-14T15:30:00.000Z');
    const over = await at('2026-04-14T15:31:00.000Z');
    const far = await at('2026-04-14T16:00:30.250Z');
    expect(await dry()).toBe(0);
    const text = report();
    expect(text).toContain(
      "all 4 matches to a bar whose close Phase 2 changed (the matched bar's age; over 60 min is marked a probable coincidence, 2 of them):",
    );
    // Four close-changed matches, all over the 15-minute gate, two over 60 minutes;
    // the Sunday deleted-bar match is counted beside them.
    expect(text).toContain(
      'matched bars older than the 15-minute gate: deleted 1, close-changed 4; older than 60 min: deleted 1, close-changed 2',
    );
    const matched = (id: number, ts: string, age: string) =>
      `ES ${ts} id ${id}: stored price 7067 matches the close-changed bar of 2026-04-14T14:30:00Z (close 7067 before Phase 2, 7007 now), ${age}`;
    expect(text).toContain(
      `${matched(near, '2026-04-14T14:46:30.250Z', '17 min older')}\n`,
    );
    expect(text).toContain(
      `${matched(edge, '2026-04-14T15:30:00Z', '60 min older')}\n`,
    );
    expect(text).toContain(
      `${matched(over, '2026-04-14T15:31:00Z', '61 min older, probable coincidence')}\n`,
    );
    expect(text).toContain(
      matched(
        far,
        '2026-04-14T16:00:30.250Z',
        '91 min older, probable coincidence',
      ),
    );
  });

  it('counts the rows whose stored price matches no pre-repair bar and differs from the recompute by over 0.15%, and writes nothing for them', async () => {
    // The latest closed bar of the 14:3x rows gives 7007. 7100 is no bar's close and
    // 1.3% off: listed. 6990 is a real bar's close (the prior-day bar), 0.24% off: a
    // value match, so not listed. 7005 is no bar's close but 0.03% off: under the
    // mark. 7099 on 04-14 is no bar's close and 1.3% off, but its latest closed bar
    // was repaired, so the price is written, not left alone.
    const id = await snapshotRow(
      'ES',
      '2026-05-12T14:32:00.250Z',
      '2026-05-12',
      [7100, 0.1, 0.1, 0.4615],
    );
    const real = await snapshotRow(
      'ES',
      '2026-05-12T14:33:00.250Z',
      '2026-05-12',
      [6990, 0.1, 0.1, 0.4615],
    );
    const small = await snapshotRow(
      'ES',
      '2026-05-12T14:34:00.250Z',
      '2026-05-12',
      [7005, 0.1, 0.1, 0.4615],
    );
    const written = await snapshotRow(
      'ES',
      '2026-04-14T14:31:50.250Z',
      '2026-04-14',
      [7099, 0.1, 0.1, 0.4615],
    );
    const before = await dump();
    expect(await dry()).toBe(0);
    expect(await dump()).toBe(before);
    const text = report();
    expect(text).toContain(
      'stored price matches no pre-repair bar and differs from the recompute by over 0.15% (not written, after every planned step with the opt-in steps on; the open D1 question): 1 rows',
    );
    expect(text).toContain(
      `ES 2026-05-12T14:32:00.250Z id ${id}: stored 7100, recomputed 7007, difference 93.00`,
    );
    // Neither the other three rows nor any other root is in it.
    const lines = text.split('\n');
    const at = lines.findIndex((l) =>
      l.includes('the open D1 question): 1 rows'),
    );
    const block: string[] = [];
    for (const l of lines.slice(at + 1)) {
      if (!l.startsWith('      ')) break;
      block.push(l);
    }
    for (const other of [real, small, written]) {
      expect(block.join('\n')).not.toContain(`id ${other}:`);
    }
    expect(text).toContain('the open D1 question): 0 rows');
    // The drift list: the recomputable rows whose price nothing will write, the
    // largest first; 7100 is over 0.15%, 7005 is not. 6990 is a real bar's close
    // 23 hours older, so the stale-at-write plan takes it and it leaves this list.
    expect(text).toContain(
      'the 2 largest price drifts on rows that can be recomputed (price not affected, not written, not in the stale-at-write plan; 1 rows over 0.15% of the price):',
    );
    expect(text).toContain(
      `id ${real}: price 6990 -> 7007 (17.00), the matched bar of 2026-05-11T15:00:00Z is 1413 min older`,
    );
    expect(text).toContain(
      `ES 2026-05-12T14:32:00.250Z id ${id}: stored 7100, recomputed 7007, difference 93.00, recomputable, price not affected [over 0.15% of the price]`,
    );
    expect(text).toContain(
      `ES 2026-05-12T14:34:00.250Z id ${small}: stored 7005, recomputed 7007, difference 2.00, recomputable, price not affected\n`,
    );
    expect(text).toContain(
      'the 0 largest price drifts on rows that can be recomputed',
    );
    // The 04-14 row is written (three ES rows now), the others are not.
    expect(text).toContain('ES: rows in range 10, rows to write 3 (');
  });

  it('attributes a row with no value match to the merge state of a repaired bar, leaves a row that matches an unrepaired bar, and writes every bar to merge-state.txt', async () => {
    // A bar Phase 2 changed at 14:25, five minutes before the latest closed bar
    // (14:30): it was 7000..7120 before (a merged range) and 7005 now.
    await snapshotDay('ES', '2026-05-19', '2026-05-18', 7000, 7007);
    await bar('ES', '2026-05-19T14:25:00Z', 7005, 10);
    writeFileSync(
      backupPath,
      `${BACKUP}\n${backupLine('update', 'ES', '2026-05-19T14:25:00Z', {
        close: 7050,
        high: 7120,
        low: 7000,
        volume: 10,
      })}\n`,
    );
    // A: stored 7100 is inside the merged range and no bar's close, 1.3% off.
    const a = await snapshotRow(
      'ES',
      '2026-05-19T14:32:00.250Z',
      '2026-05-19',
      [7100, 0.1, 0.1, 0.4615],
    );
    // B: the same test, only 0.01% off, and no bar's close either.
    const b = await snapshotRow(
      'ES',
      '2026-05-19T14:33:00.250Z',
      '2026-05-19',
      [7008, 0.1, 0.1, 0.4615],
    );
    // D: inside the merged range too, but 7007 is the latest bar's close, a bar
    // Phase 2 did not change: it matches by value, so the range test does not apply.
    const d = await snapshotRow(
      'ES',
      '2026-05-19T14:34:00.250Z',
      '2026-05-19',
      [7007, 0.5, 0.1, 0.4615],
    );
    // C: read the repaired bar itself, so its price is attributed by the close rule already.
    await snapshotRow(
      'ES',
      '2026-05-19T14:26:30.250Z',
      '2026-05-19',
      [7060, 0.1, 0.1, 0.4615],
    );
    expect(await dry()).toBe(0);
    const text = report();
    // A and B are added (price, 1h and day) and both are written because of it.
    expect(text).toContain(
      'the merge-state rule (a row with no value match whose stored price lies in the pre-repair [low, high] of a bar Phase 2 changed within 14 min of the latest closed bar, and not in its current range): 2 rows added (price=2 change1hPct=2 changeDayPct=2 volumeRatio=0), 2 of them in the write set because of it',
    );
    expect(text).toContain(
      `ES 2026-05-19T14:32:00.250Z id ${a}: stored 7100, recomputed 7007, merge-state (newest bar 2026-05-19T14:25:00Z)`,
    );
    expect(text).toContain(
      `ES 2026-05-19T14:33:00.250Z id ${b}: stored 7008, recomputed 7007, merge-state (newest bar 2026-05-19T14:25:00Z)`,
    );
    // D and the fixture's S1 match a bar by value: not attributed by the rule.
    expect(text).toContain(
      'rows that meet the same test but match an unrepaired bar by value (not attributed by the rule; they stay as stored): 2 (price already attributed by another rule 1; not attributed 1, of which a recompute that differs in price 0)',
    );
    expect(text).toContain('every bar of the added rows: merge-state.txt');
    // NQ was repaired too (S3), so it has the rule; the roots Phase 2 only deleted bars of do not.
    expect(text.match(/the merge-state rule \(/g)).toHaveLength(2);
    expect(text).toContain('0 rows added');
    // No ES row is left in the unmatched-large list: A and B are written.
    expect(text.match(/the open D1 question\): 0 rows/g)).toHaveLength(6);

    const detail = readFileSync(join(workDir, 'merge-state.txt'), 'utf8');
    expect(detail).toContain(
      `ES 2026-05-19T14:32:00.250Z id ${a}: stored 7100, recomputed 7007: merge-state (newest bar 2026-05-19T14:25:00Z)\n  L 2026-05-19T14:30:00Z: O/H/L/C before not in the backup, now 7007/7007/7007/7007, Phase 2 did not update it\n  L-5 min 2026-05-19T14:25:00Z: O/H/L/C before 7050/7120/7000/7050, now 7005/7005/7005/7005, Phase 2 changed it\n`,
    );

    // The apply writes A and B and leaves D alone.
    const rows = Number(
      /^ {2}rows in range: \d+, rows to write: (\d+)$/m.exec(text)?.[1],
    );
    const dryReport = readFileSync(join(workDir, 'report.txt'));
    expect(await run({ expectSnapshots: rows })).toBe(0);
    // It leaves the dry run's report.txt and merge-state.txt alone and writes its
    // own merge-state copy beside its report copy, from the same plan.
    expect(readFileSync(join(workDir, 'report.txt'))).toEqual(dryReport);
    expect(readFileSync(join(workDir, 'merge-state.txt'), 'utf8')).toBe(detail);
    const files = readdirSync(workDir);
    const copy = files.find((f) => /^apply-.*-merge-state\.txt$/.test(f));
    expect(copy).toBeDefined();
    expect(readFileSync(join(workDir, copy ?? ''), 'utf8')).toBe(detail);
    expect((await snapshotValues(a))[0]).toBe('7007.0000');
    expect((await snapshotValues(b))[0]).toBe('7007.0000');
    // D keeps its price, 1h and day change (its volume ratio is rewritten: the
    // fixture's deleted 05-14 bar is in its 20-day window).
    expect((await snapshotValues(d)).slice(0, 3)).toEqual([
      '7007.0000',
      '0.5000',
      '0.1000',
    ]);
  });

  it("reports an exact root's control miss, classified, and exits 0", async () => {
    await pg.query(
      `UPDATE futures_snapshots SET price = price + 1 WHERE id = (SELECT max(id) FROM futures_snapshots WHERE symbol = 'ES')`,
    );
    expect(await dry()).toBe(0);
    const text = report();
    expect(text).toContain(`${CONTROL_LABEL}: 1295 of 1296 (99.9%)`);
    expect(text).toContain('mismatch price: 1');
    // The miss is classified like the information window: no older bar closed at
    // the stored price, so it is unexplained.
    expect(text).toContain(
      'control misses, ES, rows from 2026-11-02T00:00:00Z (the control must be 100%): 216 rows, 215 match, 1 do not',
    );
    expect(text).toContain(
      'mismatches by class: september-window 0, late-bar 0, unexplained 1',
    );
    expect(text).toContain('APPLY WOULD REFUSE');
  });

  describe('the method control of a thin root', () => {
    const AT = '2026-11-03T15:31:21.500Z';
    const THIN_LINE = (counts: string, rows = 216) =>
      `GC thin-root control (a miss passes when a late bar explains it): ${rows} rows, ${counts}`;

    /** Sets columns of one root's 11-03 15:31:21.5Z control row. */
    const setRow = (symbol: string, set: string) =>
      pg.query(
        `UPDATE futures_snapshots SET ${set} WHERE symbol = $1 AND ts = $2`,
        [symbol, AT],
      );
    /** The close of the bar at `ts`; the latest closed bar of the row is the one of 15:30. */
    const closeAt = async (symbol: string, ts: string): Promise<string> =>
      (
        await pg.query<{ c: string }>(
          `SELECT close::text AS c FROM futures_bars WHERE symbol = $1 AND ts = $2`,
          [symbol, ts],
        )
      ).rows[0]!.c;

    it("passes a miss explained by a late bar: the stored price is an older bar's close", async () => {
      await setRow(
        'GC',
        `price = ${await closeAt('GC', '2026-11-03T15:25:00Z')}`,
      );
      expect(await dry()).toBe(0);
      const text = report();
      expect(text).toContain(`${CONTROL_LABEL}: 1296 of 1296 (100.0%)`);
      expect(text).toContain(
        THIN_LINE('215 exact, late-bar 1, late-volume 0, other 0'),
      );
      expect(text).toContain(
        'late-bar age, minutes older than the latest closed bar: min 5, median 5, p90 5, max 5',
      );
      expect(text).toContain('Apply gate: every check passes.');
    });

    it('passes a miss explained by a late volume: price, 1h and day match and the stored ratio is below', async () => {
      await setRow('GC', 'volume_ratio = volume_ratio - 0.01');
      expect(await dry()).toBe(0);
      const text = report();
      expect(text).toContain(
        THIN_LINE('215 exact, late-bar 0, late-volume 1, other 0'),
      );
      expect(text).toContain('Apply gate: every check passes.');
    });

    it('passes a stored volume ratio one unit above the recomputed one: a prior-day fill lowers the ratio', async () => {
      await setRow('GC', 'volume_ratio = volume_ratio + 0.0001');
      expect(await dry()).toBe(0);
      const text = report();
      expect(text).toContain(
        THIN_LINE('215 exact, late-bar 0, late-volume 1, other 0'),
      );
      expect(text).toContain('Apply gate: every check passes.');
    });

    it('refuses a stored volume ratio more than one unit above the recomputed one', async () => {
      await setRow('GC', 'volume_ratio = volume_ratio + 0.01');
      expect(await dry()).toBe(0);
      const text = report();
      expect(text).toContain(
        THIN_LINE('215 exact, late-bar 0, late-volume 0, other 1'),
      );
      expect(text).toContain('OTHER rows, first 1 of 1');
      expect(text).toMatch(
        /GC 2026-11-03T15:31:21\.500Z id \d+: price [\d.]+ -> [\d.]+, change1hPct [-\d.]+ -> [-\d.]+, changeDayPct [-\d.]+ -> [-\d.]+, volumeRatio [\d.]+ -> [\d.]+ \*/,
      );
      expect(text).toContain(
        `APPLY WOULD REFUSE:\n  snapshots: ${CONTROL_LABEL} 1295 of 1296 (99.9%), not 100%`,
      );
    });

    it('refuses a 1h miss on a row whose price matches', async () => {
      await setRow('GC', 'change_1h_pct = change_1h_pct + 0.5');
      expect(await dry()).toBe(0);
      expect(report()).toContain(
        THIN_LINE('215 exact, late-bar 0, late-volume 0, other 1'),
      );
      expect(report()).toContain('APPLY WOULD REFUSE');
    });

    it('refuses a price miss that no older bar explains', async () => {
      await setRow('GC', 'price = price + 1');
      expect(await dry()).toBe(0);
      expect(report()).toContain(
        THIN_LINE('215 exact, late-bar 0, late-volume 0, other 1'),
      );
      expect(report()).toContain('APPLY WOULD REFUSE');
    });

    it('refuses a price that is the close of a bar more than 14 minutes older than the latest closed one', async () => {
      // The bar of 15:15 is 15 minutes older than the latest closed bar (15:30).
      await setRow(
        'GC',
        `price = ${await closeAt('GC', '2026-11-03T15:15:00Z')}`,
      );
      expect(await dry()).toBe(0);
      expect(report()).toContain(
        THIN_LINE('215 exact, late-bar 0, late-volume 0, other 1'),
      );
    });

    it('refuses a thin root row that cannot be recomputed: stale, no bar within 15 minutes', async () => {
      // After the last bar of the day (21:30Z) the latest closed bar is hours old.
      await snapshotRow(
        'GC',
        '2026-11-03T23:50:00.500Z',
        '2026-11-03',
        [3000, 0, 0, 1],
      );
      expect(await dry()).toBe(0);
      const text = report();
      expect(text).toContain(`${CONTROL_LABEL}: 1296 of 1297`);
      expect(text).toContain(
        THIN_LINE('216 exact, late-bar 0, late-volume 0, other 1', 217),
      );
      expect(text).toMatch(
        /GC 2026-11-03T23:50:00\.500Z id \d+ price\/1h\/day\/vr 3000\/0\/0\/1 -> stale/,
      );
      expect(text).toContain('APPLY WOULD REFUSE');
    });

    it('still needs an exact match from ES and NQ: the late volume a thin root may have fails there', async () => {
      await setRow('ES', 'volume_ratio = volume_ratio - 0.01');
      expect(await dry()).toBe(0);
      const text = report();
      expect(text).toContain(`${CONTROL_LABEL}: 1295 of 1296 (99.9%)`);
      expect(text).not.toContain('ES thin-root control');
      expect(text).toContain('APPLY WOULD REFUSE');
    });

    it("refuses --apply on a thin root's unexplained miss, before any write", async () => {
      await setRow('GC', 'volume_ratio = volume_ratio + 0.01');
      const before = await dump();
      expect(await run()).toBe(1);
      expect(errored()).toMatch(
        /snapshots: control set matches \(a thin root: or is explained by a late bar\) 1295 of 1296/,
      );
      expect(hooks.writes).toBe(0);
      expect(await dump()).toBe(before);
    });

    it("lets --apply go on when a thin root's misses are all explained", async () => {
      await setRow('GC', 'volume_ratio = volume_ratio - 0.01');
      expect(await run()).toBe(0);
      expect(hooks.writes).toBeGreaterThan(0);
    });
  });

  it('refuses to plan on a session that could write, naming both answers', async () => {
    hooks.plainReadOnly = false;
    expect(await dry()).toBe(1);
    expect(errored()).toMatch(/the planning session is not read-only/);
    expect(errored()).toContain('plain query during planning: off');
    expect(hooks.calls.filter((c) => !c.readOnly)).toEqual([]);
  });

  it('exits non-zero with the reason when a read rejects', async () => {
    hooks.failRead = new Error('relation "futures_snapshots" does not exist');
    expect(await dry()).toBe(1);
    expect(errored()).toMatch(/relation "futures_snapshots" does not exist/);
    expect(neonConfig.fetchFunction).toBeUndefined();
  });
});

// ── Method identity with the cron ───────────────────────────────────────────

describe("the pre-market recompute is the cron's own method", () => {
  it('reads the same four Globex values the cron handler stores from the same bars', async () => {
    // A fresh trade date in the span: bars for its overnight window (the cash
    // open is 13:30Z in May) and no market_snapshots row but the cron's own.
    await pg.query('TRUNCATE market_snapshots RESTART IDENTITY');
    await bar('ES', '2026-05-27T23:00:00Z', 7500.25, 120, [7512.5, 7490.75]);
    await bar('ES', '2026-05-28T02:00:00Z', 7505.5, 333, [7511, 7501.25]);
    await bar('ES', '2026-05-28T12:59:00Z', 7498.75, 77, [7506, 7497.5]);
    hooks.cronToday = '2026-05-28';
    hooks.plainReadOnly = false; // the cron writes through plain queries
    vi.mocked(console.log).mockClear();
    const res = mockResponse();
    await premarketCron(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );
    hooks.plainReadOnly = true;
    expect(res._json).toMatchObject({ status: 'success', stored: true });

    const { rows } = await pg.query<{ pm: Record<string, number> }>(
      `SELECT pre_market_data AS pm FROM market_snapshots WHERE date = '2026-05-28'`,
    );
    const stored = rows[0]!.pm;
    expect(stored.globexHigh).toBe(7512.5);
    expect(stored.globexLow).toBe(7490.75);
    expect(stored.globexClose).toBe(7498.75);

    // The tool's recompute finds nothing to say about that row: the same four
    // numbers, to the double (the vwap is a long decimal), whether or not a
    // repaired bar is in its window.
    writeFileSync(
      backupPath,
      `${backupLine('update', 'ES', '2026-05-28T02:00:00Z', { close: 7505.5, volume: 1, high: 7511, low: 7501.25 })}\n`,
    );
    expect(await dry({ stores: ['premarket'] })).toBe(0);
    const text = report();
    expect(text).toContain(
      'rows in scope: 1, rows to write: 0, equal to the recompute: 1',
    );
    expect(text).toContain(
      'differ from the recompute with no repaired bar in the window (not written): 0',
    );
  });
});

// ── Method identity with the snapshot cron, in daylight time ────────────────

describe("the snapshot recompute is the cron's own method in daylight time", () => {
  interface Day {
    /** Wall-clock instant the cron runs at (CDT; the cash open is 13:30Z). */
    at: string;
    /** ES bars [ts, close, volume]; NQ gets the same minutes 17000 higher. */
    bars: [string, number, number][];
    /** The latest closed bar and one volume-touched bar, as Phase 2 would have changed them. */
    changedClose: string;
    changedVolume: string;
    /** What the cron must have stored for ES: price / 1h / day / volume ratio. */
    es: [string, string | null, string | null, string | null];
  }

  /** Runs fetch-futures-snapshot at `at`: the fake clock is the cron's `now`. */
  async function runSnapshotCron(at: string) {
    vi.setSystemTime(new Date(at));
    hooks.plainReadOnly = false; // the cron writes through plain queries
    const res = mockResponse();
    try {
      await snapshotCron(
        mockRequest({
          method: 'GET',
          headers: { authorization: 'Bearer test-secret' },
        }),
        res,
      );
    } finally {
      hooks.plainReadOnly = true;
    }
    return res;
  }

  async function seed(day: Day): Promise<void> {
    // Only the cron's rows may be in range, so the report speaks of them alone.
    await pg.query(`DELETE FROM futures_snapshots WHERE ts < '2026-07-05'`);
    // ... and only this day's bars in the 20-day average.
    await pg.query(`DELETE FROM futures_bars WHERE ts < '2026-07-05'`);
    await leaveThinBarsInSpan(); // the deleted bars were the thin roots' too
    for (const [ts, close, volume] of day.bars) {
      await bar('ES', ts, close, volume);
      await bar('NQ', ts, close + 17_000, volume);
    }
    const lines = ['ES', 'NQ'].flatMap((symbol) => [
      backupLine('update', symbol, day.changedClose, { close: 1 }),
      backupLine('update', symbol, day.changedVolume, { close: 1, volume: 1 }),
    ]);
    writeFileSync(backupPath, `${lines.join('\n')}\n`);
  }

  async function storedAt(at: string, symbol: string) {
    const { rows } = await pg.query<Record<string, string | null>>(
      `SELECT id, price::text, change_1h_pct::text AS c1,
              change_day_pct::text AS cd, volume_ratio::text AS vr
         FROM futures_snapshots WHERE symbol = $1 AND ts = $2`,
      [symbol, at],
    );
    return rows[0]!;
  }

  /** The tool's method-control comparison for one stored row: exact on all four fields? */
  async function controlComparison(at: string, symbol: 'ES' | 'NQ') {
    const row = await storedAt(at, symbol);
    const num = (x: string | null | undefined) =>
      x == null ? null : Number(x);
    return compareSnapshot(
      {
        price: Number(row.price),
        change1hPct: num(row.c1),
        changeDayPct: num(row.cd),
        volumeRatio: num(row.vr),
      },
      await computeSnapshot(symbol, getETDateStr(new Date(at)), new Date(at)),
    );
  }

  const days: [string, Day][] = [
    [
      'mid-session on a CDT weekday (Wednesday 2026-05-20, 11:00 ET)',
      {
        at: '2026-05-20T16:00:21.300Z',
        bars: [
          ['2026-05-19T15:00:00Z', 6990, 1000],
          ['2026-05-20T13:30:00Z', 7000, 100],
          ['2026-05-20T15:00:00Z', 7010, 100],
          ['2026-05-20T15:59:00Z', 7030, 100],
        ],
        changedClose: '2026-05-20T15:59:00Z',
        changedVolume: '2026-05-20T15:00:00Z',
        // (7030-7010)/7010, (7030-7000)/7000, 300 / avg(1000, 300)
        es: ['7030.0000', '0.2853', '0.4286', '0.4615'],
      },
    ],
    [
      'the first hour after the day open (Thursday 2026-05-21, 09:41 ET)',
      {
        at: '2026-05-21T13:41:21.300Z',
        bars: [
          ['2026-05-20T15:00:00Z', 6990, 1000],
          ['2026-05-21T12:40:00Z', 6998, 50],
          ['2026-05-21T13:30:00Z', 7000, 100],
          ['2026-05-21T13:40:00Z', 7004, 100],
        ],
        changedClose: '2026-05-21T13:40:00Z',
        changedVolume: '2026-05-21T12:40:00Z',
        // (7004-6998)/6998, (7004-7000)/7000, 200 / avg(1000, 250)
        es: ['7004.0000', '0.0857', '0.0571', '0.3200'],
      },
    ],
    [
      'the first hour after the 17:00 CT day open (Wednesday 2026-05-20, 22:30Z, CDT)',
      {
        at: '2026-05-20T22:30:21.300Z',
        bars: [
          ['2026-05-19T15:00:00Z', 6990, 1000],
          ['2026-05-20T13:30:00Z', 7000, 100],
          ['2026-05-20T20:59:00Z', 7040, 100], // the last bar before the 16:00 CT break
          ['2026-05-20T22:00:00Z', 7050, 100], // the reopen
          ['2026-05-20T22:20:00Z', 7055, 100],
        ],
        changedClose: '2026-05-20T22:20:00Z',
        changedVolume: '2026-05-20T20:59:00Z',
        // The hour-ago bar (20:59) is 31 minutes before 21:30: no 1h change.
        // (7055-7000)/7000, 400 / avg(1000, 400)
        es: ['7055.0000', null, '0.7857', '0.5714'],
      },
    ],
  ];

  it.each(days)(
    'gives the cron and the tool the same stored values: %s',
    async (_name, day) => {
      await seed(day);
      const res = await runSnapshotCron(day.at);
      expect(res._json).toMatchObject({ stored: 2 });
      const es = await storedAt(day.at, 'ES');
      expect([es.price, es.c1, es.cd, es.vr]).toEqual(day.es);

      // The tool's method-control comparison counts both written rows as exact
      // matches on all four fields.
      vi.setSystemTime(new Date('2026-11-08T12:00:00Z'));
      expect(await controlComparison(day.at, 'ES')).toEqual({ kind: 'same' });
      expect(await controlComparison(day.at, 'NQ')).toEqual({ kind: 'same' });

      // Every field of both rows is repair-affected here, so any difference
      // between the cron's values and the tool's recompute would be written.
      vi.setSystemTime(new Date('2026-11-08T12:00:00Z'));
      expect(await dry({ stores: ['snapshots'] })).toBe(0);
      expect(report()).toContain(
        'ES: rows in range 1, rows to write 0 (price=0 change1hPct=0 changeDayPct=0 volumeRatio=0)',
      );
      expect(report()).toContain(
        'NQ: rows in range 1, rows to write 0 (price=0 change1hPct=0 changeDayPct=0 volumeRatio=0)',
      );
    },
  );

  it('would see a difference: a stored price one point off is written', async () => {
    const [, day] = days[0]!;
    await seed(day);
    await runSnapshotCron(day.at);
    await pg.query(
      `UPDATE futures_snapshots SET price = price + 1 WHERE symbol = 'ES' AND ts = $1`,
      [day.at],
    );
    vi.setSystemTime(new Date('2026-11-08T12:00:00Z'));
    expect(await dry({ stores: ['snapshots'] })).toBe(0);
    expect(report()).toContain(
      'ES: rows in range 1, rows to write 1 (price=1 change1hPct=0 changeDayPct=0 volumeRatio=0)',
    );
  });
});
