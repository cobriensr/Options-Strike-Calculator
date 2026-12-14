// @vitest-environment node

/**
 * The thin CLI, scripts/repair-late-snapshot-picks.ts: it runs `main()` on
 * import, so each case sets argv, imports it fresh and waits for the exit code
 * it sets on `process.exitCode`. The CLI never calls `process.exit`, so stdout
 * is flushed before the process ends, which a pipe on Windows needs. The module
 * boundaries are mocked with `vi.mock` (dotenv, the env-file lookup, `runRepair`
 * and `runUndo`, and the DB client the library imports), so no env file is read
 * and no database or cron is reached. The real `parseArgs`, `USAGE`, the reports
 * and the exit codes run. The planning and the SQL are in
 * late-snapshot-picks.test.ts.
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
vi.mock('./late-snapshot-picks.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./late-snapshot-picks.js')>()),
  runRepair,
  runUndo,
}));

import {
  BACKUP_DIR,
  type DatePlan,
  type RunResult,
  type UndoResult,
} from './late-snapshot-picks.js';

const PLAN_FILE = `${BACKUP_DIR}/dry-run-all-x.json`;
const BACKUP_FILE = `${BACKUP_DIR}/backup-2026-09-14-x.json`;
// What the library names, after its first query succeeded. The CLI prints it as
// it comes and never derives one from DATABASE_URL itself.
const DATABASE = 'ep-test-1.neon.tech/db';

const DATE_PLAN: DatePlan = {
  date: '2026-09-14',
  stored: [{ id: 7, entryTime: '10:05 AM CT' }],
  newPick: { id: 5, entryTime: '9:45 AM CT' },
  rowMd5: 'a'.repeat(32),
  vvixDates: ['2026-09-15', '2026-09-16'],
};

const DRY_RESULT: RunResult = {
  apply: false,
  plan: {
    dates: [DATE_PLAN],
    byHand: [
      {
        date: '2026-09-20',
        reason: 'no trusted snapshot of the date holds the stored values',
      },
    ],
    read: 45,
    fine: 41,
    noStoredPick: 1,
  },
  scope: { date: null },
  planFile: PLAN_FILE,
  applied: null,
  database: DATABASE,
};

const UNDO_RESULT: UndoResult = {
  apply: true,
  rows: 21,
  restored: 2,
  already: 19,
  changedSince: [],
  database: DATABASE,
  closeError: null,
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
  process.env.CRON_SECRET = 'cron-bearer-value';
  process.env.APP_URL = 'https://app.example.test';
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
  process.argv = ['node', 'repair-late-snapshot-picks.ts', ...args];
  await import('../repair-late-snapshot-picks.js');
  await vi.waitFor(() => expect(process.exitCode).not.toBeUndefined());
  const code = process.exitCode;
  process.exitCode = undefined;
  return code;
}

const printed = (spy: MockInstance<typeof console.log>): string =>
  spy.mock.calls.map((call) => String(call[0])).join('\n');

describe('repair-late-snapshot-picks CLI', () => {
  // Each case imports the CLI afresh. This file runs 11 CLI imports. The usual
  // ceiling is 10 (past 10 fresh imports in one file Node can warn about a
  // listener leak); a run of this file shows no warning at 11, but fold the next
  // case into an existing one rather than add a 12th.

  it('is a dry run by default, forwarding --date, --backup-dir and --env-file: loads the env file, prints the database name and the report, never a credential, and sets exitCode instead of calling process.exit', async () => {
    expect(
      await runCli(
        '--date',
        '2026-09-14',
        '--backup-dir',
        'out',
        '--env-file',
        'other/.env.local',
      ),
    ).toBe(0);

    expect(runRepair).toHaveBeenCalledTimes(1);
    expect(runRepair).toHaveBeenCalledWith({
      date: '2026-09-14',
      apply: false,
      planFile: null,
      all: false,
      backupDir: 'out',
    });
    expect(runUndo).not.toHaveBeenCalled();
    expect(resolveEnvFile).toHaveBeenCalledWith('other/.env.local', '.');
    expect(config).toHaveBeenCalledWith({
      path: '/resolved/.env.local',
      quiet: true,
    });
    const out = printed(log);
    // The name the run returned, once, before the report; not the URL's.
    expect(out).toContain(`Database: ${DATABASE}`);
    expect(out.indexOf('Database:')).toBeLessThan(out.indexOf('Scope:'));
    expect(out).toContain('Scope: all');
    expect(out).toContain(
      '2026-09-14: stored pick 10:05 AM CT (id 7) -> 9:45 AM CT (id 5)',
    );
    expect(out).toContain('Check by hand (never written):');
    expect(out).toContain(`Plan file: ${PLAN_FILE}`);
    for (const secret of ['s3cret', 'owner', 'cron-bearer-value']) {
      expect(out).not.toContain(secret);
    }
    expect(error).not.toHaveBeenCalled();
    // process.exit would cut a piped stdout short on Windows.
    expect(exit).not.toHaveBeenCalled();
  });

  it('applies the reviewed plan with --apply --plan --all, passing the confirmation and no scope on: prints the apply report, the backup and the undo command', async () => {
    runRepair.mockResolvedValue({
      ...DRY_RESULT,
      apply: true,
      applied: {
        dates: [
          {
            date: '2026-09-14',
            state: 'done',
            backupFile: BACKUP_FILE,
            note: 'HTTP 200, status success, featuresBuilt 1, errors 0',
            moved: [{ column: 'vix', before: '18.50', after: '18.00' }],
            vvixMoved: ['2026-09-15'],
            restored: false,
          },
        ],
        notRun: [],
      },
    } satisfies RunResult);

    expect(await runCli('--apply', '--plan', PLAN_FILE, '--all')).toBe(0);

    // The dry run above pins the default, `all: false`.
    expect(runRepair).toHaveBeenCalledWith({
      date: null,
      apply: true,
      planFile: PLAN_FILE,
      all: true,
      backupDir: BACKUP_DIR,
    });
    const out = printed(log);
    expect(out).toContain('2026-09-14: done.');
    expect(out).toContain('vix: 18.50 -> 18.00');
    expect(out).toContain(`Backup: ${BACKUP_FILE}`);
    expect(out).toContain(`--undo-file "${BACKUP_FILE}" --apply`);
    for (const secret of ['s3cret', 'cron-bearer-value']) {
      expect(out).not.toContain(secret);
    }
  });

  it.each([
    [
      'a restore that did not take',
      {
        date: '2026-09-14',
        state: 'failed' as const,
        restored: false,
        note: 'the rebuild failed: HTTP 500. The restore left these rows other than the backup (changed or deleted since): 2026-09-15',
      },
      'NOT RESTORED',
    ],
    [
      'a date refused before its first write',
      {
        date: '2026-09-14',
        state: 'refused' as const,
        restored: false,
        note: 'read refused. Nothing was written.',
      },
      'refused. read refused',
    ],
  ])(
    'exits 1, naming the date and why, for %s',
    async (_label, outcome, shown) => {
      runRepair.mockResolvedValue({
        ...DRY_RESULT,
        apply: true,
        applied: {
          dates: [{ ...outcome, backupFile: null, moved: [], vvixMoved: [] }],
          notRun: ['2026-09-16'],
        },
      } satisfies RunResult);

      expect(await runCli('--apply', '--plan', PLAN_FILE, '--all')).toBe(1);

      const out = printed(log);
      expect(out).toContain('2026-09-14:');
      expect(out).toContain(shown);
      expect(out).toContain('Not run, the run stopped: 2026-09-16');
      expect(error).not.toHaveBeenCalled();
      expect(exit).not.toHaveBeenCalled();
    },
  );

  it('restores from a backup instead of repairing; exits 1 when a row changed since, and prints a backup that could not be marked finished after the counts', async () => {
    runUndo.mockResolvedValue({
      ...UNDO_RESULT,
      restored: 1,
      changedSince: ['2026-09-15'],
      closeError: 'EPERM: operation not permitted, rename',
    });

    expect(await runCli('--undo-file', BACKUP_FILE, '--apply')).toBe(1);

    expect(runUndo).toHaveBeenCalledWith({ file: BACKUP_FILE, apply: true });
    expect(runRepair).not.toHaveBeenCalled();
    const out = printed(log);
    expect(out).toContain('Restored 1 of 21 rows');
    expect(out).toContain('not restored: 2026-09-15');
    expect(out).toContain(`Database: ${DATABASE}`);
    expect(out).toContain(
      'could not be marked finished (EPERM: operation not permitted, rename)',
    );
    expect(out.indexOf('Restored 1 of 21 rows')).toBeLessThan(
      out.indexOf('could not be marked finished'),
    );
  });

  it('exits 0 for an undo that restored 2 of 21 rows because the other 19 already held their backup, which is this tool’s own rule', async () => {
    // The shared exitCodeOfUndo reads 1 here (restored < rows). Rows already
    // restored count as fine; this tool fails only on a row changed since or a
    // backup that could not be closed (`closeError`). The default result is 2
    // restored, 19 already, nothing changed, no `closeError`.
    expect(await runCli('--undo-file', BACKUP_FILE, '--apply')).toBe(0);

    expect(runUndo).toHaveBeenCalledWith({ file: BACKUP_FILE, apply: true });
    expect(printed(log)).toContain(
      'Restored 2 of 21 rows (19 already held their backed-up values).',
    );
    expect(error).not.toHaveBeenCalled();
  });

  it('prints the usage for --help, and exits 0 without loading env or running', async () => {
    expect(await runCli('--help')).toBe(0);

    const out = printed(log);
    expect(out).toContain(
      'Usage: npx tsx scripts/repair-late-snapshot-picks.ts',
    );
    expect(out).toContain('--undo-file');
    expect(resolveEnvFile).not.toHaveBeenCalled();
    expect(config).not.toHaveBeenCalled();
    expect(runRepair).not.toHaveBeenCalled();
    expect(runUndo).not.toHaveBeenCalled();
  });

  it('rejects an argument error with exit 1, printing the message and then the usage to stderr, before loading any env or touching the database', async () => {
    expect(await runCli('--apply')).toBe(1);

    const err = printed(error);
    expect(err).toMatch(/Refusing to apply without --plan/);
    expect(err).toContain(
      'Usage: npx tsx scripts/repair-late-snapshot-picks.ts',
    );
    expect(err.indexOf('Refusing to apply')).toBeLessThan(
      err.indexOf('Usage: npx tsx'),
    );
    expect(printed(log)).not.toContain('Usage:');
    expect(config).not.toHaveBeenCalled();
    expect(runRepair).not.toHaveBeenCalled();
    expect(runUndo).not.toHaveBeenCalled();
  });

  it('prints only the message of a failed run, never its cause, a URL or a secret, and no report', async () => {
    runRepair.mockRejectedValue(
      new Error(
        'A fresh plan is not the plan in p.json. Nothing was written.\n  2026-09-14: the stored values changed since the dry run',
        {
          cause: new Error(
            'connect failed: postgres://owner:s3cret@ep-test-1.neon.tech/db, Bearer cron-bearer-value at https://app.example.test',
          ),
        },
      ),
    );

    expect(await runCli('--apply', '--plan', PLAN_FILE)).toBe(1);

    const err = printed(error);
    expect(err).toContain('A fresh plan is not the plan in p.json');
    for (const leak of [
      's3cret',
      'cron-bearer-value',
      'https://app.example.test',
      'postgres://',
      'connect failed',
    ]) {
      expect(err).not.toContain(leak);
    }
    expect(printed(log)).not.toContain('Wrote');
    // No query succeeded, so no database is named from DATABASE_URL: the
    // error message is all there is.
    expect(printed(log)).not.toContain('Database');
    expect(exit).not.toHaveBeenCalled();
  });

  it('prints a thrown value that is not an Error as text, and exits 1', async () => {
    runUndo.mockRejectedValue('the backup is gone');

    expect(await runCli('--undo-file', BACKUP_FILE, '--apply')).toBe(1);

    expect(printed(error)).toBe('the backup is gone');
    expect(printed(log)).not.toContain('Database');
    expect(exit).not.toHaveBeenCalled();
  });

  it('forwards --by-hand as the dates of the run, sorted and with no --date, and prints a forced date as check by hand', async () => {
    const forced: DatePlan = {
      date: '2026-03-10',
      stored: [],
      newPick: { id: 145, entryTime: '9:45 AM CT' },
      rowMd5: 'c'.repeat(32),
      vvixDates: [],
      byHandReason: 'no trusted snapshot of the date holds the stored values',
    };
    runRepair.mockResolvedValue({
      ...DRY_RESULT,
      plan: { ...DRY_RESULT.plan, dates: [forced], byHand: [] },
      scope: { date: null, byHand: ['2026-03-10', '2026-11-18'] },
    } satisfies RunResult);

    expect(await runCli('--by-hand', '2026-11-18,2026-03-10')).toBe(0);

    expect(runRepair).toHaveBeenCalledWith({
      date: null,
      byHand: ['2026-03-10', '2026-11-18'],
      apply: false,
      planFile: null,
      all: false,
      backupDir: BACKUP_DIR,
    });
    const out = printed(log);
    expect(out).toContain('Scope: by hand, 2026-03-10, 2026-11-18');
    expect(out).toContain(
      '2026-03-10: check by hand (no trusted snapshot of the date holds the stored values), forced by --by-hand -> 9:45 AM CT (id 145)',
    );
    expect(error).not.toHaveBeenCalled();
  });
});
