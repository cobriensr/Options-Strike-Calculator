// @vitest-environment node

/**
 * The thin CLI, scripts/index-candle-history.ts: it runs on import, so each
 * case sets argv, imports it fresh and waits for the exit code it sets on
 * `process.exitCode`. The CLI never calls `process.exit`, so stdout is flushed
 * before the process ends, which a pipe on Windows needs. The module boundaries
 * are mocked with `vi.mock` (the Neon driver, the library's `runUndo`,
 * `changedDays` and `historyBackupDir`, and the retry wrapper the library
 * imports), so no database is reached and git is not run (`historyBackupDir`
 * is replaced). The real `parseHistoryArgs`, `USAGE` and `changedDaysLines`
 * run. The backup, the undo and the guards are in index-candle-history.test.ts.
 *
 * It is in SCRIPTS_SPAWN_TEST_FILES though it runs no child: it loads the CLI
 * with import(), and the library behind it names git's runner, which the guard
 * in spawn-test-group.test.mjs cannot tell from a load that runs it.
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

const { neon, runUndo, changedDays } = vi.hoisted(() => ({
  neon: vi.fn(),
  runUndo: vi.fn(),
  changedDays: vi.fn(),
}));

vi.mock('@neondatabase/serverless', () => ({ neon }));
// The library imports the retry wrapper, which imports Sentry and Redis
// clients; the stub keeps them out of every fresh import.
vi.mock('../../api/_lib/db.js', () => ({
  getDb: vi.fn(),
  withDbRetry: vi.fn(),
}));
vi.mock('./index-candle-history.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./index-candle-history.js')>()),
  runUndo,
  changedDays,
  historyBackupDir: () => '/main/docs/tmp/spx-candle-repair/history',
}));

const DATABASE_URL = 'postgres://owner:s3cret@ep-test-1.neon.tech/db';
const SQL_HANDLE = Symbol('sql');

const originalArgv = process.argv;
const originalEnv = { ...process.env };

let log: MockInstance<typeof console.log>;
let error: MockInstance<typeof console.error>;
let exit: MockInstance<typeof process.exit>;

beforeEach(() => {
  neon.mockReset().mockReturnValue(SQL_HANDLE);
  runUndo.mockReset().mockResolvedValue({
    exitCode: 0,
    lines: ['SPX 2026-11-12: undo of a committed h1 run'],
  });
  changedDays.mockReset().mockResolvedValue({
    days: new Map([
      ['NDX', new Map([['2026-11-12', ['h1']]])],
      ['SPX', new Map([['2026-11-12', ['h1', 'h4']]])],
    ]),
    uncommitted: [],
  });
  process.env.DATABASE_URL = DATABASE_URL;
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
  process.argv = ['node', 'index-candle-history.ts', ...args];
  await import('../index-candle-history.js');
  await vi.waitFor(() => expect(process.exitCode).not.toBeUndefined());
  const code = process.exitCode;
  process.exitCode = undefined;
  return code;
}

const printed = (spy: MockInstance<typeof console.log>): string =>
  spy.mock.calls.map((call) => String(call[0])).join('\n');

describe('index-candle-history CLI', () => {
  it('exits 2 with the usage on stderr for no command or a bad flag, and runs nothing', async () => {
    expect(await runCli()).toBe(2);
    expect(await runCli('undo', 'a.manifest.json', '--force')).toBe(2);

    const err = error.mock.calls.map((c) => String(c[0])).join('\n');
    expect(err).toContain('a command is required');
    expect(err).toContain('unknown flag "--force"');
    expect(err).toContain('Usage: node --import tsx');
    // The usage states the order the undo enforces.
    expect(err).toMatch(/Undo newest first/);
    expect(err).toMatch(/refuses\s+\(exit 3\)/);
    // And that an undone run is not undone twice.
    expect(err).toMatch(/already undone is not undone again/);
    expect(runUndo).not.toHaveBeenCalled();
    expect(neon).not.toHaveBeenCalled();
  });

  it('runs undo as a dry run by default: opens the database, passes the manifest, prints the report, never the password, and sets exitCode instead of calling process.exit', async () => {
    runUndo.mockResolvedValue({
      exitCode: 0,
      lines: [`SPX 2026-11-12: undo (${DATABASE_URL})`],
    });

    expect(await runCli('undo', 'a.manifest.json')).toBe(0);

    expect(neon).toHaveBeenCalledWith(DATABASE_URL);
    expect(runUndo).toHaveBeenCalledWith(SQL_HANDLE, 'a.manifest.json', {
      apply: false,
    });
    expect(printed(log)).toContain('SPX 2026-11-12: undo (');
    expect(printed(log)).not.toContain('s3cret');
    expect(error).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it('passes --apply, and ends with the guard code and the refusal on stderr when the guard refuses', async () => {
    runUndo.mockResolvedValue({
      exitCode: 3,
      lines: ['Refusing 2026-12-09: on or after the switch floor 2026-12-09.'],
    });

    expect(await runCli('undo', 'a.manifest.json', '--apply')).toBe(3);

    expect(runUndo).toHaveBeenCalledWith(SQL_HANDLE, 'a.manifest.json', {
      apply: true,
    });
    expect(error).toHaveBeenCalledWith(expect.stringContaining('Refusing'));
    expect(log).not.toHaveBeenCalled();
  });

  it('exits 1 without a database url for undo, naming the variable, and runs nothing', async () => {
    delete process.env.DATABASE_URL;

    expect(await runCli('undo', 'a.manifest.json')).toBe(1);

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('Missing DATABASE_URL'),
    );
    expect(neon).not.toHaveBeenCalled();
    expect(runUndo).not.toHaveBeenCalled();
  });

  it('exits 1 with "undo aborted" and the reason, never the password, when the undo throws', async () => {
    runUndo.mockRejectedValue(
      new Error(`undo does not know the manifest kind "h9" at ${DATABASE_URL}`),
    );

    expect(await runCli('undo', 'a.manifest.json', '--apply')).toBe(1);

    const err = error.mock.calls.map((c) => String(c[0])).join('\n');
    expect(err).toContain('undo aborted: undo does not know the manifest kind');
    expect(err).not.toContain('s3cret');
  });

  it('lists the changed days from the history folder, every price kind by default, with no database', async () => {
    delete process.env.DATABASE_URL;

    expect(await runCli('changed-days')).toBe(0);

    expect(changedDays).toHaveBeenCalledWith(
      '/main/docs/tmp/spx-candle-repair/history',
      ['h1', 'h2', 'h4', 'h5'],
    );
    expect(printed(log)).toBe(
      ['NDX 2026-11-12 h1', 'SPX 2026-11-12 h1,h4'].join('\n'),
    );
    expect(neon).not.toHaveBeenCalled();
  });

  it('keeps the kinds and the symbol asked for', async () => {
    expect(
      await runCli('changed-days', '--kinds', 'h4', '--symbol', 'SPX'),
    ).toBe(0);

    expect(changedDays).toHaveBeenCalledWith(expect.any(String), ['h4']);
    expect(printed(log)).toBe('SPX 2026-11-12 h1,h4');
  });

  it('ends the list with a note naming the manifests that never committed, for the symbol asked for', async () => {
    changedDays.mockResolvedValue({
      days: new Map([['SPX', new Map([['2026-11-12', ['h1']]])]]),
      uncommitted: [
        {
          file: '/h/a.manifest.json',
          symbol: 'SPX',
          date: '2026-11-14',
          kind: 'h1',
        },
        {
          file: '/h/b.manifest.json',
          symbol: 'NDX',
          date: '2026-11-14',
          kind: 'h1',
        },
      ],
    });

    expect(await runCli('changed-days', '--symbol', 'SPX')).toBe(0);

    expect(printed(log)).toBe(
      [
        'SPX 2026-11-12 h1',
        'NOTE: 1 uncommitted manifest(s): /h/a.manifest.json',
      ].join('\n'),
    );
  });

  it('exits 1 with "changed-days aborted" when a manifest cannot be read', async () => {
    changedDays.mockRejectedValue(
      new Error('x.manifest.json is not valid JSON'),
    );

    expect(await runCli('changed-days')).toBe(1);

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('changed-days aborted: x.manifest.json'),
    );
  });
});
