// @vitest-environment node

/**
 * The thin CLI, scripts/backfill-strike-iv-half-day.ts: it runs on import, so
 * each case sets argv, imports it fresh and waits for its `process.exit`. The
 * repair is mocked at its module, so no database is reached.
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

const { runStrikeIvHalfDay } = vi.hoisted(() => ({
  runStrikeIvHalfDay: vi.fn(),
}));

vi.mock('./strike-iv-half-day.js', () => ({ runStrikeIvHalfDay }));

const originalArgv = process.argv;

let error: MockInstance<typeof console.error>;
let exit: MockInstance<typeof process.exit>;

beforeEach(() => {
  runStrikeIvHalfDay.mockReset().mockResolvedValue(0);
  error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  exit = vi
    .spyOn(process, 'exit')
    .mockImplementation((() => undefined) as never);
});

afterEach(() => {
  process.argv = originalArgv;
  vi.restoreAllMocks();
});

/** Run the CLI with these arguments and return the exit code it asked for. */
async function runCli(...args: string[]): Promise<unknown> {
  vi.resetModules();
  process.argv = ['node', 'backfill-strike-iv-half-day.ts', ...args];
  await import('../backfill-strike-iv-half-day.js');
  await vi.waitFor(() => expect(exit).toHaveBeenCalled());
  return exit.mock.calls[0]?.[0];
}

describe('backfill-strike-iv-half-day CLI', () => {
  it('hands its flags to the repair and exits with its code', async () => {
    runStrikeIvHalfDay.mockResolvedValue(3);

    expect(await runCli('--apply', '--rollback-file', 'r.jsonl')).toBe(3);

    expect(runStrikeIvHalfDay).toHaveBeenCalledWith([
      '--apply',
      '--rollback-file',
      'r.jsonl',
    ]);
  });

  it('exits 0 when the repair does, passing no flags for a dry run', async () => {
    expect(await runCli()).toBe(0);

    expect(runStrikeIvHalfDay).toHaveBeenCalledTimes(1);
    expect(runStrikeIvHalfDay).toHaveBeenCalledWith([]);
  });

  it('exits 1 and says why when the repair rejects', async () => {
    runStrikeIvHalfDay.mockRejectedValue(new Error('boom'));

    expect(await runCli('--apply')).toBe(1);

    expect(String(error.mock.calls[0]?.[0])).toMatch(/boom/);
  });
});
