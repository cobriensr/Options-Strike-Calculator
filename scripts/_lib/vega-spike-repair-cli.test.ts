// @vitest-environment node

/**
 * The thin CLI, scripts/repair-vega-spikes.ts: it runs `main()` on import, so
 * each case sets argv, imports it fresh and waits for the exit code it sets on
 * `process.exitCode`. The CLI never calls `process.exit`, so stdout is flushed
 * before the process ends, which a pipe on Windows needs. The module
 * boundaries are mocked with `vi.mock` (dotenv, the env-file lookup, the four
 * runs and the DB client the library imports), so no env file is read and no
 * database is reached. The real `parseArgs`, `USAGE`, the reports and the exit
 * codes run. The guard and failure cases give the runs back their real bodies,
 * with a faked `Date`. The SQL behaviour is in vega-spike-repair-pglite.test.ts.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
  type MockInstance,
} from 'vitest';

const { config, resolveEnvFile, runs, sql } = vi.hoisted(() => ({
  config: vi.fn(),
  resolveEnvFile: vi.fn(),
  runs: {
    runDryRun: vi.fn(),
    runApply: vi.fn(),
    runUndo: vi.fn(),
    runCheck: vi.fn(),
  },
  sql: { query: vi.fn(), transaction: vi.fn() },
}));

vi.mock('dotenv', () => ({ config }));
vi.mock('./anchor-backfill.js', () => ({ resolveEnvFile }));
vi.mock('../../api/_lib/db.js', () => ({
  getDb: vi.fn(() => sql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));
vi.mock('./vega-spike-repair.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./vega-spike-repair.js')>()),
  ...runs,
}));

import type {
  ApplyResult,
  CheckResult,
  DryRunResult,
  UndoResult,
} from './vega-spike-repair.js';

const DATABASE = 'ep-test-1.neon.tech/db';
const URL = 'postgres://owner:s3cret@ep-test-1.neon.tech/db';
const PLAN_FILE = 'docs/tmp/vega-spike-repair/plan.json';
const BACKUP_FILE = 'docs/tmp/vega-spike-repair/backup.json';

const DRY_RESULT: DryRunResult = {
  database: DATABASE,
  planFile: `/abs/${PLAN_FILE}`,
  plan: {
    note: 'n',
    createdAt: '2026-12-31T22:00:00.000Z',
    database: DATABASE,
    first: '2026-04-29',
    last: '2026-12-30',
    totals: { kept: 19, corrected: 0, dropped: 7, added: 139, pairs: 12 },
    leftAlone: [],
    days: [],
  },
  lackingReturns: 4,
};

const APPLY_RESULT: ApplyResult = {
  database: DATABASE,
  backupFile: `/abs/${BACKUP_FILE}`,
  changed: ['2026-05-01'],
  passedOver: [],
  counts: { deleted: 1, inserted: 2, corrected: 3 },
  returns: { filled: 2, changed: [], empty: [], failed: [] },
};

const CHECK_CLEAN: CheckResult = {
  database: DATABASE,
  sessions: 169,
  failures: [],
  empty: [],
  leftAlone: [],
};

const UNDO_RESULT: UndoResult = {
  database: DATABASE,
  apply: true,
  rows: 26,
  deleted: 158,
  restored: 26,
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
  sql.query.mockReset().mockRejectedValue(new Error('fetch failed'));
  sql.transaction.mockReset().mockRejectedValue(new Error('fetch failed'));
  process.env.DATABASE_URL = URL;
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
  process.argv = ['node', 'repair-vega-spikes.ts', ...args];
  await import('../repair-vega-spikes.js');
  await vi.waitFor(() => expect(process.exitCode).not.toBeUndefined());
  const code = process.exitCode;
  process.exitCode = undefined;
  return code;
}

const printed = (spy: MockInstance<typeof console.log>): string =>
  spy.mock.calls.map((call) => String(call[0])).join('\n');

/** The library as written, loaded once (a load is a whole module graph). */
let actual: typeof import('./vega-spike-repair.js');
let dir: string;

beforeAll(async () => {
  actual = await vi.importActual('./vega-spike-repair.js');
  dir = mkdtempSync(join(tmpdir(), 'vega-spike-repair-cli-'));
}, 60_000);

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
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

describe('repair-vega-spikes CLI', () => {
  it('is a dry run with --plan-out: names the database, then the report, never a credential', async () => {
    expect(
      await runCli('--plan-out', PLAN_FILE, '--env-file', 'other/.env.local'),
    ).toBe(0);

    expect(runs.runDryRun).toHaveBeenCalledWith({ planOut: PLAN_FILE });
    expect(resolveEnvFile).toHaveBeenCalledWith('other/.env.local', '.');
    expect(config).toHaveBeenCalledWith({
      path: '/resolved/.env.local',
      quiet: true,
    });
    const out = printed(log);
    expect(out).toContain(`Database: ${DATABASE}`);
    expect(out.indexOf('Database:')).toBeLessThan(out.indexOf('Would rebuild'));
    expect(out).toContain(
      'keep 19 rows (0 of them change only their pair mark, the amber ring on the panel), correct 0, drop 7, add 139',
    );
    expect(out).toContain('lacks at least one: 4 stored rows that stay');
    expect(out).toContain(`Plan file: /abs/${PLAN_FILE}`);
    expect(out).not.toContain('s3cret');
    expect(out).not.toContain('owner');
    expect(error).not.toHaveBeenCalled();
    // process.exit would cut a piped stdout short on Windows.
    expect(exit).not.toHaveBeenCalled();
  });

  it('applies the plan with --apply --plan --backup-out, and exits 1 when a row’s returns failed', async () => {
    const args = ['--apply', '--plan', PLAN_FILE, '--backup-out', BACKUP_FILE];

    expect(await runCli(...args)).toBe(0);
    expect(runs.runApply).toHaveBeenCalledWith({
      planFile: PLAN_FILE,
      backupOut: BACKUP_FILE,
    });
    expect(runs.runDryRun).not.toHaveBeenCalled();
    expect(printed(log)).toContain(`/abs/${BACKUP_FILE}`);

    log.mockClear();
    runs.runApply.mockResolvedValue({
      ...APPLY_RESULT,
      returns: {
        filled: 1,
        changed: [],
        empty: [],
        failed: [{ row: 'SPY 2026-05-01 09:30 CT', why: 'boom' }],
      },
    });
    expect(await runCli(...args)).toBe(1);
    expect(printed(log)).toContain('SPY 2026-05-01 09:30 CT: boom');
  });

  it('checks with --check, and exits 1, listing each failure', async () => {
    expect(await runCli('--check')).toBe(0);
    expect(runs.runCheck).toHaveBeenCalledWith();

    log.mockClear();
    runs.runCheck.mockResolvedValue({
      ...CHECK_CLEAN,
      failures: ['missing: SPY 2026-05-01 09:30 CT, which the rule finds'],
    });
    expect(await runCli('--check')).toBe(1);
    expect(printed(log)).toContain('  missing: SPY 2026-05-01 09:30 CT');
  });

  it('undoes with --undo-file: a count without --apply, the writes with it', async () => {
    runs.runUndo.mockResolvedValue({
      ...UNDO_RESULT,
      apply: false,
      restored: 0,
    });
    expect(await runCli('--undo-file', BACKUP_FILE)).toBe(0);
    expect(runs.runUndo).toHaveBeenLastCalledWith({
      file: BACKUP_FILE,
      apply: false,
    });
    expect(printed(log)).toContain('would delete the 158 rows');

    log.mockClear();
    runs.runUndo.mockResolvedValue(UNDO_RESULT);
    expect(await runCli('--undo-file', BACKUP_FILE, '--apply')).toBe(0);
    expect(runs.runUndo).toHaveBeenLastCalledWith({
      file: BACKUP_FILE,
      apply: true,
    });
    expect(printed(log)).toContain(`Database: ${DATABASE}`);
  });

  it('prints the usage with --help, and reads no env file', async () => {
    expect(await runCli('--help')).toBe(0);

    expect(printed(log)).toContain('Usage:');
    expect(config).not.toHaveBeenCalled();
    for (const run of Object.values(runs)) expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ['--apply without --backup-out', ['--apply', '--plan', PLAN_FILE]],
    ['--apply without --plan', ['--apply', '--backup-out', BACKUP_FILE]],
    ['a dry run without --plan-out', []],
    ['--plan without --apply', ['--plan', PLAN_FILE, '--plan-out', PLAN_FILE]],
    ['--check with --apply', ['--check', '--apply']],
    ['--check with --undo-file', ['--check', '--undo-file', BACKUP_FILE]],
    ['--plan-out with --undo-file', ['--undo-file', 'b', '--plan-out', 'p']],
    ['an unknown flag', ['--allow-night', '--check']],
    ['a flag with no value', ['--plan-out', '--check']],
  ])(
    'rejects %s with exit 1 before loading any env or touching the database',
    async (_name, args) => {
      expect(await runCli(...args)).toBe(1);

      expect(printed(error)).not.toBe('');
      expect(config).not.toHaveBeenCalled();
      for (const run of Object.values(runs)) expect(run).not.toHaveBeenCalled();
    },
  );

  it('exits 1 when there is no env file', async () => {
    resolveEnvFile.mockImplementation(() => {
      throw new Error('no .env.local found; pass --env-file');
    });

    expect(await runCli('--check')).toBe(1);

    expect(printed(error)).toContain('no .env.local found');
    expect(runs.runCheck).not.toHaveBeenCalled();
  });

  it('refuses 10:00 CT on a weekday with exit 1 and no report, before the database', async () => {
    realRunsAt('2026-12-31T16:00:00Z');

    expect(await runCli('--check')).toBe(1);

    expect(printed(error)).toContain(
      'Refusing to run 08:15–15:30 CT on a weekday',
    );
    expect(printed(log)).toBe('');
    expect(sql.query).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it('refuses 22:00 CT with exit 1, before the database', async () => {
    realRunsAt('2027-01-01T04:00:00Z');

    expect(await runCli('--plan-out', join(dir, 'p.json'))).toBe(1);

    expect(printed(error)).toContain('between 18:00 and 05:00 CT');
    expect(sql.query).not.toHaveBeenCalled();
  });

  /** Every mode that opens the database, over a plan and a backup on disk. */
  function everyMode(): string[][] {
    const backup = join(dir, 'backup.json');
    const plan = join(dir, 'plan.json');
    writeFileSync(
      plan,
      JSON.stringify({ ...DRY_RESULT.plan, database: DATABASE }),
    );
    writeFileSync(
      backup,
      JSON.stringify({
        note: 'n',
        database: DATABASE,
        first: '2026-04-29',
        last: '2026-12-30',
        total: 0,
        rows: [],
      }),
    );
    return [
      ['--plan-out', join(dir, 'new-plan.json')],
      ['--check'],
      ['--apply', '--plan', plan, '--backup-out', join(dir, 'new-backup.json')],
      ['--undo-file', backup, '--apply'],
    ];
  }

  it('prints no part of a DATABASE_URL that does not parse as written, and asks the database nothing', async () => {
    realRunsAt('2026-12-31T22:00:00Z');
    // The slash ends the userinfo early: the parser reads the user as the host.
    process.env.DATABASE_URL =
      'postgres://owner:s3cret/34@ep-leak-9.neon.tech/db';

    for (const args of everyMode()) {
      error.mockClear();
      log.mockClear();
      expect(await runCli(...args)).toBe(1);
      const out = `${printed(log)}\n${printed(error)}`;
      expect(out).toContain('DATABASE_URL');
      expect(out).not.toMatch(/s3cret|owner|ep-leak/);
    }
    expect(sql.query).not.toHaveBeenCalled();
  });

  it('prints no part of DATABASE_URL when a run fails', async () => {
    realRunsAt('2026-12-31T22:00:00Z');

    for (const args of everyMode()) {
      error.mockClear();
      log.mockClear();
      expect(await runCli(...args)).toBe(1);
      const out = `${printed(log)}\n${printed(error)}`;
      expect(out).toContain('fetch failed');
      expect(out).not.toMatch(/s3cret|owner|ep-test|neon\.tech/);
    }
  });
});
