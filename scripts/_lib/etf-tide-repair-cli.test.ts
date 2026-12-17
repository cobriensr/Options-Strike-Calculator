// @vitest-environment node

/**
 * The thin CLI, scripts/repair-etf-tide.ts: it runs `main()` on import, so each
 * case sets argv, imports it fresh and waits for the exit code it sets on
 * `process.exitCode`. The CLI never calls `process.exit`, so stdout is flushed
 * before the process ends, which a pipe on Windows needs. The module boundaries
 * are mocked with `vi.mock` (dotenv, the env-file lookup, the four runs and the
 * DB client the library imports), so no env file is read and no database is
 * reached. The real `parseArgs`, `USAGE`, the reports and the exit codes run.
 * The guard cases give the four runs back their real bodies, with a faked
 * `Date`, to show the CLI refuses before it reaches the (mocked) database. The
 * pure and SQL behaviour is in etf-tide-repair.test.ts and
 * etf-tide-repair-pglite.test.ts.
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
    runCheck: vi.fn(),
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
vi.mock('./etf-tide-repair.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./etf-tide-repair.js')>()),
  ...runs,
}));

import type {
  ApplyResult,
  CheckResult,
  DryRunResult,
  UndoResult,
} from './etf-tide-repair.js';

const DATABASE = 'ep-test-1.neon.tech/db';
const PLAN_FILE = 'docs/tmp/etf-tide-repair/plan.json';
const BACKUP_FILE = 'docs/tmp/etf-tide-repair/backup.json';
const KEY = '2026-02-11T14:35:00.000Z';

const DRY_RESULT: DryRunResult = {
  database: DATABASE,
  planFile: `/abs/${PLAN_FILE}`,
  plan: {
    note: 'n',
    createdAt: '2026-12-16T22:00:00.000Z',
    database: DATABASE,
    cutoff: '2026-11-06',
    since: '2026-02-11',
    until: '2026-02-18',
    total: 18,
    kept: 8,
    protectedDates: ['2026-02-12'],
    nextDays: [{ date: '2026-02-12', next: '2026-02-13' }],
    shortfalls: {},
    expected: { '2026-02-11': { spy_etf_tide: [KEY], qqq_etf_tide: [KEY] } },
    days: [
      {
        date: '2026-02-11',
        sameDayReal: 6,
        sameDayZero: 0,
        wrongDayReal: 0,
        wrongDayZero: 0,
        kept: 0,
      },
    ],
  },
};

const APPLY_RESULT: ApplyResult = {
  database: DATABASE,
  planned: 18,
  deleted: 18,
  backupFile: `/abs/${BACKUP_FILE}`,
  startedAt: '2026-12-16T22:00:00.123456Z',
};

const UNDO_RESULT: UndoResult = {
  apply: true,
  rows: 18,
  deletedRefill: 600,
  restored: 18,
  database: DATABASE,
};

const CHECK_CLEAN: CheckResult = {
  database: DATABASE,
  daysChecked: 26,
  rowsRead: 4056,
  failures: [],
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
  runs.runCheck.mockReset().mockResolvedValue(CHECK_CLEAN);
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
  process.argv = ['node', 'repair-etf-tide.ts', ...args];
  await import('../repair-etf-tide.js');
  await vi.waitFor(() => expect(process.exitCode).not.toBeUndefined());
  const code = process.exitCode;
  process.exitCode = undefined;
  return code;
}

const printed = (spy: MockInstance<typeof console.log>): string =>
  spy.mock.calls.map((call) => String(call[0])).join('\n');

/** The library as written, loaded once (a load is a module graph, and each adds an exit listener). */
let actual: typeof import('./etf-tide-repair.js');

beforeAll(async () => {
  actual = await vi.importActual('./etf-tide-repair.js');
});

/** Give the four runs their real bodies, and pin the clock. */
function realRunsAt(instant: string): void {
  runs.runDryRun.mockImplementation(actual.runDryRun);
  runs.runApply.mockImplementation(actual.runApply);
  runs.runUndo.mockImplementation(actual.runUndo);
  runs.runCheck.mockImplementation(actual.runCheck);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(instant));
}

describe('repair-etf-tide CLI', () => {
  // Each case imports the CLI afresh, and a fresh import adds a process exit
  // listener. Keep this file to 9 CLI imports (and the one load of the real
  // library above): past 10 in one file Node warns about a listener leak.

  it('is a dry run with --protected, --shortfalls and --plan-out: prints the database name and the report, never a credential', async () => {
    expect(
      await runCli(
        '--protected',
        'p.json',
        '--shortfalls',
        's.json',
        '--plan-out',
        PLAN_FILE,
        '--until',
        '2026-02-18',
        '--allow-night',
        '--env-file',
        'other/.env.local',
      ),
    ).toBe(0);

    expect(runs.runDryRun).toHaveBeenCalledTimes(1);
    expect(runs.runDryRun).toHaveBeenCalledWith({
      protectedFile: 'p.json',
      shortfallsFile: 's.json',
      planOut: PLAN_FILE,
      until: '2026-02-18',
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
    expect(out.indexOf('Database:')).toBeLessThan(
      out.indexOf('Rows to delete'),
    );
    expect(out).toContain(
      'Rows to delete: 18 of 26 ETF tide rows dated on or before 2026-11-06 (8 kept)',
    );
    expect(out).toContain('same-day, real:   6');
    expect(out).toContain('Protected dates (1): 2026-02-12');
    expect(out).toContain('Expected keys: 2 over 1 trading days');
    expect(out).toContain(`Plan file: /abs/${PLAN_FILE}`);
    expect(out).not.toContain('s3cret');
    expect(out).not.toContain('owner');
    expect(error).not.toHaveBeenCalled();
    // process.exit would cut a piped stdout short on Windows.
    expect(exit).not.toHaveBeenCalled();
  });

  it('applies the plan with --apply --plan --backup-out: prints what was deleted and where the backup is', async () => {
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
    expect(out).toContain('Deleted 18 of 18 planned rows, in one transaction.');
    expect(out).toContain(
      `Backup: /abs/${BACKUP_FILE} (apply started 2026-12-16T22:00:00.123456Z)`,
    );
    expect(out).not.toContain('s3cret');
  });

  it('restores from a backup with --undo-file --apply, naming the database the backup recorded', async () => {
    expect(await runCli('--undo-file', BACKUP_FILE, '--apply')).toBe(0);

    expect(runs.runUndo).toHaveBeenCalledWith({
      file: BACKUP_FILE,
      apply: true,
      allowNight: false,
    });
    expect(runs.runDryRun).not.toHaveBeenCalled();
    const out = printed(log);
    expect(out).toContain(`Database: ${DATABASE}`);
    expect(out).toContain(
      'Deleted 600 refilled rows and restored 18 of 18 rows, in one transaction.',
    );
  });

  it('exits 0 for a clean check, and 1, listing each failure, for a check that found any', async () => {
    const args = ['--check', '--plan', PLAN_FILE, '--backup', BACKUP_FILE];

    expect(await runCli(...args)).toBe(0);
    expect(runs.runCheck).toHaveBeenCalledWith({
      planFile: PLAN_FILE,
      backupFile: BACKUP_FILE,
      allowNight: false,
    });
    expect(printed(log)).toContain(
      'Every day holds exactly its expected keys.',
    );

    log.mockClear();
    runs.runCheck.mockResolvedValue({
      ...CHECK_CLEAN,
      failures: [
        '2026-02-19 spy_etf_tide: 1 keys that are not expected: 2026-02-19T14:32:00.000Z',
        '2026-03-17 spy_etf_tide: missing 1 of 78 keys: 2026-03-17T15:00:00.000Z',
      ],
    });
    expect(await runCli(...args)).toBe(1);
    const out = printed(log);
    expect(out).toContain('2 failures:');
    expect(out).toContain(
      '  2026-02-19 spy_etf_tide: 1 keys that are not expected',
    );
    expect(out).toContain('  2026-03-17 spy_etf_tide: missing 1 of 78 keys');
    expect(exit).not.toHaveBeenCalled();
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
        '--check',
        '--plan',
        PLAN_FILE,
        '--backup',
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

  it('refuses 18:00-05:00 CT without --allow-night, naming the flag, before the database', async () => {
    realRunsAt('2026-12-17T04:00:00Z'); // Wednesday 22:00 CST

    expect(await runCli('--undo-file', BACKUP_FILE, '--apply')).toBe(1);

    expect(printed(error)).toMatch(/between 18:00 and 05:00 CT.*--allow-night/);
    expect(printed(log)).toBe('');
  });

  it('lets --allow-night through the overnight guard: the run goes on to read its inputs', async () => {
    realRunsAt('2026-12-17T04:00:00Z'); // Wednesday 22:00 CST

    expect(
      await runCli(
        '--protected',
        '/no/such/protected.json',
        '--shortfalls',
        '/no/such/shortfalls.json',
        '--plan-out',
        PLAN_FILE,
        '--allow-night',
      ),
    ).toBe(1);

    // Past the guard: the next thing the run does is read the protected file.
    expect(printed(error)).toMatch(
      /protected\.json is not a protected-days file/,
    );
    expect(printed(error)).not.toMatch(/18:00 and 05:00/);
  });
});
