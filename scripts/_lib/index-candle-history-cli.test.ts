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

const {
  neon,
  runUndo,
  changedDays,
  runH1,
  runH2,
  runH2Days,
  runH4,
  runH5,
  runH5Days,
  runClassify,
} = vi.hoisted(() => ({
  neon: vi.fn(),
  runUndo: vi.fn(),
  changedDays: vi.fn(),
  runH1: vi.fn(),
  runH2: vi.fn(),
  runH2Days: vi.fn(),
  runH4: vi.fn(),
  runH5: vi.fn(),
  runH5Days: vi.fn(),
  runClassify: vi.fn(),
}));

vi.mock('@neondatabase/serverless', () => ({ neon }));
// The classification (its rule, its writes and its undo) is in
// index-candle-classify.test.ts; here only what the CLI hands it and prints.
vi.mock('./index-candle-classify.js', () => ({ runClassify }));
// The same for H4, the clip (index-candle-clip.test.ts).
vi.mock('./index-candle-clip.js', () => ({ runH4 }));
// The H1 step (its plan, the Schwab fetch and the writes) is in
// index-candle-h1.test.ts; here only what the CLI hands it and prints.
vi.mock('./index-candle-h1.js', () => ({ runH1 }));
// The same for H2 (index-candle-h2.test.ts) and its listing of days.
vi.mock('./index-candle-h2.js', () => ({ runH2, runH2Days }));
// The same for H5 (etf-candle-refresh.test.ts) and its listing of days.
vi.mock('./etf-candle-refresh.js', () => ({ runH5, runH5Days }));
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
const UW_API_KEY = 'uw-key-0123-4567';
const SQL_HANDLE = Symbol('sql');

/**
 * What a step that reports as it goes does: hands its first `count` lines
 * (all of them by default) to the `emit` it was given, one at a time, then
 * returns every line. A refusal, or a stop after the days that finished, is
 * not emitted: it is in the result alone.
 */
const streams =
  (exitCode: number, lines: string[], count = lines.length) =>
  async (_sql: unknown, options: { emit?: (batch: string[]) => void }) => {
    for (const line of lines.slice(0, count)) options.emit?.([line]);
    return { exitCode, lines };
  };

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
  runH1
    .mockReset()
    .mockImplementation(
      streams(0, ['SPX 2026-11-12 (saved file): would write 390 row(s)']),
    );
  runH2
    .mockReset()
    .mockImplementation(streams(0, ['SPX 2026-09-15: would write 390 row(s)']));
  runH2Days.mockReset().mockResolvedValue({
    exitCode: 0,
    lines: ['SPX: 1 day(s) before 2026-10-12 hold live regular rows'],
  });
  runH4
    .mockReset()
    .mockImplementation(streams(0, ['SPX 2026-09-15: would clip 4 row(s)']));
  runH5
    .mockReset()
    .mockImplementation(
      streams(0, ['SPY 2026-10-13: would write 3 ETF bar(s)']),
    );
  runH5Days.mockReset().mockResolvedValue({
    exitCode: 0,
    lines: ['SPY: 1 day(s) with a bar stored before its minute closed'],
  });
  runClassify
    .mockReset()
    .mockImplementation(streams(0, ['SPX 2026-09-15: would label 5 row(s)']));
  process.env.DATABASE_URL = DATABASE_URL;
  process.env.UW_API_KEY = UW_API_KEY;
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

  it('runs h1 as a dry run for one date: opens the database, hands over the symbol and the day as a one-day range, prints the report', async () => {
    runH1.mockImplementation(
      streams(0, [
        `SPX 2026-11-12 (saved file): would write 390 row(s) (${DATABASE_URL})`,
        'DRY RUN: nothing written. Re-run with --apply to write.',
      ]),
    );

    expect(await runCli('h1', '--symbol', 'SPX', '--date', '2026-11-12')).toBe(
      0,
    );

    expect(neon).toHaveBeenCalledWith(DATABASE_URL);
    expect(runH1).toHaveBeenCalledWith(SQL_HANDLE, {
      symbol: 'SPX',
      from: '2026-11-12',
      to: '2026-11-12',
      apply: false,
      emit: expect.any(Function),
    });
    expect(printed(log)).toContain('would write 390 row(s)');
    expect(printed(log)).not.toContain('s3cret');
    expect(error).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it('passes h1 a --from/--to range and --apply', async () => {
    expect(
      await runCli(
        'h1',
        '--symbol',
        'NDX',
        '--from',
        '2026-10-12',
        '--to',
        '2026-10-16',
        '--apply',
      ),
    ).toBe(0);

    expect(runH1).toHaveBeenCalledWith(SQL_HANDLE, {
      symbol: 'NDX',
      from: '2026-10-12',
      to: '2026-10-16',
      apply: true,
      emit: expect.any(Function),
    });
  });

  it('ends h1 with exit 1 and still prints the per-day report on stdout when a day failed or was incomplete', async () => {
    runH1.mockImplementation(
      streams(1, [
        'SPX 2026-11-12 (saved file): INCOMPLETE, nothing written: 3 minute(s) missing',
        'SPX h1 2026-11-12 to 2026-11-12: 1 day(s): 0 would write, 0 unchanged, 1 incomplete, 0 failed',
      ]),
    );

    expect(await runCli('h1', '--symbol', 'SPX', '--date', '2026-11-12')).toBe(
      1,
    );

    expect(printed(log)).toContain('INCOMPLETE');
    expect(error).not.toHaveBeenCalled();
  });

  it.each([
    [3, 'Refusing 2026-12-09: on or after the switch floor 2026-12-09.'],
    [2, 'H1 starts on 2026-10-12, the first day with Schwab saved bars.'],
  ])(
    'ends h1 with exit %i and the refusal on stderr, nothing on stdout',
    async (exitCode, line) => {
      runH1.mockResolvedValue({ exitCode, lines: [line] });

      expect(
        await runCli(
          'h1',
          '--symbol',
          'SPX',
          '--date',
          '2026-12-09',
          '--apply',
        ),
      ).toBe(exitCode);

      expect(error).toHaveBeenCalledWith(line);
      expect(log).not.toHaveBeenCalled();
    },
  );

  it('exits 2 with the usage for an h1 with no date, and runs nothing', async () => {
    expect(await runCli('h1', '--symbol', 'SPX')).toBe(2);

    const err = error.mock.calls.map((c) => String(c[0])).join('\n');
    expect(err).toContain('h1 needs --date, or --from and --to');
    expect(err).toContain('Usage: node --import tsx');
    expect(neon).not.toHaveBeenCalled();
    expect(runH1).not.toHaveBeenCalled();
  });

  it('exits 1 without a database url for h1, naming the variable, and runs nothing', async () => {
    delete process.env.DATABASE_URL;

    expect(await runCli('h1', '--symbol', 'SPX', '--date', '2026-11-12')).toBe(
      1,
    );

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('Missing DATABASE_URL'),
    );
    expect(neon).not.toHaveBeenCalled();
    expect(runH1).not.toHaveBeenCalled();
  });

  it('exits 1 with "h1 aborted" and the reason, never the password, when the run throws', async () => {
    runH1.mockRejectedValue(
      new Error(`the floor read failed at ${DATABASE_URL}`),
    );

    expect(
      await runCli('h1', '--symbol', 'SPX', '--date', '2026-11-12', '--apply'),
    ).toBe(1);

    const err = error.mock.calls.map((c) => String(c[0])).join('\n');
    expect(err).toContain('h1 aborted: the floor read failed');
    expect(err).not.toContain('s3cret');
  });

  it('runs h2 as a dry run for one date: opens the database, hands over the symbol, the day, the spots folder and the UW key, prints the report without either secret', async () => {
    runH2.mockImplementation(
      streams(0, [
        `SPX 2026-09-15: would write 390 row(s) (${DATABASE_URL}, key ${UW_API_KEY})`,
        'DRY RUN: nothing written. Re-run with --apply to write.',
      ]),
    );

    expect(
      await runCli(
        'h2',
        '--symbol',
        'SPX',
        '--date',
        '2026-09-15',
        '--spots',
        '/data/spots',
      ),
    ).toBe(0);

    expect(neon).toHaveBeenCalledWith(DATABASE_URL);
    expect(runH2).toHaveBeenCalledWith(SQL_HANDLE, {
      symbol: 'SPX',
      date: '2026-09-15',
      spotsDir: '/data/spots',
      apply: false,
      apiKey: UW_API_KEY,
      emit: expect.any(Function),
    });
    expect(printed(log)).toContain('would write 390 row(s)');
    expect(printed(log)).not.toContain('s3cret');
    expect(printed(log)).not.toContain(UW_API_KEY);
    expect(error).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it('passes h2 --all as no date, and --apply', async () => {
    expect(
      await runCli(
        'h2',
        '--symbol',
        'NDX',
        '--all',
        '--spots',
        '/data/spots',
        '--apply',
      ),
    ).toBe(0);

    expect(runH2).toHaveBeenCalledWith(SQL_HANDLE, {
      symbol: 'NDX',
      date: null,
      spotsDir: '/data/spots',
      apply: true,
      apiKey: UW_API_KEY,
      emit: expect.any(Function),
    });
  });

  it('ends h2 with exit 1 and still prints the per-day report on stdout when a day was skipped or failed', async () => {
    runH2.mockImplementation(
      streams(1, [
        'SPX 2026-09-15: SKIPPED, rows left as they are: no price file SPX-2026-09-15-spots.json',
        'SPX h2 2026-09-15 to 2026-09-15: 1 day(s): 0 would write, 0 unchanged, 1 skipped, 0 failed',
      ]),
    );

    expect(
      await runCli(
        'h2',
        '--symbol',
        'SPX',
        '--date',
        '2026-09-15',
        '--spots',
        '/data/spots',
      ),
    ).toBe(1);

    expect(printed(log)).toContain('SKIPPED, rows left as they are');
    expect(error).not.toHaveBeenCalled();
  });

  it.each([
    [3, 'Refusing 2026-12-09: on or after the switch floor 2026-12-09.'],
    [
      2,
      'SPX 2026-10-12 is not a day H2 changes: H2 covers days before 2026-10-12',
    ],
  ])(
    'ends h2 with exit %i and the refusal on stderr, nothing on stdout',
    async (exitCode, line) => {
      runH2.mockResolvedValue({ exitCode, lines: [line] });

      expect(
        await runCli(
          'h2',
          '--symbol',
          'SPX',
          '--date',
          '2026-10-12',
          '--spots',
          '/data/spots',
          '--apply',
        ),
      ).toBe(exitCode);

      expect(error).toHaveBeenCalledWith(line);
      expect(log).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      ['h2', '--symbol', 'SPX', '--spots', '/data/spots'],
      'h2 needs --date, or --all',
    ],
    [['h2', '--symbol', 'SPX', '--all'], 'h2 needs --spots <dir>'],
    [
      ['h2-days', '--spots', '/data/spots'],
      'h2-days needs --symbol SPX or NDX',
    ],
    [
      ['h2-days', '--symbol', 'SPX', '--spots', '/data/spots', '--apply'],
      'h2-days does not take --apply',
    ],
  ])(
    'exits 2 with the usage for %j, and runs nothing',
    async (argv, message) => {
      expect(await runCli(...argv)).toBe(2);

      const err = error.mock.calls.map((c) => String(c[0])).join('\n');
      expect(err).toContain(message);
      expect(err).toContain('Usage: node --import tsx');
      expect(neon).not.toHaveBeenCalled();
      expect(runH2).not.toHaveBeenCalled();
      expect(runH2Days).not.toHaveBeenCalled();
    },
  );

  it('exits 1 without a database url for h2 and h2-days, naming the variable, and runs nothing', async () => {
    delete process.env.DATABASE_URL;

    expect(
      await runCli('h2', '--symbol', 'SPX', '--all', '--spots', '/data/spots'),
    ).toBe(1);
    expect(
      await runCli('h2-days', '--symbol', 'SPX', '--spots', '/data/spots'),
    ).toBe(1);

    expect(error).toHaveBeenCalledTimes(2);
    for (const call of error.mock.calls) {
      expect(String(call[0])).toContain('Missing DATABASE_URL');
    }
    expect(neon).not.toHaveBeenCalled();
    expect(runH2).not.toHaveBeenCalled();
    expect(runH2Days).not.toHaveBeenCalled();
  });

  it('exits 1 without a UW key for h2, naming the variable, and runs nothing; h2-days does not need it', async () => {
    delete process.env.UW_API_KEY;

    expect(
      await runCli('h2', '--symbol', 'SPX', '--all', '--spots', '/data/spots'),
    ).toBe(1);

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('Missing UW_API_KEY'),
    );
    expect(runH2).not.toHaveBeenCalled();

    expect(
      await runCli('h2-days', '--symbol', 'SPX', '--spots', '/data/spots'),
    ).toBe(0);
    expect(runH2Days).toHaveBeenCalledWith(SQL_HANDLE, {
      symbol: 'SPX',
      spotsDir: '/data/spots',
    });
    expect(printed(log)).toContain('hold live regular rows');
  });

  it('exits 1 with "h2 aborted" and the reason, never the password or the UW key, when the run throws', async () => {
    runH2.mockRejectedValue(
      new Error(
        `cannot read the repair manifest folder at ${DATABASE_URL} with ${UW_API_KEY}`,
      ),
    );

    expect(
      await runCli(
        'h2',
        '--symbol',
        'SPX',
        '--all',
        '--spots',
        '/data/spots',
        '--apply',
      ),
    ).toBe(1);

    const err = error.mock.calls.map((c) => String(c[0])).join('\n');
    expect(err).toContain('h2 aborted: cannot read the repair manifest folder');
    expect(err).not.toContain('s3cret');
    expect(err).not.toContain(UW_API_KEY);
  });

  it('runs h4 as a dry run for one date: opens the database, hands over the symbol and the day, prints the report without the password, needs no UW key', async () => {
    delete process.env.UW_API_KEY;
    runH4.mockImplementation(
      streams(0, [
        `SPX 2026-09-15: would clip 4 row(s) (${DATABASE_URL})`,
        'DRY RUN: nothing written. Re-run with --apply to write.',
      ]),
    );

    expect(await runCli('h4', '--symbol', 'SPX', '--date', '2026-09-15')).toBe(
      0,
    );

    expect(neon).toHaveBeenCalledWith(DATABASE_URL);
    expect(runH4).toHaveBeenCalledWith(SQL_HANDLE, {
      symbol: 'SPX',
      date: '2026-09-15',
      apply: false,
      emit: expect.any(Function),
    });
    expect(printed(log)).toContain('would clip 4 row(s)');
    expect(printed(log)).not.toContain('s3cret');
    expect(error).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it('passes h4 --all as no date, and --apply', async () => {
    expect(await runCli('h4', '--symbol', 'NDX', '--all', '--apply')).toBe(0);

    expect(runH4).toHaveBeenCalledWith(SQL_HANDLE, {
      symbol: 'NDX',
      date: null,
      apply: true,
      emit: expect.any(Function),
    });
  });

  it('ends h4 with exit 1 and still prints the per-day report on stdout when a day was skipped or failed', async () => {
    runH4.mockImplementation(
      streams(1, [
        'SPX 2026-09-15: SKIPPED, rows left as they are: Schwab sent no $SPX daily candle for 2026-09-15',
        'SPX h4 2026-09-15 to 2026-09-15: 1 day(s): 0 would write, 0 unchanged, 1 skipped, 0 failed',
      ]),
    );

    expect(await runCli('h4', '--symbol', 'SPX', '--date', '2026-09-15')).toBe(
      1,
    );

    expect(printed(log)).toContain('SKIPPED, rows left as they are');
    expect(error).not.toHaveBeenCalled();
  });

  it.each([
    [3, 'Refusing 2026-12-09: on or after the switch floor 2026-12-09.'],
    [
      2,
      'SPX 2026-09-16 is not a day H4 changes: it holds no etf_fit regular row',
    ],
  ])(
    'ends h4 with exit %i and the refusal on stderr, nothing on stdout',
    async (exitCode, line) => {
      runH4.mockResolvedValue({ exitCode, lines: [line] });

      expect(
        await runCli(
          'h4',
          '--symbol',
          'SPX',
          '--date',
          '2026-09-16',
          '--apply',
        ),
      ).toBe(exitCode);

      expect(error).toHaveBeenCalledWith(line);
      expect(log).not.toHaveBeenCalled();
    },
  );

  it.each([
    [['h4', '--all'], 'h4 needs --symbol SPX or NDX'],
    [['h4', '--symbol', 'SPX'], 'h4 needs --date, or --all'],
    [
      ['h4', '--symbol', 'SPX', '--all', '--spots', '/data/spots'],
      'h4 does not take --spots',
    ],
  ])(
    'exits 2 with the usage for %j, and runs nothing',
    async (argv, message) => {
      expect(await runCli(...argv)).toBe(2);

      const err = error.mock.calls.map((c) => String(c[0])).join('\n');
      expect(err).toContain(message);
      expect(err).toContain('Usage: node --import tsx');
      expect(neon).not.toHaveBeenCalled();
      expect(runH4).not.toHaveBeenCalled();
    },
  );

  it('exits 1 without a database url for h4, naming the variable, and runs nothing', async () => {
    delete process.env.DATABASE_URL;

    expect(await runCli('h4', '--symbol', 'SPX', '--all')).toBe(1);

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('Missing DATABASE_URL'),
    );
    expect(neon).not.toHaveBeenCalled();
    expect(runH4).not.toHaveBeenCalled();
  });

  it('exits 1 with "h4 aborted" and the reason, never the password, when the run throws', async () => {
    runH4.mockRejectedValue(
      new Error(`the floor read failed at ${DATABASE_URL}`),
    );

    expect(await runCli('h4', '--symbol', 'SPX', '--all', '--apply')).toBe(1);

    const err = error.mock.calls.map((c) => String(c[0])).join('\n');
    expect(err).toContain('h4 aborted: the floor read failed');
    expect(err).not.toContain('s3cret');
  });

  it('runs h5 as a dry run for one date: opens the database, hands over the ticker, the day as a one-day range and the UW key, prints the report without either secret', async () => {
    runH5.mockImplementation(
      streams(0, [
        `SPY 2026-10-13: would write 3 ETF bar(s) (${DATABASE_URL}, key ${UW_API_KEY})`,
        'DRY RUN: nothing written. Re-run with --apply to write.',
      ]),
    );

    expect(await runCli('h5', '--ticker', 'SPY', '--date', '2026-10-13')).toBe(
      0,
    );

    expect(neon).toHaveBeenCalledWith(DATABASE_URL);
    expect(runH5).toHaveBeenCalledWith(SQL_HANDLE, {
      ticker: 'SPY',
      from: '2026-10-13',
      to: '2026-10-13',
      apply: false,
      apiKey: UW_API_KEY,
      emit: expect.any(Function),
    });
    expect(printed(log)).toContain('would write 3 ETF bar(s)');
    expect(printed(log)).not.toContain('s3cret');
    expect(printed(log)).not.toContain(UW_API_KEY);
    expect(error).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it('passes h5 a --from/--to range and --apply', async () => {
    expect(
      await runCli(
        'h5',
        '--ticker',
        'QQQ',
        '--from',
        '2026-10-13',
        '--to',
        '2026-10-16',
        '--apply',
      ),
    ).toBe(0);

    expect(runH5).toHaveBeenCalledWith(SQL_HANDLE, {
      ticker: 'QQQ',
      from: '2026-10-13',
      to: '2026-10-16',
      apply: true,
      apiKey: UW_API_KEY,
      emit: expect.any(Function),
    });
  });

  it('ends h5 with exit 1 and still prints the per-day report on stdout when a day failed', async () => {
    runH5.mockImplementation(
      streams(1, [
        'SPY 2026-10-13: FAILED, nothing written: UW sent no bars for SPY 2026-10-13',
        'SPY h5 2026-10-13 to 2026-10-13: 1 day(s): 0 would write, 0 unchanged, 1 failed',
      ]),
    );

    expect(await runCli('h5', '--ticker', 'SPY', '--date', '2026-10-13')).toBe(
      1,
    );

    expect(printed(log)).toContain('FAILED, nothing written');
    expect(error).not.toHaveBeenCalled();
  });

  it.each([
    [3, 'Refusing 2026-12-09: on or after the switch floor 2026-12-09.'],
    [2, 'no trading day from 2026-10-10 to 2026-10-10.'],
  ])(
    'ends h5 with exit %i and the refusal on stderr, nothing on stdout',
    async (exitCode, line) => {
      runH5.mockResolvedValue({ exitCode, lines: [line] });

      expect(
        await runCli(
          'h5',
          '--ticker',
          'SPY',
          '--date',
          '2026-10-10',
          '--apply',
        ),
      ).toBe(exitCode);

      expect(error).toHaveBeenCalledWith(line);
      expect(log).not.toHaveBeenCalled();
    },
  );

  it.each([
    [['h5', '--ticker', 'SPY'], 'h5 needs --date, or --from and --to'],
    [['h5', '--date', '2026-10-13'], 'h5 needs --ticker SPY or QQQ'],
    [['h5', '--ticker', 'SPX', '--date', '2026-10-13'], '--ticker must be'],
    [['h5-days', '--apply'], 'h5-days does not take --apply'],
  ])(
    'exits 2 with the usage for %j, and runs nothing',
    async (argv, message) => {
      expect(await runCli(...argv)).toBe(2);

      const err = error.mock.calls.map((c) => String(c[0])).join('\n');
      expect(err).toContain(message);
      expect(err).toContain('Usage: node --import tsx');
      expect(neon).not.toHaveBeenCalled();
      expect(runH5).not.toHaveBeenCalled();
      expect(runH5Days).not.toHaveBeenCalled();
    },
  );

  it('exits 1 without a database url for h5 and h5-days, naming the variable, and runs nothing', async () => {
    delete process.env.DATABASE_URL;

    expect(await runCli('h5', '--ticker', 'SPY', '--date', '2026-10-13')).toBe(
      1,
    );
    expect(await runCli('h5-days')).toBe(1);

    expect(error).toHaveBeenCalledTimes(2);
    for (const call of error.mock.calls) {
      expect(String(call[0])).toContain('Missing DATABASE_URL');
    }
    expect(neon).not.toHaveBeenCalled();
    expect(runH5).not.toHaveBeenCalled();
    expect(runH5Days).not.toHaveBeenCalled();
  });

  it('exits 1 without a UW key for h5, naming the variable, and runs nothing; h5-days does not need it', async () => {
    delete process.env.UW_API_KEY;

    expect(await runCli('h5', '--ticker', 'SPY', '--date', '2026-10-13')).toBe(
      1,
    );

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('Missing UW_API_KEY'),
    );
    expect(runH5).not.toHaveBeenCalled();

    expect(await runCli('h5-days')).toBe(0);
    expect(runH5Days).toHaveBeenCalledWith(SQL_HANDLE);
  });

  it('exits 1 with "h5 aborted" and the reason, never the password or the UW key, when the run throws', async () => {
    runH5.mockRejectedValue(
      new Error(`the floor read failed at ${DATABASE_URL} with ${UW_API_KEY}`),
    );

    expect(
      await runCli('h5', '--ticker', 'SPY', '--date', '2026-10-13', '--apply'),
    ).toBe(1);

    const err = error.mock.calls.map((c) => String(c[0])).join('\n');
    expect(err).toContain('h5 aborted: the floor read failed');
    expect(err).not.toContain('s3cret');
    expect(err).not.toContain(UW_API_KEY);
  });

  it('lists h5-days on stdout from the database alone, and exits 1 with "h5-days aborted" when the read throws', async () => {
    expect(await runCli('h5-days')).toBe(0);

    expect(neon).toHaveBeenCalledWith(DATABASE_URL);
    expect(runH5Days).toHaveBeenCalledWith(SQL_HANDLE);
    expect(printed(log)).toContain('SPY: 1 day(s) with a bar stored');
    expect(error).not.toHaveBeenCalled();

    runH5Days.mockRejectedValue(new Error(`read failed at ${DATABASE_URL}`));
    expect(await runCli('h5-days')).toBe(1);

    const err = error.mock.calls.map((c) => String(c[0])).join('\n');
    expect(err).toContain('h5-days aborted: read failed');
    expect(err).not.toContain('s3cret');
  });

  it('runs classify as a dry run: opens the database, hands over the symbol, prints the report without the password, needs no UW key', async () => {
    delete process.env.UW_API_KEY;
    runClassify.mockImplementation(
      streams(0, [
        `SPX 2026-09-15: would label 5 row(s): etf_fit 3, etf_live 2 (${DATABASE_URL})`,
        'DRY RUN: nothing written. Re-run with --apply to write.',
      ]),
    );

    expect(await runCli('classify', '--symbol', 'SPX')).toBe(0);

    expect(neon).toHaveBeenCalledWith(DATABASE_URL);
    expect(runClassify).toHaveBeenCalledWith(SQL_HANDLE, {
      symbol: 'SPX',
      apply: false,
      emit: expect.any(Function),
    });
    expect(printed(log)).toContain('would label 5 row(s)');
    expect(printed(log)).not.toContain('s3cret');
    expect(error).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it('passes classify the symbol and --apply', async () => {
    expect(await runCli('classify', '--symbol', 'NDX', '--apply')).toBe(0);

    expect(runClassify).toHaveBeenCalledWith(SQL_HANDLE, {
      symbol: 'NDX',
      apply: true,
      emit: expect.any(Function),
    });
  });

  it('ends classify with exit 1 and still prints the per-day report on stdout when a day failed', async () => {
    runClassify.mockImplementation(
      streams(1, [
        'SPX 2026-09-15: FAILED, nothing was written: ENOSPC',
        'SPX classify 2026-09-15 to 2026-09-15: 1 day(s): 0 labelled, 0 unchanged, 1 failed',
      ]),
    );

    expect(await runCli('classify', '--symbol', 'SPX', '--apply')).toBe(1);

    expect(printed(log)).toContain('FAILED, nothing was written');
    expect(error).not.toHaveBeenCalled();
  });

  it('ends classify with exit 3 and the refusal on stderr, nothing on stdout', async () => {
    const line = 'Refusing --apply 08:15-15:30 CT on a weekday.';
    runClassify.mockResolvedValue({ exitCode: 3, lines: [line] });

    expect(await runCli('classify', '--symbol', 'SPX', '--apply')).toBe(3);

    expect(error).toHaveBeenCalledWith(line);
    expect(log).not.toHaveBeenCalled();
  });

  it.each([
    [['classify'], 'classify needs --symbol SPX or NDX'],
    [
      ['classify', '--symbol', 'SPX', '--date', '2026-09-15'],
      'classify does not take --date',
    ],
  ])(
    'exits 2 with the usage for %j, and runs nothing',
    async (argv, message) => {
      expect(await runCli(...argv)).toBe(2);

      const err = error.mock.calls.map((c) => String(c[0])).join('\n');
      expect(err).toContain(message);
      expect(err).toContain('Usage: node --import tsx');
      expect(neon).not.toHaveBeenCalled();
      expect(runClassify).not.toHaveBeenCalled();
    },
  );

  it('exits 1 without a database url for classify, naming the variable, and runs nothing', async () => {
    delete process.env.DATABASE_URL;

    expect(await runCli('classify', '--symbol', 'SPX')).toBe(1);

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('Missing DATABASE_URL'),
    );
    expect(neon).not.toHaveBeenCalled();
    expect(runClassify).not.toHaveBeenCalled();
  });

  it('exits 1 with "classify aborted" and the reason, never the password, when the run throws', async () => {
    runClassify.mockRejectedValue(
      new Error(`cannot read the repair manifest folder at ${DATABASE_URL}`),
    );

    expect(await runCli('classify', '--symbol', 'SPX', '--apply')).toBe(1);

    const err = error.mock.calls.map((c) => String(c[0])).join('\n');
    expect(err).toContain(
      'classify aborted: cannot read the repair manifest folder',
    );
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

describe('index-candle-history CLI, output as a run goes', () => {
  const STEPS = [
    ['h1', runH1, ['--symbol', 'SPX', '--date', '2026-11-12', '--apply']],
    [
      'h2',
      runH2,
      ['--symbol', 'SPX', '--all', '--spots', '/data/spots', '--apply'],
    ],
    ['h4', runH4, ['--symbol', 'SPX', '--all', '--apply']],
    ['h5', runH5, ['--ticker', 'SPY', '--date', '2026-10-13', '--apply']],
    ['classify', runClassify, ['--symbol', 'SPX', '--apply']],
  ] as const;
  const DAY_LINES = [
    'SPX 2026-11-05: wrote 390 row(s)',
    '  manifest /h/SPX-2026-11-05.manifest.json',
  ];
  const STOP_LINES = [
    'Stopped before 2026-11-06: Refusing 2026-11-06: on or after the switch floor 2026-11-06.',
    'Not run: 2026-11-06',
  ];

  it.each(STEPS)(
    'puts the days %s finished on stdout and the guard stop on stderr, exit 3',
    async (command, runner, argv) => {
      runner.mockImplementation(
        streams(3, [...DAY_LINES, ...STOP_LINES], DAY_LINES.length),
      );

      expect(await runCli(command, ...argv)).toBe(3);

      expect(printed(log)).toBe(DAY_LINES.join('\n'));
      expect(error.mock.calls.map((c) => String(c[0]))).toEqual(STOP_LINES);
    },
  );

  it.each(STEPS)(
    'puts the days %s finished on stdout and the stop on stderr when a failed day makes it exit 1',
    async (command, runner, argv) => {
      runner.mockImplementation(
        streams(1, [...DAY_LINES, ...STOP_LINES], DAY_LINES.length),
      );

      expect(await runCli(command, ...argv)).toBe(1);

      expect(printed(log)).toBe(DAY_LINES.join('\n'));
      expect(error.mock.calls.map((c) => String(c[0]))).toEqual(STOP_LINES);
    },
  );

  it.each(STEPS)(
    'puts a refusal %s made before any day on stderr alone, and prints each line once',
    async (command, runner, argv) => {
      runner.mockResolvedValue({ exitCode: 3, lines: STOP_LINES });

      expect(await runCli(command, ...argv)).toBe(3);

      expect(log).not.toHaveBeenCalled();
      expect(error.mock.calls.map((c) => String(c[0]))).toEqual(STOP_LINES);
    },
  );

  it.each(STEPS)(
    'puts a failure %s makes before any day on stderr, not stdout',
    async (command, runner, argv) => {
      const failure = [
        "Cannot load Schwab's daily range: no token",
        'Nothing was written.',
      ];
      runner.mockResolvedValue({ exitCode: 1, lines: failure });

      expect(await runCli(command, ...argv)).toBe(1);

      expect(log).not.toHaveBeenCalled();
      expect(error.mock.calls.map((c) => String(c[0]))).toEqual(failure);
    },
  );

  it.each(STEPS)(
    'has already printed the day %s finished when the run then throws, and says it aborted on stderr',
    async (command, runner, argv) => {
      runner.mockImplementation(
        async (_sql: unknown, options: { emit?: (b: string[]) => void }) => {
          options.emit?.(DAY_LINES);
          throw new Error(`the floor read failed at ${DATABASE_URL}`);
        },
      );

      expect(await runCli(command, ...argv)).toBe(1);

      expect(printed(log)).toBe(DAY_LINES.join('\n'));
      const err = error.mock.calls.map((c) => String(c[0])).join('\n');
      expect(err).toContain(`${command} aborted: the floor read failed`);
      expect(err).not.toContain('s3cret');
    },
  );

  it.each(STEPS)(
    'redacts the password and the UW key in a line %s emits and in one it leaves for stderr',
    async (command, runner, argv) => {
      runner.mockImplementation(
        streams(
          3,
          [
            `emitted (${DATABASE_URL}, ${UW_API_KEY})`,
            `stopped (${DATABASE_URL}, ${UW_API_KEY})`,
          ],
          1,
        ),
      );

      await runCli(command, ...argv);

      const shown = [
        printed(log),
        ...error.mock.calls.map((c) => String(c[0])),
      ].join('\n');
      expect(shown).toContain('emitted (');
      expect(shown).toContain('stopped (');
      expect(shown).not.toContain('s3cret');
      expect(shown).not.toContain(UW_API_KEY);
    },
  );

  it.each(STEPS)(
    'gives %s a function to hand its lines to as it goes',
    async (command, runner, argv) => {
      await runCli(command, ...argv);

      expect(runner).toHaveBeenCalledTimes(1);
      const options = runner.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(typeof options.emit).toBe('function');
    },
  );
});
