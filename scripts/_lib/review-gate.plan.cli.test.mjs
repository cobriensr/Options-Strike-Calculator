// @vitest-environment node

/**
 * Commit-gate tests, third part: `npm run review`'s plan, run through the
 * CLI. What a plan with nothing to check seals without the lock, which chain
 * a plan builds, the `coverage/` delete, planning again once the lock is
 * held, and the lock given back on every way out. review-gate.cli.test.mjs
 * has the hook and the rest of `run`; the two are split so vitest runs them
 * on separate workers. Shared helpers are in review-gate.fixtures.mjs.
 * Specs: docs/superpowers/specs/commit-gate-2026-10-28.md and
 * docs/superpowers/specs/2026-12-04-gate-tiers-design.md.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { NOTHING_TO_CHECK } from './gate-plan.mjs';
import {
  CLI,
  MARKER,
  RAN_MARKER_CHAIN,
  chainShell,
  cleanups,
  forBash,
  git,
  initRepo,
  levelWithOrigin,
  markerFile,
  planLine,
  review,
  run,
  runCli,
  setupGateChildren,
  soon,
  spawnCollected,
  startHolder,
  write,
  writeChain,
  writePackage,
} from './review-gate.fixtures.mjs';
import { PLAN_FILE } from './review-gate.mjs';
import { makeTempDir, setupScratchGit } from './scratch-git.fixtures.mjs';

setupScratchGit();
setupGateChildren();

/**
 * A `--require` preload for a gate child, kept outside the repo so it is not a
 * changed file of the plan under test. It makes the child fail the way a file
 * another process holds open does on Windows (EBUSY): a delete
 * (`PRELOAD_FAIL_RM`) or a write (`PRELOAD_FAIL_WRITE`) of a path that ends as
 * the variable says. And with `PRELOAD_LINGER_UNTIL` set to a file, the child
 * stays up after its run is over until that file exists, its own exit becoming
 * its exit code: so only giving the lock back (and not the process ending) can
 * free the lock for the next gate. `until` is that file, made on the test's way
 * out so the child always leaves.
 */
function gatePreload() {
  const dir = makeTempDir('review-gate-preload-');
  const until = path.join(dir, 'go');
  write(
    dir,
    'preload.cjs',
    [
      "const fs = require('node:fs');",
      'const refuse = (what, target) => {',
      "  const message = 'EBUSY: resource busy or locked, ' + what + ' ' + target;",
      "  throw Object.assign(new Error(message), { code: 'EBUSY' });",
      '};',
      'const realRmSync = fs.rmSync;',
      'fs.rmSync = (target, ...rest) => {',
      '  const suffix = process.env.PRELOAD_FAIL_RM;',
      "  if (suffix && String(target).endsWith(suffix)) refuse('rmdir', target);",
      '  return realRmSync(target, ...rest);',
      '};',
      'const realWriteFileSync = fs.writeFileSync;',
      'fs.writeFileSync = (target, ...rest) => {',
      '  const suffix = process.env.PRELOAD_FAIL_WRITE;',
      "  if (suffix && String(target).endsWith(suffix)) refuse('open', target);",
      '  return realWriteFileSync(target, ...rest);',
      '};',
      "require('node:module').syncBuiltinESMExports();",
      'const until = process.env.PRELOAD_LINGER_UNTIL;',
      'if (until) {',
      '  process.exit = (code) => {',
      '    process.exitCode = code;',
      '  };',
      '  const waiting = setInterval(() => {',
      '    if (fs.existsSync(until)) clearInterval(waiting);',
      '  }, 50);',
      '}',
    ].join('\n'),
  );
  cleanups.push(() => write(dir, 'go', 'go'));
  return { preload: path.join(dir, 'preload.cjs'), until };
}

// No timeout of its own: these tests start children, so they take the file's
// FIXTURE_TIMEOUT, which sits above SLOW_CHILD_TIMEOUT (spawn-timeout.fixtures.mjs).
// The describe name is the one these tests had in review-gate.cli.test.mjs.
describe('review-gate run', () => {
  let repo = '';

  beforeEach(() => {
    repo = initRepo(makeTempDir('review-gate-run-'));
    writeChain(repo);
  });

  describe('the plan', () => {
    /** The env of a run that `npm run review` started, and of its waiters. */
    const asReview = () => ({
      npm_config_script_shell: chainShell(),
      npm_lifecycle_event: 'review',
    });

    /** The marker the last seal wrote: tree, head, sealedAt and plan. */
    const sealed = () => JSON.parse(readFileSync(markerFile(repo), 'utf8'));

    it('seals a plan with nothing to check without running the chain', () => {
      writePackage(repo, RAN_MARKER_CHAIN);
      const mergeBase = levelWithOrigin(repo);
      write(repo, 'docs/x.md', 'a doc\n');

      const result = runCli(repo, { npm_lifecycle_event: 'review' });

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`${planLine('docs', 1, mergeBase)}\n`);
      expect(result.stdout).toContain(`${NOTHING_TO_CHECK}\n`);
      expect(result.stdout).toMatch(
        /review-gate: sealed tree [0-9a-f]{40} \(HEAD [0-9a-f]{40}\)\n/,
      );
      expect(existsSync(path.join(repo, 'ran.txt'))).toBe(false);
      expect(sealed().plan).toEqual({ full: false, areas: [] });
      // The seal covers the file it did not check.
      expect(
        git(repo, 'ls-tree', '-r', '--name-only', sealed().tree),
      ).toContain('docs/x.md');
    });

    it('takes no lock for it: a gate that holds it does not hold this one up', async () => {
      writePackage(repo, RAN_MARKER_CHAIN);
      levelWithOrigin(repo);
      write(repo, 'docs/x.md', 'a doc\n');
      await startHolder(repo, 'holder-wt');

      const gateRun = spawnCollected([CLI, 'run'], repo, asReview());
      const { code } = await soon(gateRun.exited, 'the run to seal');

      expect(code).toBe(0);
      expect(gateRun.out.stdout).toContain(NOTHING_TO_CHECK);
      expect(gateRun.out.stderr).not.toContain('waiting for the gate');
    });

    it('drops an older marker first, so a nothing-to-check run that fails to seal leaves none', () => {
      writePackage(repo, RAN_MARKER_CHAIN);
      levelWithOrigin(repo);
      review(repo);
      expect(existsSync(markerFile(repo))).toBe(true);
      write(repo, 'docs/x.md', 'a doc\n');
      const { preload } = gatePreload();

      // Writing the marker is the last thing `seal` does, and here it fails.
      const result = run(
        repo,
        process.execPath,
        ['--require', preload, CLI, 'run'],
        { ...asReview(), PRELOAD_FAIL_WRITE: MARKER },
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        'review-gate run failed: EBUSY: resource busy or locked, open',
      );
      expect(existsSync(markerFile(repo))).toBe(false);
    });

    it('runs the chain for --full on a scripts change, and names --full as the reason', () => {
      writePackage(repo, 'node chain.cjs');
      levelWithOrigin(repo);
      write(repo, 'scripts/x.mjs', 'export {};\n');

      const result = runCli(repo, {}, ['--full']);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        'review-gate: plan full, --full; --full runs everything\n',
      );
      expect(result.stdout).toContain(`chain ran in ${repo}`);
      expect(result.stdout).not.toContain(NOTHING_TO_CHECK);
    });

    it('runs the chain its plan builds, not review:steps, and the seal in it reads the plan the run recorded', () => {
      // A guarded plan's chain is `clear`, the scripts Vitest run on the tests
      // its rules name, behind the stage marker, and `seal`. Here
      // `scripts/review-gate.mjs` hands on to this repo's own CLI (the marker
      // step runs it too), and `vitest` is a stand-in on the PATH that writes
      // down what it was asked to run.
      const bin = makeTempDir('review-gate-bin-');
      const trace = path.join(bin, 'vitest-args.txt');
      writeFileSync(
        path.join(bin, 'vitest'),
        `#!/usr/bin/env bash\necho "$@" > "${forBash(trace)}"\n`,
        { mode: 0o755 },
      );
      write(
        repo,
        'scripts/review-gate.mjs',
        `await import(${JSON.stringify(pathToFileURL(CLI).href)});\n`,
      );
      writePackage(repo, RAN_MARKER_CHAIN);
      const mergeBase = levelWithOrigin(repo);
      write(repo, 'nightly/src/constants.py', 'RUN_SECONDS = 1\n');
      const pathName =
        Object.keys(process.env).find(
          (name) => name.toUpperCase() === 'PATH',
        ) ?? 'PATH';

      const result = runCli(repo, {
        npm_lifecycle_event: 'review',
        [pathName]: `${bin}${path.delimiter}${process.env[pathName]}`,
      });

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        `${planLine('guarded', 1, mergeBase, ['scripts-vitest'])}\n`,
      );
      // The marker step ran the real CLI, ahead of the stand-in's run.
      expect(result.stdout).toContain('review-gate: stage scripts-vitest\n');
      expect(readFileSync(trace, 'utf8').trim()).toBe(
        'run --config vitest.scripts.config.ts scripts/_lib/nightly-push-window.test.mjs',
      );
      // review:steps never ran, and the chain's seal found the plan's record.
      expect(existsSync(path.join(repo, 'ran.txt'))).toBe(false);
      expect(sealed().plan).toEqual({ full: false, areas: ['guarded'] });
    });

    it('deletes a leftover coverage folder before the chain starts', () => {
      writePackage(
        repo,
        "node -e \"console.log(require('fs').existsSync('coverage') ? 'coverage:yes' : 'coverage:no')\"",
      );
      write(repo, 'coverage/lcov.info', 'left by an earlier gate\n');

      const result = runCli(repo);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('coverage:no');
      expect(existsSync(path.join(repo, 'coverage'))).toBe(false);
    });

    it('deletes the coverage folder at the top of the work tree, from any directory below it', () => {
      writePackage(
        repo,
        "node -e \"console.log(require('fs').existsSync('../coverage') ? 'coverage:yes' : 'coverage:no')\"",
      );
      mkdirSync(path.join(repo, 'sub'));
      write(repo, 'coverage/lcov.info', 'left by an earlier gate\n');

      const result = runCli(path.join(repo, 'sub'), {
        npm_package_json: path.join(repo, 'package.json'),
      });

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('coverage:no');
      expect(existsSync(path.join(repo, 'coverage'))).toBe(false);
    });

    it('plans after it has the lock: a file created while it waits is in the count', async () => {
      writePackage(repo, 'node chain.cjs');
      // Global files: the plan is full, whose chain this scratch repo can run
      // (an `app` plan's would run `gate-select` here).
      const mergeBase = levelWithOrigin(repo);
      write(repo, 'vite.config.ts', 'export {};\n');
      const holder = await startHolder(repo, 'holder-wt');

      const waiter = spawnCollected([CLI, 'run'], repo, asReview());
      await soon(
        waiter.reaches('stderr', /review-gate: waiting for the gate in/),
        'the waiting line',
      );
      write(repo, 'eslint.config.ts', 'export {};\n');
      holder.child.kill();
      const { code } = await soon(waiter.exited, 'the waiter to run and exit');

      expect(code).toBe(0);
      // One line, printed after the wait: two files, the late one included.
      expect(waiter.out.stdout.split('review-gate: plan ')).toHaveLength(2);
      expect(waiter.out.stdout).toContain(planLine('full', 2, mergeBase));
      expect(waiter.out.stdout).toContain(`chain ran in ${repo}`);
    });

    /**
     * A gate that needs the lock (a full one) runs to the end, though the
     * process that held it before is still up.
     */
    async function expectLockFree() {
      const next = spawnCollected([CLI, 'run', '--full'], repo, asReview());
      const { code } = await soon(next.exited, 'the next gate to run');

      expect(code).toBe(0);
      expect(next.out.stdout).toContain(
        'review-gate: plan full, --full; --full runs everything',
      );
    }

    it('seals without the chain when the changes it waited behind leave nothing to check, and gives the lock back', async () => {
      writePackage(repo, RAN_MARKER_CHAIN);
      levelWithOrigin(repo);
      write(repo, 'scripts/a.mjs', 'export {};\n');
      write(repo, 'docs/d.md', 'a doc\n');
      const holder = await startHolder(repo, 'holder-wt');
      const { preload, until } = gatePreload();

      const waiter = spawnCollected(['--require', preload, CLI, 'run'], repo, {
        ...asReview(),
        PRELOAD_LINGER_UNTIL: until,
      });
      await soon(
        waiter.reaches('stderr', /review-gate: waiting for the gate in/),
        'the waiting line',
      );
      // Another session lands the scripts change while this gate waits.
      git(repo, 'add', '--', 'scripts/a.mjs');
      git(
        repo,
        'commit',
        '-q',
        '-m',
        'the scripts change lands on origin/main',
      );
      git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      const landed = git(repo, 'rev-parse', 'HEAD');
      holder.child.kill();
      await soon(
        waiter.reaches('stdout', /review-gate: sealed tree/),
        'the waiter to seal',
      );

      expect(waiter.out.stdout).toContain(`${planLine('docs', 1, landed)}\n`);
      expect(waiter.out.stdout).not.toContain('plan scripts');
      expect(waiter.out.stdout).toContain(NOTHING_TO_CHECK);
      expect(existsSync(path.join(repo, 'ran.txt'))).toBe(false);
      expect(sealed().plan).toEqual({ full: false, areas: [] });
      // The waiter's process is still up. The next gate that needs the lock
      // gets it all the same, because the waiter gave it back. That gate is
      // full, so it runs review:steps for real: RAN_MARKER_CHAIN now ends in
      // the scripts Vitest segment, which is no command of this scratch repo.
      writePackage(repo, 'node chain.cjs');
      await expectLockFree();
      expect(waiter.child.exitCode).toBeNull();
    });

    it.each([
      [
        'the cache clear',
        { PRELOAD_FAIL_RM: '.cache' },
        'could not clear .cache: EBUSY: resource busy or locked',
      ],
      [
        'the coverage delete',
        { PRELOAD_FAIL_RM: 'coverage' },
        'EBUSY: resource busy or locked, rmdir',
      ],
      [
        'writing the plan record',
        { PRELOAD_FAIL_WRITE: PLAN_FILE },
        'EBUSY: resource busy or locked, open',
      ],
    ])(
      'gives the lock back when %s fails, before the error ends the run',
      async (_label, env, message) => {
        writePackage(repo, 'node chain.cjs');
        const { preload, until } = gatePreload();

        const failing = spawnCollected(
          ['--require', preload, CLI, 'run', '--full'],
          repo,
          { ...asReview(), ...env, PRELOAD_LINGER_UNTIL: until },
        );
        await soon(
          failing.reaches('stderr', /review-gate run failed: (.*)\n/),
          'the run to fail',
        );

        expect(failing.out.stderr).toContain(message);
        expect(failing.out.stdout).not.toContain('chain ran');
        // The failed run is still up, and the next gate gets the lock.
        await expectLockFree();
        expect(failing.child.exitCode).toBeNull();
      },
    );

    it('gives the lock back when the chain cannot be built, before the error ends the run', async () => {
      // A scripts change is a plan with a chain of its own, which copies the
      // ESLint and Prettier steps out of review:steps: this one has none.
      writePackage(repo, 'node chain.cjs');
      levelWithOrigin(repo);
      write(repo, 'scripts/x.mjs', 'export {};\n');
      const { preload, until } = gatePreload();

      const failing = spawnCollected(['--require', preload, CLI, 'run'], repo, {
        ...asReview(),
        PRELOAD_LINGER_UNTIL: until,
      });
      await soon(
        failing.reaches('stderr', /review-gate run failed: (.*)\n/),
        'the run to fail',
      );

      expect(failing.out.stderr).toContain(
        'review-gate run failed: review:steps has no eslint step',
      );
      await expectLockFree();
      expect(failing.child.exitCode).toBeNull();
    });
  });
});
