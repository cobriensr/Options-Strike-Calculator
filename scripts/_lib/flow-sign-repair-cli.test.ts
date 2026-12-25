// @vitest-environment node

/**
 * The thin CLI, scripts/repair-flow-sign.ts: it runs `main()` on import, so
 * each case sets argv, imports it fresh and waits for the exit code it sets on
 * `process.exitCode`. The CLI never calls `process.exit`, so stdout is flushed
 * before the process ends, which a pipe on Windows needs. The first import
 * transforms the CLI's whole module graph, which takes 15 s or more on a busy
 * machine, so `beforeAll` pays that once (`warmCliImport`) and each case then
 * imports in milliseconds. The module boundaries are mocked with `vi.mock`
 * (dotenv, the env-file lookup, `runRepair` and `runUndo`, and the DB client
 * the library imports), so no env file is read and no database is reached. The
 * real `parseArgs`, `USAGE`, the reports and the exit codes run. The pure and
 * SQL behaviour is in flow-sign-repair.test.ts and
 * flow-sign-repair-pglite.test.ts.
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

import { warmCliImport } from './cli-warm-import.js';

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
vi.mock('./flow-sign-repair.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./flow-sign-repair.js')>()),
  runRepair,
  runUndo,
}));

import type { RunResult, UndoResult, Values } from './flow-sign-repair.js';

const BACKUP_DIR = 'docs/tmp/flow-sign-repair';
const PLAN_FILE = `${BACKUP_DIR}/dry-run-all-x.json`;
const BACKUP_FILE = `${BACKUP_DIR}/backup-all-x.json`;
// What the library names, after its first query succeeded. The CLI prints it
// as it comes and never derives one from DATABASE_URL itself.
const DATABASE = 'ep-test-1.neon.tech/db';

const TRAINING_BEFORE: Values = {
  flow_agreement_t1: '5',
  flow_agreement_t2: '5',
  etf_tide_divergence_t1: 'false',
  etf_tide_divergence_t2: 'false',
};

const DRY_RESULT: RunResult = {
  apply: false,
  plan: {
    includeDrift: false,
    dates: [
      {
        date: '2026-12-01',
        pin: 'ab'.repeat(16),
        stored: { training: TRAINING_BEFORE, label: null },
        columns: [
          {
            table: 'training_features',
            column: 'flow_agreement_t1',
            kind: 'sign-rule',
            reason: null,
            stored: '5',
            oldRule: '5',
            newRule: '3',
            written: true,
          },
        ],
        moves: [
          {
            table: 'training_features',
            date: '2026-12-01',
            pin: 'ab'.repeat(16),
            before: TRAINING_BEFORE,
            after: { ...TRAINING_BEFORE, flow_agreement_t1: '3' },
          },
        ],
      },
    ],
  },
  scope: { date: null, since: null, until: '2026-12-11' },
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

// The first import of the CLI transforms its module graph (15 to 19 s under
// load); pay that here, under this hook's timeout, not in the first test's 15 s.
beforeAll(() => warmCliImport(() => import('../repair-flow-sign.js')), 120_000);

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
  process.argv = ['node', 'repair-flow-sign.ts', ...args];
  await import('../repair-flow-sign.js');
  await vi.waitFor(() => expect(process.exitCode).not.toBeUndefined());
  const code = process.exitCode;
  process.exitCode = undefined;
  return code;
}

const printed = (spy: MockInstance<typeof console.log>): string =>
  spy.mock.calls.map((call) => String(call[0])).join('\n');

describe('repair-flow-sign CLI', () => {
  // Each case imports the CLI afresh, and the warm-up in `beforeAll` imports it
  // once more. Keep this file to 10 CLI imports or fewer in all (now 9 `runCli`
  // calls in 8 cases, and the warm-up): past 10 fresh imports in one file Node
  // warns about a listener leak.

  it('is a dry run with only --until: prints the database name and the report, never a credential', async () => {
    expect(await runCli('--until', '2026-12-11')).toBe(0);

    expect(runRepair).toHaveBeenCalledTimes(1);
    // No --allow-night: the overnight guard stays on.
    expect(runRepair).toHaveBeenCalledWith({
      date: null,
      since: null,
      until: '2026-12-11',
      includeDrift: false,
      apply: false,
      planFile: null,
      all: false,
      backupDir: BACKUP_DIR,
      allowNight: false,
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
    expect(out).toContain('Scope: first..2026-12-11, drift held');
    expect(out).toContain(
      'Planned: 1 rows to write (1 training_features, 0 day_labels)',
    );
    expect(out).toContain('  2026-12-01  flow_agreement_t1: 5 -> 3');
    expect(out).toContain(`Plan file: ${PLAN_FILE}`);
    expect(out).not.toContain('s3cret');
    expect(out).not.toContain('owner');
    expect(out).not.toContain('uw-secret-key');
    expect(error).not.toHaveBeenCalled();
    // process.exit would cut a piped stdout short on Windows.
    expect(exit).not.toHaveBeenCalled();
  });

  it('forwards --date, --include-drift, --backup-dir, --allow-night and --env-file, and --since with --until', async () => {
    expect(
      await runCli(
        '--since',
        '2026-11-01',
        '--until',
        '2026-11-30',
        '--include-drift',
        '--backup-dir',
        'out',
        '--allow-night',
        '--env-file',
        'other/.env.local',
      ),
    ).toBe(0);

    expect(runRepair).toHaveBeenCalledWith(
      expect.objectContaining({
        since: '2026-11-01',
        until: '2026-11-30',
        includeDrift: true,
        backupDir: 'out',
        allowNight: true,
      }),
    );
    expect(resolveEnvFile).toHaveBeenCalledWith('other/.env.local', '.');

    // One date needs no --until: it is the one-date-first run.
    expect(await runCli('--date', '2026-12-01')).toBe(0);
    expect(runRepair).toHaveBeenLastCalledWith(
      expect.objectContaining({
        date: '2026-12-01',
        until: null,
        allowNight: false,
      }),
    );
  });

  it('applies the reviewed plan with --apply --plan --all, passing the confirmation on: prints the apply report and the backup file', async () => {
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

    expect(
      await runCli('--apply', '--plan', PLAN_FILE, '--all', '--allow-night'),
    ).toBe(0);

    // The dry run above pins the default, `all: false`. The plan carries the
    // scope and the choice on drift, so the CLI forwards none of them. The
    // overnight override is the run's own choice, so it is forwarded.
    expect(runRepair).toHaveBeenCalledWith({
      date: null,
      since: null,
      until: null,
      includeDrift: false,
      apply: true,
      planFile: PLAN_FILE,
      all: true,
      backupDir: BACKUP_DIR,
      allowNight: true,
    });
    const out = printed(log);
    expect(out).toContain('Wrote 1 of 1 planned rows.');
    expect(out).toContain(`Backup: ${BACKUP_FILE}`);
    expect(out).not.toContain('s3cret');
  });

  it('exits 1, naming the rows, when an apply wrote fewer rows than it planned', async () => {
    runRepair.mockResolvedValue({
      ...DRY_RESULT,
      apply: true,
      backupFile: BACKUP_FILE,
      applied: {
        backupFile: BACKUP_FILE,
        planned: 1,
        written: 0,
        changedSinceRead: [{ table: 'training_features', date: '2026-12-01' }],
      },
    });

    expect(await runCli('--apply', '--plan', PLAN_FILE)).toBe(1);

    expect(printed(log)).toContain(
      'Changed since the read, not written (1): training_features 2026-12-01',
    );
    expect(error).not.toHaveBeenCalled();
  });

  it('restores from a backup instead of repairing, forwarding --allow-night (the owner-approved overnight run of a restore); exits 1 when it restored fewer rows than the file holds', async () => {
    runUndo.mockResolvedValue({
      ...UNDO_RESULT,
      restored: 3,
      changedSince: [{ table: 'day_labels', date: '2026-12-01' }],
    });

    expect(
      await runCli('--undo-file', BACKUP_FILE, '--apply', '--allow-night'),
    ).toBe(1);

    expect(runUndo).toHaveBeenCalledWith({
      file: BACKUP_FILE,
      apply: true,
      allowNight: true,
    });
    expect(runRepair).not.toHaveBeenCalled();
    const out = printed(log);
    expect(out).toContain('Restored 3 of 4 rows.');
    expect(out).toContain('day_labels 2026-12-01');
    expect(out).toContain(`Database: ${DATABASE}`);
  });

  it('prints the usage for --help, and exits 0 without loading env or running', async () => {
    expect(await runCli('--help')).toBe(0);

    const out = printed(log);
    expect(out).toContain('Usage: npx tsx scripts/repair-flow-sign.ts');
    expect(out).toContain('never calls UW');
    expect(resolveEnvFile).not.toHaveBeenCalled();
    expect(config).not.toHaveBeenCalled();
    expect(runRepair).not.toHaveBeenCalled();
    expect(runUndo).not.toHaveBeenCalled();
  });

  // One bad combination is enough here, to show the CLI exits 1 before it loads
  // an env file. Which combinations are bad is parseArgs's, in
  // flow-sign-repair.test.ts (`--include-drift` with `--plan` is there too).
  it('rejects a dry run with no --until: exit 1 before loading any env or touching the database', async () => {
    expect(await runCli()).toBe(1);

    expect(printed(error)).toMatch(/needs --until/);
    expect(config).not.toHaveBeenCalled();
    expect(runRepair).not.toHaveBeenCalled();
    expect(runUndo).not.toHaveBeenCalled();
  });

  it('exits 1 with the run’s message, and no report, when the run fails', async () => {
    runRepair.mockRejectedValue(
      new Error(
        'A fresh plan is not the plan in p.json. Nothing was written.\n  training_features 2026-12-01: the stored values changed since the dry run',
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
