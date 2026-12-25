// @vitest-environment node

/**
 * `warmCliImport` (cli-warm-import.ts) ends its wait on the first of two
 * signals from the script it imports: a call to `process.exit`, or an
 * assignment to `process.exitCode`. The CLI test files cannot see the second
 * one: `flow-sign-repair-cli.test.ts` clears `exitCode` when each case starts,
 * and the four files that already warm their import only call `process.exit`.
 * So the `exitCode` path is pinned here, with an `importCli` that stands in for
 * the script.
 */

import { afterEach, describe, expect, it } from 'vitest';

import { warmCliImport } from './cli-warm-import.js';

const originalArgv = process.argv;
const exitBefore = process.exit;

afterEach(() => {
  // A leftover exit code would end the vitest worker with it.
  process.exitCode = undefined;
  process.argv = originalArgv;
});

describe('warmCliImport', () => {
  it('finishes once the script sets process.exitCode, and puts the code back as it found it', async () => {
    process.exitCode = 7;
    let seenArgv: string[] = [];
    let scriptSetCode = false;

    await warmCliImport(async () => {
      seenArgv = process.argv;
      // A script's `main().then((code) => { process.exitCode = code })`: the
      // code lands after the import has resolved.
      setTimeout(() => {
        process.exitCode = 3;
        scriptSetCode = true;
      }, 0);
    });

    // It waited for the script's own code, not for the 7 that was there before.
    expect(scriptSetCode).toBe(true);
    expect(seenArgv).toEqual(['node', 'cli.ts', '--help']);
    expect(process.exitCode).toBe(7);
    expect(process.argv).toBe(originalArgv);
    expect(process.exit).toBe(exitBefore);
  });

  it('finishes when the script sets an exit code of 0, which is also a code', async () => {
    process.exitCode = undefined;

    await warmCliImport(async () => {
      setTimeout(() => {
        process.exitCode = 0;
      }, 0);
    });

    expect(process.exitCode).toBeUndefined();
  });

  it('finishes once the script calls process.exit, as the four existing callers do, and puts process.exit back', async () => {
    process.exitCode = undefined;
    let exitCalledWith: number | undefined;

    await warmCliImport(async () => {
      setTimeout(() => {
        process.exit(5);
        exitCalledWith = 5;
      }, 0);
    });

    // The stub swallowed the call: the worker is still here.
    expect(exitCalledWith).toBe(5);
    expect(process.exit).toBe(exitBefore);
    expect(process.exitCode).toBeUndefined();
    expect(process.argv).toBe(originalArgv);
  });

  it('rejects with the import error, and leaves argv, process.exit and process.exitCode as it found them', async () => {
    process.exitCode = 7;

    await expect(
      warmCliImport(async () => {
        process.exitCode = 3;
        throw new Error('cannot load the script');
      }),
    ).rejects.toThrow('cannot load the script');

    expect(process.exitCode).toBe(7);
    expect(process.argv).toBe(originalArgv);
    expect(process.exit).toBe(exitBefore);
  });
});
