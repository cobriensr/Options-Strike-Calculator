// @vitest-environment node

/**
 * The thin CLI, scripts/backfill-vix3m-close.ts: it runs `main()` on import, so
 * each case sets argv, imports it fresh and waits for the exit code it sets on
 * `process.exitCode`. The CLI never calls `process.exit`, so stdout is flushed
 * before the process ends, which a pipe on Windows needs. The module boundaries
 * are mocked with `vi.mock` (dotenv, the env-file lookup, `runBackfill`,
 * `runUndo` and `runVerify`, and the DB client the library imports), so no env
 * file is read, no file is downloaded and no database is reached. The real
 * `parseArgs`, `USAGE`, the reports and the exit codes run. The pure and SQL
 * behaviour is in vix3m-backfill.test.ts and vix3m-backfill-pglite.test.ts.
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

const { config, resolveEnvFile, runBackfill, runUndo, runVerify } = vi.hoisted(
  () => ({
    config: vi.fn(),
    resolveEnvFile: vi.fn(),
    runBackfill: vi.fn(),
    runUndo: vi.fn(),
    runVerify: vi.fn(),
  }),
);

vi.mock('dotenv', () => ({ config }));
vi.mock('./anchor-backfill.js', () => ({ resolveEnvFile }));
// The runs are mocked, so nothing here reads the DB. The stub keeps its Sentry
// and Redis clients out of every fresh import.
vi.mock('../../api/_lib/db.js', () => ({
  getDb: vi.fn(),
  withDbRetry: vi.fn(),
}));
vi.mock('./vix3m-backfill.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./vix3m-backfill.js')>()),
  runBackfill,
  runUndo,
  runVerify,
}));

import type { RunResult, UndoResult, VerifyResult } from './vix3m-backfill.js';
import { planBackfill } from './vix3m-backfill.js';

const BACKUP_DIR = 'docs/tmp/vix3m-backfill';
const PLAN_FILE = `${BACKUP_DIR}/dry-run-through-2026-11-28-x.json`;
const UNDO_FILE = `${BACKUP_DIR}/undo-through-2026-11-28-x.json`;
// What the library names, after its first query succeeded. The CLI prints it
// as it comes and never derives one from DATABASE_URL itself.
const DATABASE = 'ep-test-1.neon.tech/db';

const CBOE = {
  vix3m: new Map([
    ['2026-11-24', 25.47],
    ['2026-11-25', 26.29],
  ]),
  vix: new Map([
    ['2026-11-24', 26.36],
    ['2026-11-25', 28.29],
  ]),
};

const DRY_RESULT: RunResult = {
  apply: false,
  plan: planBackfill(
    [
      { date: '2026-11-24', vix_close: '26.36', vix3m_close: null },
      { date: '2026-11-25', vix_close: '28.29', vix3m_close: null },
    ],
    CBOE,
    { date: null, through: '2026-11-28' },
    new Set(),
  ),
  planFile: PLAN_FILE,
  applied: null,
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
  runBackfill.mockReset().mockResolvedValue(DRY_RESULT);
  runUndo.mockReset();
  runVerify.mockReset();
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
  process.argv = ['node', 'backfill-vix3m-close.ts', ...args];
  await import('../backfill-vix3m-close.js');
  await vi.waitFor(() => expect(process.exitCode).not.toBeUndefined());
  const code = process.exitCode;
  process.exitCode = undefined;
  return code;
}

const printed = (spy: MockInstance<typeof console.log>): string =>
  spy.mock.calls.map((call) => String(call[0])).join('\n');

describe('backfill-vix3m-close CLI', () => {
  // Each case imports the CLI afresh. The db.js stub above keeps the Sentry
  // client out of every fresh import, so the number of cases adds no process
  // 'beforeExit' listeners.

  it('is a dry run: forwards the scope and the folders, prints the database name before the report, the dates to fill and the plan file, never a credential', async () => {
    expect(
      await runCli(
        '--through',
        '2026-11-28',
        '--date',
        '2026-11-24',
        '--backup-dir',
        'out',
        '--env-file',
        'other/.env.local',
      ),
    ).toBe(0);

    expect(runBackfill).toHaveBeenCalledTimes(1);
    expect(runBackfill).toHaveBeenCalledWith({
      date: '2026-11-24',
      through: '2026-11-28',
      apply: false,
      planFile: null,
      all: false,
      backupDir: 'out',
    });
    expect(runUndo).not.toHaveBeenCalled();
    expect(runVerify).not.toHaveBeenCalled();
    expect(resolveEnvFile).toHaveBeenCalledWith('other/.env.local', '.');
    expect(config).toHaveBeenCalledWith({
      path: '/resolved/.env.local',
      quiet: true,
    });
    const out = printed(log);
    // The name the run returned, once, before the report; not the URL's.
    expect(out).toContain(`Database: ${DATABASE}`);
    expect(out.indexOf('Database:')).toBeLessThan(out.indexOf('Scope:'));
    expect(out).toContain(
      '2026-11-24  VIX3M 25.47  (outcomes vix_close 26.36)',
    );
    expect(out).toContain(
      '2026-11-25  VIX3M 26.29  (outcomes vix_close 28.29)',
    );
    expect(out).toContain(`Plan file: ${PLAN_FILE}`);
    expect(out).not.toContain('s3cret');
    expect(out).not.toContain('owner');
    expect(error).not.toHaveBeenCalled();
    // process.exit would cut a piped stdout short on Windows.
    expect(exit).not.toHaveBeenCalled();
  });

  it('applies the reviewed plan with --apply --plan --all: the plan names its own scope, so none is passed; prints the apply report and the undo file', async () => {
    runBackfill.mockResolvedValue({
      ...DRY_RESULT,
      apply: true,
      applied: {
        undoFile: UNDO_FILE,
        planned: 2,
        written: 2,
        changedSinceRead: [],
      },
    });

    expect(await runCli('--apply', '--plan', PLAN_FILE, '--all')).toBe(0);

    expect(runBackfill).toHaveBeenCalledWith({
      date: null,
      through: null,
      apply: true,
      planFile: PLAN_FILE,
      all: true,
      backupDir: BACKUP_DIR,
    });
    const out = printed(log);
    expect(out).toContain('Wrote 2 of 2 planned writes.');
    expect(out).toContain(`Undo file: ${UNDO_FILE}`);
    expect(out).not.toContain('s3cret');
  });

  it('exits 1, naming the dates, when an apply wrote fewer than it planned', async () => {
    runBackfill.mockResolvedValue({
      ...DRY_RESULT,
      apply: true,
      applied: {
        undoFile: UNDO_FILE,
        planned: 2,
        written: 1,
        changedSinceRead: ['2026-11-25'],
      },
    });

    expect(await runCli('--apply', '--plan', PLAN_FILE, '--all')).toBe(1);

    expect(printed(log)).toContain(
      'Changed since the read, not written (1): 2026-11-25',
    );
    expect(error).not.toHaveBeenCalled();
  });

  it('exits 1 on a dry run whose plan holds a close the backfill did not make, and prints it', async () => {
    runBackfill.mockResolvedValue({
      ...DRY_RESULT,
      plan: planBackfill(
        [{ date: '2026-11-25', vix_close: '28.29', vix3m_close: '30.00' }],
        CBOE,
        { date: null, through: '2026-11-28' },
        new Set(),
      ),
    });

    expect(await runCli('--through', '2026-11-28')).toBe(1);

    const out = printed(log);
    expect(out).toContain('REFUSED: 1 non-NULL vix3m_close values');
    expect(out).toContain('2026-11-25: stored 30.00');
  });

  it('undoes a backfill instead of planning one; exits 1 when it restored fewer than the file holds', async () => {
    const undone: UndoResult = {
      apply: true,
      rows: 4,
      restored: 3,
      changedSince: ['2026-11-25'],
      database: DATABASE,
    };
    runUndo.mockResolvedValue(undone);

    expect(await runCli('--undo-file', UNDO_FILE, '--apply')).toBe(1);

    expect(runUndo).toHaveBeenCalledWith({ file: UNDO_FILE, apply: true });
    expect(runBackfill).not.toHaveBeenCalled();
    const out = printed(log);
    expect(out).toContain('Restored 3 of 4 writes.');
    expect(out).toContain('2026-11-25');
    expect(out).toContain(`Database: ${DATABASE}`);
  });

  it('verifies the live closes read-only; exits 1 on a mismatch', async () => {
    const verified: VerifyResult = {
      from: '2026-12-03',
      database: DATABASE,
      compared: 2,
      matched: 1,
      mismatches: [{ date: '2026-12-04', stored: '25.47', cboe: '26.29' }],
      nulls: [],
      unverified: [],
    };
    runVerify.mockResolvedValue(verified);

    expect(await runCli('--verify-from', '2026-12-03')).toBe(1);

    expect(runVerify).toHaveBeenCalledWith({ from: '2026-12-03' });
    expect(runBackfill).not.toHaveBeenCalled();
    expect(runUndo).not.toHaveBeenCalled();
    const out = printed(log);
    expect(out).toContain(`Database: ${DATABASE}`);
    expect(out).toContain('2026-12-04: stored 25.47, Cboe 26.29');
  });

  it('prints the usage for --help, and exits 0 without loading env or running', async () => {
    expect(await runCli('--help')).toBe(0);

    const out = printed(log);
    expect(out).toContain('Usage: npx tsx scripts/backfill-vix3m-close.ts');
    expect(out).toContain('--through <D>');
    expect(resolveEnvFile).not.toHaveBeenCalled();
    expect(config).not.toHaveBeenCalled();
    expect(runBackfill).not.toHaveBeenCalled();
  });

  it('rejects a run with no --through: exit 1 before loading any env or touching the database', async () => {
    expect(await runCli()).toBe(1);

    expect(printed(error)).toMatch(/--through <date> is required/);
    expect(config).not.toHaveBeenCalled();
    expect(runBackfill).not.toHaveBeenCalled();
    expect(runUndo).not.toHaveBeenCalled();
    expect(runVerify).not.toHaveBeenCalled();
  });

  it('exits 1 with the run’s message, and no report, when the run fails', async () => {
    runBackfill.mockRejectedValue(
      new Error('Cboe VIX3M download failed: HTTP 503. Nothing was written.'),
    );

    expect(await runCli('--through', '2026-11-28')).toBe(1);

    expect(printed(error)).toContain('Cboe VIX3M download failed: HTTP 503');
    expect(printed(log)).not.toContain('Planned');
    // No query succeeded, so no database is named from DATABASE_URL: the
    // error message is all there is.
    expect(printed(log)).not.toContain('Database');
    expect(exit).not.toHaveBeenCalled();
  });
});
