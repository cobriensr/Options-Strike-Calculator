/**
 * What the tests that run a holder of the gate lock in a child process share:
 * gate-lock.test.mjs (the holder that is killed hard),
 * review-gate.cli.test.mjs (a holder for the CLI to queue behind) and
 * review-gate.plan.cli.test.mjs (that, and a gate in line behind it). Not
 * itself a test file; vitest only collects *.test.mjs.
 */

/**
 * What a holder child runs: take the lock, say so, and stay alive holding it.
 * It is given the lock name URI-encoded (see holderArgv). On a lock another
 * process holds it waits like any gate, printing its waiting lines to stderr,
 * so a test can tell when it is in the holder's line. `held` goes to stdout,
 * apart from those lines, which can read "held by an unknown holder".
 */
export const HOLDER_SCRIPT = `
const [, encodedPipe, worktree, moduleUrl, told = '{}'] = process.argv;
const pipeName = decodeURIComponent(encodedPipe);
const { acquireGateLock } = await import(moduleUrl);
await acquireGateLock({
  pipeName,
  holder: { worktree, ...JSON.parse(told) },
  onWait: ({ line }) => console.error(line),
});
console.log('held');
`;

/**
 * The arguments for `node` that run HOLDER_SCRIPT as an ES module, for the lock
 * `pipeName`, as `worktree`, with the lock library at `moduleUrl`.
 *
 * The lock name goes in URI-encoded, and the script decodes it. On Linux the
 * name is an abstract socket and starts with NUL, and spawn refuses a NUL in
 * any argument ("must be a string without null bytes"); an environment
 * variable cannot carry one either. The lock name is the fourth element of
 * the array returned.
 *
 * `told`, when given, is what the holder's line says of its gate on top of the
 * worktree: `full` and `branch`, as a gate passes them.
 *
 * @param {string} pipeName
 * @param {string} worktree
 * @param {string} moduleUrl
 * @param {{ full?: boolean, branch?: true }} [told]
 * @returns {string[]}
 */
export function holderArgv(pipeName, worktree, moduleUrl, told) {
  return [
    '--input-type=module',
    '-e',
    HOLDER_SCRIPT,
    encodeURIComponent(pipeName),
    worktree,
    moduleUrl,
    ...(told === undefined ? [] : [JSON.stringify(told)]),
  ];
}
