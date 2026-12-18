// @vitest-environment node

/**
 * The thin CLI, scripts/repair-fire-etf-diffs.ts: it runs `main()` on import, so
 * each case sets argv, imports it fresh and waits for the exit code it sets on
 * `process.exitCode`. The CLI never calls `process.exit`, so stdout is flushed
 * before the process ends, which a pipe on Windows needs. The module boundaries
 * are mocked with `vi.mock` (dotenv, the env-file lookup, the three runs and the
 * DB client the library imports), so no env file is read and no database is
 * reached. The real `parseArgs`, the reports and the exit codes run. The guard
 * cases give the runs back their real bodies, with a faked `Date`, to show the
 * CLI refuses before it reaches the (mocked) database. The pure and SQL
 * behaviour is in fire-etf-diff-repair.test.ts and
 * fire-etf-diff-repair-pglite.test.ts.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';

const { config, resolveEnvFile, runs, getDb } = vi.hoisted(() => ({
  config: vi.fn(),
  resolveEnvFile: vi.fn(),
  runs: {
    runDryRun: vi.fn(),
    runApply: vi.fn(),
    runUndo: vi.fn(),
  },
  getDb: vi.fn(),
}));

vi.mock('dotenv', () => ({ config }));
vi.mock('./anchor-backfill.js', () => ({ resolveEnvFile }));
// The runs are mocked, so nothing here reads the DB. The stub keeps its Sentry
// and Redis clients out of every fresh import, and says whether a real run
// reached it.
vi.mock('../../api/_lib/db.js', () => ({
  getDb,
  withDbRetry: vi.fn(),
}));
vi.mock('./fire-etf-diff-repair.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./fire-etf-diff-repair.js')>()),
  ...runs,
}));

import type {
  ApplyResult,
  DryRunResult,
  KindCounts,
  UndoResult,
} from './fire-etf-diff-repair.js';

const DATABASE = 'ep-test-1.neon.tech/db';
const PLAN_FILE = 'docs/tmp/fire-etf-diff-repair-2026-12-18/plan.json';
const BACKUP_FILE = 'docs/tmp/fire-etf-diff-repair-2026-12-18/backup.json';

const counts = (more: Partial<KindCounts> = {}): KindCounts => ({
  unchanged: 0,
  zeroToValue: 0,
  zeroToNull: 0,
  nullToValue: 0,
  valueToOther: 0,
  valueToNull: 0,
  floatTail: 0,
  ...more,
});
const parityColumn = {
  writeTime: { match: 4, floatMatch: 0, unexplained: 0 },
  history: {
    match: 3,
    floatMatch: 0,
    liveNewer: 1,
    historyNewer: 0,
    other: 0,
  },
};

const DRY_RESULT: DryRunResult = {
  database: DATABASE,
  planFile: `/abs/${PLAN_FILE}`,
  plan: {
    note: 'n',
    createdAt: '2026-12-16T22:00:00.000Z',
    database: DATABASE,
    scope: { date: null, since: null, until: null },
    historyLagSeconds: 120,
    read: 3,
    fallback: 0,
    changed: 1,
    floatTailOnly: 0,
    etfRowsRead: 6,
    etfRowsWithNull: 0,
    firesWithTwin: 0,
    ranges: [
      {
        label: '2026-04-07 to 2026-11-06',
        first: '2026-05-12',
        last: '2026-05-12',
        fires: 3,
        fallback: 0,
        spy: counts({ zeroToValue: 1, unchanged: 2 }),
        qqq: counts({ unchanged: 3 }),
      },
    ],
    parity: {
      first: '2026-12-10',
      last: '2026-12-10',
      fires: 4,
      fallback: 0,
      spy: parityColumn,
      qqq: parityColumn,
      gate: 'pass',
    },
    rows: [
      {
        id: 7,
        date: '2026-05-12',
        spyOld: '0',
        spyNew: '7.50',
        qqqOld: '1',
        qqqNew: '1',
      },
    ],
  },
  samples: [],
  unexplained: [],
};

const APPLY_RESULT: ApplyResult = {
  database: DATABASE,
  backupFile: `/abs/${BACKUP_FILE}`,
  planned: 1,
  alreadyDone: 0,
  written: 1,
  alreadyNew: 0,
  changedBySomeoneElse: [],
  batches: 1,
};

const UNDO_RESULT: UndoResult = {
  apply: true,
  rows: 1200,
  restored: 1000,
  already: 200,
  changedSince: [],
  database: DATABASE,
};

const originalArgv = process.argv;
const originalEnv = { ...process.env };

let log: MockInstance<typeof console.log>;
let error: MockInstance<typeof console.error>;
let exit: MockInstance<typeof process.exit>;
let dir: string;

beforeEach(() => {
  config.mockReset();
  resolveEnvFile.mockReset().mockReturnValue('/resolved/.env.local');
  runs.runDryRun.mockReset().mockResolvedValue(DRY_RESULT);
  runs.runApply.mockReset().mockResolvedValue(APPLY_RESULT);
  runs.runUndo.mockReset().mockResolvedValue(UNDO_RESULT);
  getDb.mockReset();
  process.env.DATABASE_URL = 'postgres://owner:s3cret@ep-test-1.neon.tech/db';
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  exit = vi
    .spyOn(process, 'exit')
    .mockImplementation((() => undefined) as never);
  dir = mkdtempSync(join(tmpdir(), 'fire-etf-diff-repair-cli-'));
});

afterEach(() => {
  // A leftover exit code would end the vitest worker with it.
  process.exitCode = undefined;
  process.argv = originalArgv;
  process.env = { ...originalEnv };
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** Run the CLI with these arguments and return the exit code it set. */
async function runCli(...args: string[]): Promise<unknown> {
  vi.resetModules();
  process.exitCode = undefined;
  process.argv = ['node', 'repair-fire-etf-diffs.ts', ...args];
  await import('../repair-fire-etf-diffs.js');
  await vi.waitFor(() => expect(process.exitCode).not.toBeUndefined());
  const code = process.exitCode;
  process.exitCode = undefined;
  return code;
}

const printed = (spy: MockInstance<typeof console.log>): string =>
  spy.mock.calls.map((call) => String(call[0])).join('\n');

/** The library as written, loaded once (a load is a module graph, and each adds an exit listener). */
let actual: typeof import('./fire-etf-diff-repair.js');

beforeAll(async () => {
  actual = await vi.importActual('./fire-etf-diff-repair.js');
});

/** Give the three runs their real bodies, and pin the clock. */
function realRunsAt(instant: string): void {
  runs.runDryRun.mockImplementation(actual.runDryRun);
  runs.runApply.mockImplementation(actual.runApply);
  runs.runUndo.mockImplementation(actual.runUndo);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(instant));
}

describe('repair-fire-etf-diffs CLI', () => {
  // Each case imports the CLI afresh, and a fresh import adds a process exit
  // listener. Keep this file to 9 CLI imports (and the one load of the real
  // library above): past 10 in one file Node warns about a listener leak.

  it('is a dry run with --all and --plan-out: prints the database name and the report, never a credential, and exits 0', async () => {
    expect(
      await runCli(
        '--all',
        '--plan-out',
        PLAN_FILE,
        '--allow-night',
        '--env-file',
        'other/.env.local',
      ),
    ).toBe(0);

    expect(runs.runDryRun).toHaveBeenCalledTimes(1);
    expect(runs.runDryRun).toHaveBeenCalledWith({
      since: null,
      until: null,
      planOut: PLAN_FILE,
      allowNight: true,
    });
    expect(resolveEnvFile).toHaveBeenCalledWith('other/.env.local', '.');
    expect(config).toHaveBeenCalledWith({
      path: '/resolved/.env.local',
      quiet: true,
    });
    const out = printed(log);
    // The name the run returned, once, before the report; not the URL's.
    expect(out).toContain(`Database: ${DATABASE}`);
    expect(out.indexOf('Database:')).toBeLessThan(out.indexOf('Read 3'));
    expect(out).toContain(
      'Read 3 fires dated through 2026-11-06 (scope all): 1 to write (0 of them only drop a float tail), 0 fallback fires left NULL.',
    );
    expect(out).toContain('PASS');
    expect(out).toContain(`Plan file: /abs/${PLAN_FILE}`);
    expect(out).not.toContain('s3cret');
    expect(out).not.toContain('owner');
    expect(error).not.toHaveBeenCalled();
    // process.exit would cut a piped stdout short on Windows.
    expect(exit).not.toHaveBeenCalled();
  });

  it('exits 1 on a dry run whose parity gate failed, after printing the report', async () => {
    runs.runDryRun.mockResolvedValue({
      ...DRY_RESULT,
      plan: {
        ...DRY_RESULT.plan,
        parity: {
          ...DRY_RESULT.plan.parity,
          spy: { ...parityColumn, writeTime: { match: 3, unexplained: 1 } },
          gate: 'fail',
        },
      },
    });

    expect(
      await runCli(
        '--since',
        '2026-02-11',
        '--until',
        '2026-04-06',
        '--plan-out',
        PLAN_FILE,
      ),
    ).toBe(1);

    expect(runs.runDryRun).toHaveBeenCalledWith({
      since: '2026-02-11',
      until: '2026-04-06',
      planOut: PLAN_FILE,
      allowNight: false,
    });
    expect(printed(log)).toContain('FAIL: do not apply this plan');
    expect(exit).not.toHaveBeenCalled();
  });

  it('applies the plan with --apply --all --plan --backup-out and exits 0', async () => {
    expect(
      await runCli(
        '--apply',
        '--all',
        '--plan',
        PLAN_FILE,
        '--backup-out',
        BACKUP_FILE,
      ),
    ).toBe(0);

    expect(runs.runApply).toHaveBeenCalledWith({
      planFile: PLAN_FILE,
      backupOut: BACKUP_FILE,
      all: true,
      allowNight: false,
    });
    expect(runs.runDryRun).not.toHaveBeenCalled();
    const out = printed(log);
    expect(out).toContain(`Database: ${DATABASE}`);
    expect(out).toContain('1 written now in 1 batch.');
    expect(out).toContain(`Backup: /abs/${BACKUP_FILE}`);
    expect(out).not.toContain('s3cret');
  });

  it('exits 1 on an apply that found a row changed by someone else, naming it', async () => {
    runs.runApply.mockResolvedValue({
      ...APPLY_RESULT,
      written: 0,
      changedBySomeoneElse: [7],
    });

    expect(
      await runCli('--apply', '--plan', PLAN_FILE, '--backup-out', BACKUP_FILE),
    ).toBe(1);

    expect(runs.runApply).toHaveBeenCalledWith(
      expect.objectContaining({ all: false }),
    );
    expect(printed(log)).toContain(
      'Changed by someone else, not written (1): 7',
    );
  });

  it('exits 0 on an undo whose unrestored rows all hold their old values already (the shared rule would exit 1)', async () => {
    expect(await runCli('--undo-file', BACKUP_FILE, '--apply')).toBe(0);

    expect(runs.runUndo).toHaveBeenCalledWith({
      file: BACKUP_FILE,
      apply: true,
      allowNight: false,
    });
    const out = printed(log);
    expect(out).toContain(`Database: ${DATABASE}`);
    expect(out).toContain(
      'Restored 1000 of 1200 rows; 200 already held their old values (counted as restored).',
    );
  });

  it('exits 1, listing the fire, for an undo that left a row holding a third value', async () => {
    runs.runUndo.mockResolvedValue({
      ...UNDO_RESULT,
      restored: 999,
      changedSince: [1500],
    });

    expect(await runCli('--undo-file', BACKUP_FILE, '--apply')).toBe(1);

    expect(printed(log)).toContain(
      'Left alone, holding a third value (1): 1500',
    );
    expect(exit).not.toHaveBeenCalled();
  });

  it('rejects a bad flag combination with exit 1 before loading any env or touching the database', async () => {
    expect(
      await runCli('--all', '--until', '2026-11-06', '--plan-out', PLAN_FILE),
    ).toBe(1);

    expect(printed(error)).toMatch(/--all covers every date/);
    expect(config).not.toHaveBeenCalled();
    for (const run of Object.values(runs)) expect(run).not.toHaveBeenCalled();
    expect(getDb).not.toHaveBeenCalled();
  });

  it('refuses 08:15-15:30 CT on a weekday with exit 1 and no report, and --allow-night does not lift it', async () => {
    realRunsAt('2026-12-16T16:00:00Z'); // Wednesday 10:00 CST

    expect(
      await runCli(
        '--apply',
        '--all',
        '--plan',
        PLAN_FILE,
        '--backup-out',
        BACKUP_FILE,
        '--allow-night',
      ),
    ).toBe(1);

    expect(printed(error)).toContain(
      'Refusing to run 08:15–15:30 CT on a weekday',
    );
    expect(printed(log)).not.toContain('Database');
    expect(getDb).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it('lets --allow-night through 18:00-05:00 CT, to the refusal of an existing plan file, before any database read', async () => {
    realRunsAt('2026-12-17T04:00:00Z'); // Wednesday 22:00 CST
    const planOut = join(dir, 'plan.json');
    writeFileSync(planOut, 'an earlier plan');

    expect(await runCli('--all', '--plan-out', planOut, '--allow-night')).toBe(
      1,
    );

    expect(printed(error)).toMatch(
      /Refusing to overwrite .*plan\.json\. Nothing was read or written/,
    );
    expect(printed(error)).not.toMatch(/18:00 and 05:00/);
    expect(readFileSync(planOut, 'utf8')).toBe('an earlier plan');
    expect(getDb).not.toHaveBeenCalled();
    expect(printed(log)).toBe('');
  });
});
