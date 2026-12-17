// @vitest-environment node

/**
 * The thin CLI, scripts/repair-etf-features.ts: it runs `main()` on import, so
 * each case sets argv, imports it fresh and waits for the exit code it sets on
 * `process.exitCode`. The CLI never calls `process.exit`, so stdout is flushed
 * before the process ends, which a pipe on Windows needs. The module boundaries
 * are mocked with `vi.mock` (dotenv, the env-file lookup, the three runs and the
 * DB client the library imports), so no env file is read and no database is
 * reached. The real `parseArgs`, `USAGE`, the reports and the exit codes run.
 * The guard cases give the three runs back their real bodies, with a faked
 * `Date`, to show the CLI refuses before it reaches the (mocked) database. The
 * pure and SQL behaviour is in etf-feature-repair.test.ts and
 * etf-feature-repair-pglite.test.ts.
 */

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

const { config, resolveEnvFile, runs } = vi.hoisted(() => ({
  config: vi.fn(),
  resolveEnvFile: vi.fn(),
  runs: {
    runDryRun: vi.fn(),
    runApply: vi.fn(),
    runUndo: vi.fn(),
  },
}));

vi.mock('dotenv', () => ({ config }));
vi.mock('./anchor-backfill.js', () => ({ resolveEnvFile }));
// The runs are mocked, so nothing here reads the DB. The stub keeps its Sentry
// and Redis clients out of every fresh import.
vi.mock('../../api/_lib/db.js', () => ({
  getDb: vi.fn(),
  withDbRetry: vi.fn(),
}));
vi.mock('./etf-feature-repair.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./etf-feature-repair.js')>()),
  ...runs,
}));

import {
  COLUMNS,
  type ApplyResult,
  type DryRunResult,
  type UndoResult,
} from './etf-feature-repair.js';

const DATABASE = 'ep-test-1.neon.tech/db';
const PLAN_FILE = 'docs/tmp/etf-tide-repair/features-plan.json';
const BACKUP_FILE = 'docs/tmp/etf-tide-repair/features-backup.json';

const cells = (given: Record<string, string>) =>
  Object.fromEntries(COLUMNS.map((c) => [c, given[c] ?? null]));

const DRY_RESULT: DryRunResult = {
  database: DATABASE,
  planFile: `/abs/${PLAN_FILE}`,
  plan: {
    note: 'n',
    createdAt: '2026-12-16T22:00:00.000Z',
    database: DATABASE,
    from: '2026-02-11',
    until: '2026-12-15',
    read: 200,
    unchanged: 198,
    refilled: 2,
    counts: Object.fromEntries(
      COLUMNS.map((c) => [c, { unchanged: 199, refilled: 1, toNull: 0 }]),
    ),
    rows: [
      {
        date: '2026-02-11',
        before: cells({ spy_etf_ncp_t1: '0.00' }),
        after: cells({ spy_etf_ncp_t1: '100.50' }),
      },
      {
        date: '2026-02-13',
        before: cells({ qqq_etf_npp_t2: '5.00' }),
        after: cells({}),
      },
    ],
  },
};

const APPLY_RESULT: ApplyResult = {
  database: DATABASE,
  planned: 2,
  written: 2,
  backupFile: `/abs/${BACKUP_FILE}`,
  appliedAt: '2026-12-16T22:00:00.123Z',
};

const UNDO_RESULT: UndoResult = {
  apply: true,
  rows: 2,
  restored: 2,
  changedSince: [],
  database: DATABASE,
};

const originalArgv = process.argv;
const originalEnv = { ...process.env };

let log: MockInstance<typeof console.log>;
let error: MockInstance<typeof console.error>;
let exit: MockInstance<typeof process.exit>;

beforeEach(() => {
  config.mockReset();
  resolveEnvFile.mockReset().mockReturnValue('/resolved/.env.local');
  runs.runDryRun.mockReset().mockResolvedValue(DRY_RESULT);
  runs.runApply.mockReset().mockResolvedValue(APPLY_RESULT);
  runs.runUndo.mockReset().mockResolvedValue(UNDO_RESULT);
  process.env.DATABASE_URL = 'postgres://owner:s3cret@ep-test-1.neon.tech/db';
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  exit = vi
    .spyOn(process, 'exit')
    .mockImplementation((() => undefined) as never);
});

afterEach(() => {
  // A leftover exit code would end the vitest worker with it.
  process.exitCode = undefined;
  process.argv = originalArgv;
  process.env = { ...originalEnv };
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Run the CLI with these arguments and return the exit code it set. */
async function runCli(...args: string[]): Promise<unknown> {
  vi.resetModules();
  process.exitCode = undefined;
  process.argv = ['node', 'repair-etf-features.ts', ...args];
  await import('../repair-etf-features.js');
  await vi.waitFor(() => expect(process.exitCode).not.toBeUndefined());
  const code = process.exitCode;
  process.exitCode = undefined;
  return code;
}

const printed = (spy: MockInstance<typeof console.log>): string =>
  spy.mock.calls.map((call) => String(call[0])).join('\n');

/** The library as written, loaded once (a load is a module graph, and each adds an exit listener). */
let actual: typeof import('./etf-feature-repair.js');

beforeAll(async () => {
  actual = await vi.importActual('./etf-feature-repair.js');
});

/** Give the three runs their real bodies, and pin the clock. */
function realRunsAt(instant: string): void {
  runs.runDryRun.mockImplementation(actual.runDryRun);
  runs.runApply.mockImplementation(actual.runApply);
  runs.runUndo.mockImplementation(actual.runUndo);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(instant));
}

describe('repair-etf-features CLI', () => {
  // Each case imports the CLI afresh, and a fresh import adds a process exit
  // listener. Keep this file to 9 CLI imports (and the one load of the real
  // library above): past 10 in one file Node warns about a listener leak.

  it('is a dry run with --until and --plan-out: prints the database name and the report, never a credential', async () => {
    expect(
      await runCli(
        '--from',
        '2026-02-11',
        '--until',
        '2026-12-15',
        '--plan-out',
        PLAN_FILE,
        '--allow-night',
        '--env-file',
        'other/.env.local',
      ),
    ).toBe(0);

    expect(runs.runDryRun).toHaveBeenCalledTimes(1);
    expect(runs.runDryRun).toHaveBeenCalledWith({
      from: '2026-02-11',
      until: '2026-12-15',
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
    expect(out.indexOf('Database:')).toBeLessThan(out.indexOf('Read 200'));
    expect(out).toContain(
      'Read 200 training_features rows dated 2026-02-11 to 2026-12-15: 198 unchanged, 2 refilled.',
    );
    expect(out).toContain('  2026-02-11  spy_etf_ncp_t1 0.00 -> 100.50');
    expect(out).toContain('  2026-02-13  qqq_etf_npp_t2 5.00 -> NULL');
    expect(out).toContain(`Plan file: /abs/${PLAN_FILE}`);
    expect(out).not.toContain('s3cret');
    expect(out).not.toContain('owner');
    expect(error).not.toHaveBeenCalled();
    // process.exit would cut a piped stdout short on Windows.
    expect(exit).not.toHaveBeenCalled();
  });

  it('applies the plan with --apply --plan --backup-out: prints what was written and where the backup is', async () => {
    expect(
      await runCli('--apply', '--plan', PLAN_FILE, '--backup-out', BACKUP_FILE),
    ).toBe(0);

    expect(runs.runApply).toHaveBeenCalledWith({
      planFile: PLAN_FILE,
      backupOut: BACKUP_FILE,
      allowNight: false,
    });
    expect(runs.runDryRun).not.toHaveBeenCalled();
    const out = printed(log);
    expect(out).toContain(`Database: ${DATABASE}`);
    expect(out).toContain('Wrote 2 of 2 planned rows, in one transaction.');
    expect(out).toContain(
      `Backup: /abs/${BACKUP_FILE} (applied 2026-12-16T22:00:00.123Z)`,
    );
    expect(out).not.toContain('s3cret');
  });

  it('restores from a backup with --undo-file --apply, naming the database the backup recorded, and exits 0', async () => {
    expect(await runCli('--undo-file', BACKUP_FILE, '--apply')).toBe(0);

    expect(runs.runUndo).toHaveBeenCalledWith({
      file: BACKUP_FILE,
      apply: true,
      allowNight: false,
    });
    expect(runs.runDryRun).not.toHaveBeenCalled();
    const out = printed(log);
    expect(out).toContain(`Database: ${DATABASE}`);
    expect(out).toContain('Restored 2 of 2 rows.');
  });

  it('exits 1, listing the rows, for an undo that left a row alone', async () => {
    runs.runUndo.mockResolvedValue({
      ...UNDO_RESULT,
      restored: 1,
      changedSince: ['2026-02-13'],
    });

    expect(await runCli('--undo-file', BACKUP_FILE, '--apply')).toBe(1);

    const out = printed(log);
    expect(out).toContain('Restored 1 of 2 rows.');
    expect(out).toContain('Not restored');
    expect(out).toContain('2026-02-13');
    expect(exit).not.toHaveBeenCalled();
  });

  it('prints the usage and exits 0 for --help, before loading any env', async () => {
    expect(await runCli('--help')).toBe(0);

    expect(printed(log)).toContain(
      'Usage: npx tsx scripts/repair-etf-features.ts',
    );
    expect(config).not.toHaveBeenCalled();
    for (const run of Object.values(runs)) expect(run).not.toHaveBeenCalled();
  });

  it('rejects a bad flag combination with exit 1 before loading any env or touching the database', async () => {
    expect(await runCli('--apply', '--plan', PLAN_FILE)).toBe(1);

    expect(printed(error)).toMatch(/apply needs --backup-out/);
    expect(config).not.toHaveBeenCalled();
    for (const run of Object.values(runs)) expect(run).not.toHaveBeenCalled();
  });

  it('refuses 08:15-15:30 CT on a weekday with exit 1 and no report, and --allow-night does not lift it', async () => {
    realRunsAt('2026-12-16T16:00:00Z'); // Wednesday 10:00 CST

    expect(
      await runCli(
        '--apply',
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
    expect(exit).not.toHaveBeenCalled();
  });

  it('refuses 18:00-05:00 CT without --allow-night, naming the flag, and lets --allow-night through to the backup file', async () => {
    realRunsAt('2026-12-17T04:00:00Z'); // Wednesday 22:00 CST

    expect(await runCli('--undo-file', '/no/such/backup.json', '--apply')).toBe(
      1,
    );
    expect(printed(error)).toMatch(/between 18:00 and 05:00 CT.*--allow-night/);
    expect(printed(log)).toBe('');

    error.mockClear();
    expect(
      await runCli(
        '--undo-file',
        '/no/such/backup.json',
        '--apply',
        '--allow-night',
      ),
    ).toBe(1);
    // Past the guard: the next thing the run does is read the backup.
    expect(printed(error)).toMatch(
      /backup\.json is not a backup this script wrote/,
    );
    expect(printed(error)).not.toMatch(/18:00 and 05:00/);
  });
});
