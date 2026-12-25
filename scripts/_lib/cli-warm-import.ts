import { vi } from 'vitest';

/**
 * Import a script that runs `main()` as it loads, once, ahead of the tests that
 * import it fresh. For a CLI test's `beforeAll`.
 *
 * Why: the first import of such a script transforms its whole module graph
 * (15 to 19 s on a loaded machine, 1.2 to 1.8 s on an idle one), and a test's
 * body has 15 s. The transform cache outlives `vi.resetModules()`, so once one
 * import has paid, each later fresh import takes about 15 ms. Paying in a hook
 * puts the cost under the hook's own timeout instead of the first test's.
 *
 * The script runs for real here, so `process.exit` and the console are stubbed
 * and `--help` is its only argument: it reports an exit code at once on that,
 * or on the bad argument it takes `--help` for, before it reads an env file or
 * touches a database. `importCli` is `() => import('../the-script.js')`.
 *
 * A script reports its code one of two ways, and this waits for either: it
 * calls `process.exit(code)` (the stub swallows the call), or it sets
 * `process.exitCode = code` and lets the process end on its own, as
 * `repair-flow-sign.ts` does so that a piped stdout is flushed. `exitCode` is
 * cleared before the import, so only the script's own assignment counts, and
 * put back as it was in the `finally`, so a code the script set does not end
 * the test worker.
 */
export async function warmCliImport(
  importCli: () => Promise<unknown>,
): Promise<void> {
  const argv = process.argv;
  const exitCode = process.exitCode;
  const exit = vi
    .spyOn(process, 'exit')
    .mockImplementation((() => undefined) as never);
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    process.argv = ['node', 'cli.ts', '--help'];
    process.exitCode = undefined;
    await importCli();
    await vi.waitFor(() => {
      if (exit.mock.calls.length === 0 && process.exitCode === undefined) {
        throw new Error(
          'the script has neither called process.exit nor set process.exitCode',
        );
      }
    }, 30_000);
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    exit.mockRestore();
    log.mockRestore();
    error.mockRestore();
  }
}
