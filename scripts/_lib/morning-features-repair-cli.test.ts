// @vitest-environment node

/**
 * The thin CLI, scripts/repair-morning-features.ts: it runs `main()` on import,
 * so each case sets argv, imports it fresh and waits for the exit code it sets
 * on `process.exitCode`. The CLI never calls `process.exit`, so stdout is
 * flushed before the process ends, which a pipe on Windows needs. The module
 * boundaries are mocked with `vi.mock` (dotenv, the env-file lookup, `runRepair`
 * and `runUndo`, and the DB client the library imports), so no env file is read
 * and no database is reached. The real `parseArgs`, `USAGE`, the reports and the
 * exit codes run. The pure and SQL behaviour is in
 * morning-features-repair.test.ts and morning-features-repair-pglite.test.ts.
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

const { config, resolveEnvFile, runRepair, runUndo } = vi.hoisted(() => ({
  config: vi.fn(),
  resolveEnvFile: vi.fn(),
  runRepair: vi.fn(),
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
vi.mock('./morning-features-repair.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./morning-features-repair.js')>()),
  runRepair,
  runUndo,
}));

import type {
  DatePlan,
  RunResult,
  UndoResult,
  Values,
} from './morning-features-repair.js';
import { COLUMNS } from './morning-features-repair.js';

const BACKUP_DIR = 'docs/tmp/morning-features-repair';
const PLAN_FILE = `${BACKUP_DIR}/dry-run-all-x.json`;
const BACKUP_FILE = `${BACKUP_DIR}/backup-all-x.json`;
// What the library names, after its first query succeeded. The CLI prints it
// as it comes and never derives one from DATABASE_URL itself.
const DATABASE = 'ep-test-1.neon.tech/db';

const NULLS: Values = Object.fromEntries(COLUMNS.map((c) => [c.name, null]));

const DATE_PLAN: DatePlan = {
  date: '2026-11-25',
  before: NULLS,
  after: { ...NULLS, pcr_max_10ct: '2.0000' },
  changed: ['pcr_max_10ct'],
  outOfRange: [],
  featureCompleteness: 0.85,
  darkPoolDayComplete: true,
  newestPriorSettlement: '2026-11-24',
  pin: {
    vix: '16.40',
    spxOpen: '5995.00',
    ratioRows: 45,
    ratioMaxTimestamp: '2026-11-25T16:09:00.000Z',
    strikeStamp: null,
    strikeRows: 0,
    darkPoolPrints: 0,
    darkPoolMaxExecutedAt: null,
    spxCandlesMd5: null,
    spyCandlesMd5: null,
    settlements: '5985,5970',
    ivRank: null,
  },
};

const DRY_RESULT: RunResult = {
  apply: false,
  plan: { dates: [DATE_PLAN], skipped: [] },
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
  runRepair.mockReset().mockResolvedValue(DRY_RESULT);
  runUndo.mockReset().mockResolvedValue(UNDO_RESULT);
  process.env.DATABASE_URL = 'postgres://owner:s3cret@ep-test-1.neon.tech/db';
  process.env.UW_API_KEY = 'uw-secret-key';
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
  process.argv = ['node', 'repair-morning-features.ts', ...args];
  await import('../repair-morning-features.js');
  await vi.waitFor(() => expect(process.exitCode).not.toBeUndefined());
  const code = process.exitCode;
  process.exitCode = undefined;
  return code;
}

const printed = (spy: MockInstance<typeof console.log>): string =>
  spy.mock.calls.map((call) => String(call[0])).join('\n');

describe('repair-morning-features CLI', () => {
  // Each case imports the CLI afresh. The db.js stub above keeps the Sentry
  // client out of every fresh import, so the number of cases adds no process
  // 'beforeExit' listeners.

  it('is a dry run with no arguments: prints the database name and the report, never a credential', async () => {
    expect(await runCli()).toBe(0);

    expect(runRepair).toHaveBeenCalledTimes(1);
    expect(runRepair).toHaveBeenCalledWith({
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
    expect(out).toContain('Scope: all');
    expect(out).toContain('    pcr_max_10ct: NULL -> 2.0000');
    expect(out).toContain(`Plan file: ${PLAN_FILE}`);
    expect(out).not.toContain('s3cret');
    expect(out).not.toContain('owner');
    expect(out).not.toContain('uw-secret-key');
    expect(error).not.toHaveBeenCalled();
    // process.exit would cut a piped stdout short on Windows.
    expect(exit).not.toHaveBeenCalled();
  });

  it('forwards --since, --until, --backup-dir and --env-file', async () => {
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

    expect(runRepair).toHaveBeenCalledWith(
      expect.objectContaining({
        date: null,
        since: '2026-11-01',
        until: '2026-11-30',
        backupDir: 'out',
      }),
    );
    expect(resolveEnvFile).toHaveBeenCalledWith('other/.env.local', '.');
  });

  it('applies the reviewed plan with --apply --plan --all, passing the confirmation and no scope on: prints the apply report and the backup file', async () => {
    runRepair.mockResolvedValue({
      ...DRY_RESULT,
      apply: true,
      backupFile: BACKUP_FILE,
      applied: {
        backupFile: BACKUP_FILE,
        planned: 1,
        written: 1,
        changedSinceRead: [],
      },
    });

    expect(await runCli('--apply', '--plan', PLAN_FILE, '--all')).toBe(0);

    // The dry run above pins the default, `all: false`.
    expect(runRepair).toHaveBeenCalledWith({
      date: null,
      since: null,
      until: null,
      apply: true,
      planFile: PLAN_FILE,
      all: true,
      backupDir: BACKUP_DIR,
    });
    const out = printed(log);
    expect(out).toContain('Wrote 1 of 1 planned dates.');
    expect(out).toContain(`Backup: ${BACKUP_FILE}`);
    expect(out).not.toContain('s3cret');
  });

  it('exits 1, naming the dates, when an apply wrote fewer dates than it planned', async () => {
    runRepair.mockResolvedValue({
      ...DRY_RESULT,
      apply: true,
      backupFile: BACKUP_FILE,
      applied: {
        backupFile: BACKUP_FILE,
        planned: 1,
        written: 0,
        changedSinceRead: ['2026-11-25'],
      },
    });

    expect(await runCli('--apply', '--plan', PLAN_FILE)).toBe(1);

    expect(printed(log)).toContain(
      'Changed since the read, not written (1): 2026-11-25',
    );
    expect(error).not.toHaveBeenCalled();
  });

  it('exits 1, naming the date and why, when a dry run skipped a date', async () => {
    runRepair.mockResolvedValue({
      ...DRY_RESULT,
      plan: {
        dates: [DATE_PLAN],
        skipped: [
          {
            date: '2026-11-20',
            reason:
              'the strike snapshot 2026-11-20T15:56:00.000Z has no rows (a failed read, not an empty ladder)',
          },
        ],
      },
    });

    expect(await runCli()).toBe(1);

    const out = printed(log);
    expect(out).toContain('Skipped dates (1), not planned:');
    expect(out).toContain('2026-11-20: the strike snapshot');
    expect(error).not.toHaveBeenCalled();
  });

  it('restores from a backup instead of repairing; exits 1 when it restored fewer dates than the file holds', async () => {
    runUndo.mockResolvedValue({
      ...UNDO_RESULT,
      restored: 3,
      changedSince: ['2026-11-25'],
    });

    expect(await runCli('--undo-file', BACKUP_FILE, '--apply')).toBe(1);

    expect(runUndo).toHaveBeenCalledWith({ file: BACKUP_FILE, apply: true });
    expect(runRepair).not.toHaveBeenCalled();
    const out = printed(log);
    expect(out).toContain('Restored 3 of 4 dates.');
    expect(out).toContain('2026-11-25');
    expect(out).toContain(`Database: ${DATABASE}`);
  });

  it('prints the usage for --help, and exits 0 without loading env or running', async () => {
    expect(await runCli('--help')).toBe(0);

    const out = printed(log);
    expect(out).toContain('Usage: npx tsx scripts/repair-morning-features.ts');
    expect(out).toContain('never calls UW');
    expect(resolveEnvFile).not.toHaveBeenCalled();
    expect(config).not.toHaveBeenCalled();
    expect(runRepair).not.toHaveBeenCalled();
    expect(runUndo).not.toHaveBeenCalled();
  });

  it('rejects an argument error with exit 1, printing the message and then the usage to stderr, before loading any env or touching the database', async () => {
    expect(await runCli('--apply')).toBe(1);

    const err = printed(error);
    expect(err).toMatch(/Refusing to apply without --plan/);
    expect(err).toContain('Usage: npx tsx scripts/repair-morning-features.ts');
    expect(err.indexOf('Refusing to apply')).toBeLessThan(
      err.indexOf('Usage: npx tsx'),
    );
    expect(printed(log)).not.toContain('Usage:');
    expect(config).not.toHaveBeenCalled();
    expect(runRepair).not.toHaveBeenCalled();
    expect(runUndo).not.toHaveBeenCalled();
  });

  it('exits 1 with the run’s message, and no report, when the run fails', async () => {
    runRepair.mockRejectedValue(
      new Error(
        'A fresh plan is not the plan in p.json. Nothing was written.\n  2026-11-25: the stored values changed since the dry run',
      ),
    );

    expect(await runCli('--apply', '--plan', PLAN_FILE)).toBe(1);

    expect(printed(error)).toContain('A fresh plan is not the plan in p.json');
    expect(printed(log)).not.toContain('Wrote');
    // No query succeeded, so no database is named from DATABASE_URL: the
    // error message is all there is.
    expect(printed(log)).not.toContain('Database');
    expect(exit).not.toHaveBeenCalled();
  });
});
