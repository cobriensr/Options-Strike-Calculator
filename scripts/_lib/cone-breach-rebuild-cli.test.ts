// @vitest-environment node

/**
 * The thin CLI, scripts/rebuild-cone-breaches.ts: it runs `main()` on import,
 * so each case sets argv, imports it fresh and waits for the exit code it sets
 * on `process.exitCode`. The CLI never calls `process.exit`, so stdout is
 * flushed before the process ends, which a pipe on Windows needs. The module
 * boundaries are mocked with `vi.mock` (dotenv, the env-file lookup, `runRebuild`
 * and `runUndo`, and the DB client the library imports), so no env file is read
 * and no database is reached. The real `parseArgs`, `USAGE`, the reports and the
 * exit codes run. The pure and SQL behaviour is in cone-breach-rebuild.test.ts
 * and cone-breach-rebuild-pglite.test.ts.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';

const { config, resolveEnvFile, runRebuild, runUndo } = vi.hoisted(() => ({
  config: vi.fn(),
  resolveEnvFile: vi.fn(),
  runRebuild: vi.fn(),
  runUndo: vi.fn(),
}));

vi.mock('dotenv', () => ({ config }));
vi.mock('./anchor-backfill.js', () => ({ resolveEnvFile }));
// The runs are mocked, so nothing here reads the DB. The stub keeps its Sentry
// and Redis clients out of every fresh import.
vi.mock('../../api/_lib/db.js', () => ({
  getDb: vi.fn(),
  withDbRetry: vi.fn(),
}));
vi.mock('./cone-breach-rebuild.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./cone-breach-rebuild.js')>()),
  runRebuild,
  runUndo,
}));

import type { RunResult, UndoResult } from './cone-breach-rebuild.js';

const BACKUP_DIR = 'docs/tmp/cone-breach-rebuild';
const PLAN_FILE = `${BACKUP_DIR}/dry-run-all-x.json`;
const BACKUP_FILE = `${BACKUP_DIR}/backup-all-x.json`;
// What the library names, after its first query succeeded. The CLI prints it
// as it comes and never derives one from DATABASE_URL itself.
const DATABASE = 'ep-test-1.neon.tech/db';

const DRY_RESULT: RunResult = {
  apply: false,
  plan: {
    dates: [
      {
        date: '2026-11-27',
        status: 'change',
        note: '',
        before: [],
        after: [
          {
            date: '2026-11-27',
            direction: 'upper',
            breach_time: '2026-11-27T14:33:00.000Z',
            spot_at_breach: '7316.40',
            cone_bound_at_breach: '7315.65',
            pts_past_bound: '0.75',
          },
        ],
        bars: 390,
      },
    ],
    excluded: ['2026-12-05'],
  },
  scope: { date: null, since: null, until: null },
  backupFile: null,
  planFile: PLAN_FILE,
  applied: null,
  database: DATABASE,
};

const UNDO_RESULT: UndoResult = {
  apply: true,
  rows: 4,
  restored: 4,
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
  runRebuild.mockReset().mockResolvedValue(DRY_RESULT);
  runUndo.mockReset().mockResolvedValue(UNDO_RESULT);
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
  vi.restoreAllMocks();
});

/** Run the CLI with these arguments and return the exit code it set. */
async function runCli(...args: string[]): Promise<unknown> {
  vi.resetModules();
  process.exitCode = undefined;
  process.argv = ['node', 'rebuild-cone-breaches.ts', ...args];
  await import('../rebuild-cone-breaches.js');
  await vi.waitFor(() => expect(process.exitCode).not.toBeUndefined());
  const code = process.exitCode;
  process.exitCode = undefined;
  return code;
}

const printed = (spy: MockInstance<typeof console.log>): string =>
  spy.mock.calls.map((call) => String(call[0])).join('\n');

describe('rebuild-cone-breaches CLI', () => {
  // Each case imports the CLI afresh. The db.js stub above keeps the Sentry
  // client out of every fresh import, so the number of cases adds no process
  // 'beforeExit' listeners.

  it('is a dry run with no arguments: prints the database name and the report, never a credential', async () => {
    expect(await runCli()).toBe(0);

    expect(runRebuild).toHaveBeenCalledTimes(1);
    expect(runRebuild).toHaveBeenCalledWith({
      date: null,
      since: null,
      until: null,
      apply: false,
      planFile: null,
      all: false,
      backupDir: BACKUP_DIR,
    });
    expect(runUndo).not.toHaveBeenCalled();
    expect(resolveEnvFile).toHaveBeenCalledWith(null, '.');
    expect(config).toHaveBeenCalledWith({
      path: '/resolved/.env.local',
      quiet: true,
    });
    const out = printed(log);
    // The name the run returned, once, before the report; not the URL's.
    expect(out).toContain(`Database: ${DATABASE}`);
    expect(out.indexOf('Database:')).toBeLessThan(out.indexOf('Scope:'));
    expect(out).toContain('cone_levels dates read: 2 (1 today or later');
    expect(out).toContain(`Plan file: ${PLAN_FILE}`);
    expect(out).toContain(
      'rebuilt [upper 08:33 CT spot 7316.40]  (390 regular bars after the calc)',
    );
    expect(out).not.toContain('s3cret');
    expect(out).not.toContain('owner');
    expect(error).not.toHaveBeenCalled();
    // process.exit would cut a piped stdout short on Windows.
    expect(exit).not.toHaveBeenCalled();
  });

  it('forwards --date, --since, --until, --backup-dir and --env-file', async () => {
    expect(
      await runCli(
        '--since',
        '2026-11-01',
        '--until',
        '2026-11-30',
        '--backup-dir',
        'out',
        '--env-file',
        'other/.env.local',
      ),
    ).toBe(0);

    expect(runRebuild).toHaveBeenCalledWith(
      expect.objectContaining({
        since: '2026-11-01',
        until: '2026-11-30',
        backupDir: 'out',
      }),
    );
    expect(resolveEnvFile).toHaveBeenCalledWith('other/.env.local', '.');
  });

  it('applies the reviewed plan with --apply --plan --all, passing the confirmation on: prints the apply report and the backup file', async () => {
    runRebuild.mockResolvedValue({
      ...DRY_RESULT,
      apply: true,
      backupFile: BACKUP_FILE,
      applied: {
        backupFile: BACKUP_FILE,
        planned: 1,
        written: 1,
        changedSinceRead: [],
        skipped: 0,
      },
    });

    expect(await runCli('--apply', '--plan', PLAN_FILE, '--all')).toBe(0);

    // The dry run above pins the default, `all: false`.
    expect(runRebuild).toHaveBeenCalledWith({
      date: null,
      since: null,
      until: null,
      apply: true,
      planFile: PLAN_FILE,
      all: true,
      backupDir: BACKUP_DIR,
    });
    const out = printed(log);
    expect(out).toContain('Wrote 1 of 1 planned writes.');
    expect(out).toContain(`Backup: ${BACKUP_FILE}`);
    expect(out).not.toContain('s3cret');
  });

  it('exits 1, naming the events, when an apply wrote fewer than it planned', async () => {
    runRebuild.mockResolvedValue({
      ...DRY_RESULT,
      apply: true,
      backupFile: BACKUP_FILE,
      applied: {
        backupFile: BACKUP_FILE,
        planned: 2,
        written: 1,
        changedSinceRead: ['2026-11-24 upper event 62'],
        skipped: 0,
      },
    });

    expect(await runCli('--apply', '--plan', PLAN_FILE)).toBe(1);

    expect(printed(log)).toContain(
      'Changed since the read, not written (1): 2026-11-24 upper event 62',
    );
    expect(error).not.toHaveBeenCalled();
  });

  it('exits 1 on a dry run that listed a date it could not read, and still prints the report', async () => {
    runRebuild.mockResolvedValue({
      ...DRY_RESULT,
      plan: {
        ...DRY_RESULT.plan,
        dates: [
          ...DRY_RESULT.plan.dates,
          {
            date: '2026-11-13',
            status: 'error',
            note: 'firstConeBreaches: calcTime is not a valid date',
            before: [],
            after: [],
            bars: 0,
          },
        ],
      },
    });

    expect(await runCli()).toBe(1);

    expect(printed(log)).toContain(
      '  2026-11-13: firstConeBreaches: calcTime is not a valid date',
    );
    expect(error).not.toHaveBeenCalled();
  });

  it('restores from a backup instead of rebuilding; exits 1 when it restored fewer than the file holds', async () => {
    runUndo.mockResolvedValue({
      ...UNDO_RESULT,
      restored: 3,
      changedSince: ['2026-11-27 upper (rebuilt)'],
    });

    expect(await runCli('--undo-file', BACKUP_FILE, '--apply')).toBe(1);

    expect(runUndo).toHaveBeenCalledWith({ file: BACKUP_FILE, apply: true });
    expect(runRebuild).not.toHaveBeenCalled();
    const out = printed(log);
    expect(out).toContain('Restored 3 of 4 writes.');
    expect(out).toContain('2026-11-27 upper (rebuilt)');
    expect(out).toContain(`Database: ${DATABASE}`);
  });

  it('prints the usage for --help, and exits 0 without loading env or running', async () => {
    expect(await runCli('--help')).toBe(0);

    const out = printed(log);
    expect(out).toContain('Usage: npx tsx scripts/rebuild-cone-breaches.ts');
    expect(out).toContain('13:00 to 22:59 UTC');
    expect(resolveEnvFile).not.toHaveBeenCalled();
    expect(config).not.toHaveBeenCalled();
    expect(runRebuild).not.toHaveBeenCalled();
    expect(runUndo).not.toHaveBeenCalled();
  });

  it('rejects an apply without a plan with exit 1, before loading any env or touching the database', async () => {
    expect(await runCli('--apply')).toBe(1);

    expect(printed(error)).toMatch(/Refusing to apply without --plan/);
    expect(config).not.toHaveBeenCalled();
    expect(runRebuild).not.toHaveBeenCalled();
    expect(runUndo).not.toHaveBeenCalled();
  });

  it('exits 1 with the run’s message, and no report, when the run is refused in the live window', async () => {
    runRebuild.mockRejectedValue(
      new Error(
        'Refusing to write on a weekday 13:00–22:59 UTC: the live check-cone-breach cron inserts into cone_breach_events then. Nothing was written.',
      ),
    );

    expect(await runCli('--apply', '--plan', PLAN_FILE)).toBe(1);

    expect(printed(error)).toContain(
      'Refusing to write on a weekday 13:00–22:59 UTC',
    );
    expect(printed(log)).not.toContain('Wrote');
    // No query succeeded, so no database is named from DATABASE_URL: the
    // error message is all there is.
    expect(printed(log)).not.toContain('Database');
    expect(exit).not.toHaveBeenCalled();
  });
});
