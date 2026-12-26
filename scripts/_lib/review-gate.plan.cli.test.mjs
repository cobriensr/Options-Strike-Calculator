// @vitest-environment node

/**
 * Commit-gate tests, third part: `npm run review`'s plan, run through the
 * CLI. What a plan with nothing to check seals without the lock, which chain
 * a plan builds, the `coverage/` delete, planning again once the lock is
 * held, the lock given back on every way out, and the small lane: which lock a
 * plan runs under, the move to the gate lock of a lane gate whose plan grew,
 * and the worker cap. review-gate.cli.test.mjs has the hook and the rest of
 * `run`; the two are split so vitest runs them on separate workers. Shared
 * helpers are in review-gate.fixtures.mjs.
 * Specs: docs/superpowers/specs/commit-gate-2026-10-28.md,
 * docs/superpowers/specs/2026-12-04-gate-tiers-design.md and
 * docs/superpowers/specs/2026-12-23-gate-small-lane-design.md (Design 3 and
 * 7).
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  QUEUE_VERSION,
  SMALL_HOLD_CAP_MS,
  WAIT_CAP_MS,
  gatePipeName,
  lanePipeName,
} from './gate-lock.mjs';
import { NOTHING_TO_CHECK, laneOf } from './gate-plan.mjs';
import {
  CLI,
  FAST_CAP_MS,
  MARKER,
  RAN_MARKER_CHAIN,
  chainShell,
  cleanups,
  fastCapPreload,
  forBash,
  git,
  initRepo,
  levelWithOrigin,
  lingerPreload,
  markerFile,
  planLine,
  readHolderLine,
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
 * the variable says. Returns its path.
 */
function gatePreload() {
  const dir = makeTempDir('review-gate-preload-');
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
    ].join('\n'),
  );
  return path.join(dir, 'preload.cjs');
}

/**
 * A preload that keeps a gate child up after its run is over (lingerPreload),
 * so only giving a lock back, and not the process ending, can free it for the
 * next gate. The child is let go after the test, however it ends.
 */
const lingering = () => lingerPreload(cleanups).preload;

/**
 * Set `repo` up to run a partial chain for real. Its `scripts/review-gate.mjs`
 * hands on to this repo's own CLI (the chain's `clear`, marker and `seal`
 * steps run it), and `vitest` is a stand-in first on the PATH that writes down
 * each run it is asked for as `$VITEST_MAX_WORKERS|<its arguments>`: a line
 * starts `1|` under the small lane's worker cap, and `|` with none. With
 * STANDIN_HOLD set to a path, the stand-in then prints `stand-in vitest is
 * holding` and waits until that file exists (60 s at most), so a test can read
 * the lock while the chain runs; `letGo()` makes the file.
 *
 * Returns the merge-base (`repo` is level with origin/main, so a test adds the
 * files whose plan it is after), the env a run needs (as `npm run review`, on
 * its shell, with the stand-in on the PATH), the hold file, `letGo` and
 * `calls()`, the stand-in's runs so far.
 */
function partialChain(repo) {
  const bin = makeTempDir('review-gate-bin-');
  const trace = path.join(bin, 'vitest-calls.txt');
  const hold = path.join(bin, 'go');
  write(
    bin,
    'hold.cjs',
    [
      "const fs = require('node:fs');",
      'const until = process.argv[2];',
      'const giveUp = setTimeout(() => process.exit(1), 60_000);',
      'const waiting = setInterval(() => {',
      '  if (!fs.existsSync(until)) return;',
      '  clearInterval(waiting);',
      '  clearTimeout(giveUp);',
      '}, 50);',
    ].join('\n'),
  );
  writeFileSync(
    path.join(bin, 'vitest'),
    [
      '#!/usr/bin/env bash',
      `echo "$VITEST_MAX_WORKERS|$@" >> "${forBash(trace)}"`,
      'if [ -n "$STANDIN_HOLD" ]; then',
      "  echo 'stand-in vitest is holding'",
      `  exec node "${forBash(path.join(bin, 'hold.cjs'))}" "$STANDIN_HOLD"`,
      'fi',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const letGo = () => writeFileSync(hold, 'go');
  cleanups.push(letGo);
  write(
    repo,
    'scripts/review-gate.mjs',
    `await import(${JSON.stringify(pathToFileURL(CLI).href)});\n`,
  );
  writePackage(repo, RAN_MARKER_CHAIN);
  const mergeBase = levelWithOrigin(repo);
  const pathName =
    Object.keys(process.env).find((name) => name.toUpperCase() === 'PATH') ??
    'PATH';
  return {
    mergeBase,
    env: {
      npm_config_script_shell: chainShell(),
      npm_lifecycle_event: 'review',
      [pathName]: `${bin}${path.delimiter}${process.env[pathName]}`,
    },
    hold,
    letGo,
    calls: () =>
      existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n') : [],
  };
}

/** A change whose plan is small: `guarded [vitest]`, one app test. */
const SMALL_CHANGE = ['ml/src/pin_analysis.py', 'CHECKPOINTS = ()\n'];
/** The run its chain makes of the stand-in, worker cap aside. */
const SMALL_RUN = 'run api/__tests__/plot-analysis-prompts.test.ts';
/** A change whose plan names a spawn test, so it is never small. */
const SPAWN_CHANGE = ['nightly/src/constants.py', 'RUN_SECONDS = 1\n'];
/** The run its chain makes of the stand-in, worker cap aside. */
const SPAWN_RUN =
  'run --config vitest.scripts.config.ts scripts/_lib/nightly-push-window.test.mjs';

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

      // Writing the marker is the last thing `seal` does, and here it fails.
      const result = run(
        repo,
        process.execPath,
        ['--require', gatePreload(), CLI, 'run'],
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
      // its rules name, behind the stage marker, and `seal` (partialChain).
      const { mergeBase, env, calls } = partialChain(repo);
      write(repo, ...SPAWN_CHANGE);

      const result = runCli(repo, env);

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        `${planLine('guarded', 1, mergeBase, ['scripts-vitest'])}\n`,
      );
      // The marker step ran the real CLI, ahead of the stand-in's run, which
      // the gate lock put under no worker cap.
      expect(result.stdout).toContain('review-gate: stage scripts-vitest\n');
      expect(calls()).toEqual([`|${SPAWN_RUN}`]);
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

      const waiter = spawnCollected(
        ['--require', lingering(), CLI, 'run'],
        repo,
        asReview(),
      );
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

        const failing = spawnCollected(
          [
            '--require',
            gatePreload(),
            '--require',
            lingering(),
            CLI,
            'run',
            '--full',
          ],
          repo,
          { ...asReview(), ...env },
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

      const failing = spawnCollected(
        ['--require', lingering(), CLI, 'run'],
        repo,
        asReview(),
      );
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

  describe('the small lane', () => {
    /** The small lane's name in the scratch repo. */
    const lanePipe = () => lanePipeName('.git', repo);

    /** A waiting line `run` prints, whole, for the lock named `gate`. */
    const waitingLine = (gate, worktree, pid = '\\d+') =>
      new RegExp(
        `^review-gate: waiting for ${gate} in ${worktree} \\(pid ${pid}, running \\d+ min\\)(?:; place \\d+ of \\d+ in line)?\\n$`,
      );

    it('runs a small plan in the small lane while another gate holds the gate lock, with Vitest on one worker', async () => {
      const { mergeBase, env, hold, letGo, calls } = partialChain(repo);
      write(repo, ...SMALL_CHANGE);
      const holder = await startHolder(repo, 'holder-wt');

      const gateRun = spawnCollected([CLI, 'run'], repo, {
        ...env,
        STANDIN_HOLD: hold,
      });
      await soon(
        gateRun.reaches('stdout', /stand-in vitest is holding/),
        'the chain to reach Vitest',
      );

      // While the chain runs, the lane names this gate and the lane's cap,
      // and the gate lock is still the other gate's.
      expect(await soon(readHolderLine(lanePipe()), "the lane's line")).toEqual(
        {
          pid: gateRun.child.pid,
          worktree: git(repo, 'rev-parse', '--show-toplevel'),
          startedAt: expect.any(Number),
          queue: QUEUE_VERSION,
          holdCapMin: SMALL_HOLD_CAP_MS / 60_000,
        },
      );
      expect(
        await soon(
          readHolderLine(gatePipeName('.git', repo)),
          "the gate lock's line",
        ),
      ).toMatchObject({ pid: holder.child.pid, worktree: 'holder-wt' });
      letGo();
      const { code } = await soon(gateRun.exited, 'the run to end');

      expect(code).toBe(0);
      // It never waited.
      expect(gateRun.out.stderr).toBe('');
      expect(gateRun.out.stdout).toContain(
        `${planLine('guarded', 1, mergeBase, ['vitest'])}\n${laneOf(lanePipe()).line}\n`,
      );
      expect(calls()).toEqual([`1|${SMALL_RUN}`]);
      expect(holder.child.exitCode).toBeNull();
    });

    it("kills a lane chain at the lane's hold cap, and the cap line says what a lane gate should take", async () => {
      const { env, hold } = partialChain(repo);
      write(repo, ...SMALL_CHANGE);

      // The lane's cap (SMALL_HOLD_CAP_MS) is FAST_CAP_MS in the gate, and
      // the stand-in holds the chain past it.
      const gateRun = spawnCollected(
        ['--require', fastCapPreload(SMALL_HOLD_CAP_MS), CLI, 'run'],
        repo,
        { ...env, STANDIN_HOLD: hold },
      );
      const { code } = await soon(gateRun.exited, 'the capped run to end');

      expect(code).toBe(1);
      const capLine = gateRun.out.stderr
        .split('\n')
        .find((line) => line.startsWith('review-gate: the chain hit the'));
      expect(capLine).toMatch(
        /^review-gate: the chain hit the 5 min hold cap and is being killed\. /,
      );
      expect(capLine?.endsWith(` ${laneOf(lanePipe()).capHint}`)).toBe(true);
    });

    it('sends a guarded plan that names a spawn test to the gate lock, with the lane free', async () => {
      const { env, calls } = partialChain(repo);
      write(repo, ...SPAWN_CHANGE);
      const holder = await startHolder(repo, 'holder-wt');

      const waiter = spawnCollected([CLI, 'run'], repo, env);
      const line = await soon(
        waiter.reaches('stderr', /review-gate: waiting for the gate .*\n/),
        'the waiting line',
      );

      expect(line[0]).toMatch(
        waitingLine('the gate', 'holder-wt', holder.child.pid),
      );
      holder.child.kill();
      const { code } = await soon(waiter.exited, 'the waiter to run and exit');

      expect(code).toBe(0);
      expect(waiter.out.stderr).not.toContain('(small lane)');
      expect(waiter.out.stdout).not.toContain('running in the small lane');
      expect(calls()).toEqual([`|${SPAWN_RUN}`]);
    });

    it('waits for the lane behind another lane gate', async () => {
      const { env, calls } = partialChain(repo);
      write(repo, ...SMALL_CHANGE);
      const laneHolder = await startHolder(repo, 'holder-lane', lanePipe());

      const waiter = spawnCollected([CLI, 'run'], repo, env);
      const line = await soon(
        waiter.reaches('stderr', /review-gate: waiting for the gate .*\n/),
        'the waiting line',
      );

      expect(line[0]).toMatch(
        waitingLine(
          'the gate \\(small lane\\)',
          'holder-lane',
          laneHolder.child.pid,
        ),
      );
      expect(calls()).toEqual([]);
      laneHolder.child.kill();
      const { code } = await soon(waiter.exited, 'the waiter to run and exit');

      expect(code).toBe(0);
      expect(calls()).toEqual([`1|${SMALL_RUN}`]);
    });

    /**
     * A gate on SMALL_CHANGE that waits for the lane behind one child while
     * another child holds the gate lock; its plan grows past small
     * (SPAWN_CHANGE) while it waits, and then the lane's holder goes.
     * Resolves once the gate waits for the gate lock, with the gate, the
     * gate lock's holder and what partialChain gave. `nodeArgs` go on the
     * gate's own command line, before the CLI.
     *
     * @param {string[]} [nodeArgs]
     */
    async function startMove(nodeArgs = []) {
      const chain = partialChain(repo);
      write(repo, ...SMALL_CHANGE);
      const laneHolder = await startHolder(repo, 'holder-lane', lanePipe());
      const mainHolder = await startHolder(repo, 'holder-main');

      const gateRun = spawnCollected(
        [...nodeArgs, CLI, 'run'],
        repo,
        chain.env,
      );
      await soon(
        gateRun.reaches(
          'stderr',
          /review-gate: waiting for the gate \(small lane\) in holder-lane/,
        ),
        'the lane waiting line',
      );
      write(repo, ...SPAWN_CHANGE);
      laneHolder.child.kill();
      await soon(
        gateRun.reaches(
          'stderr',
          /review-gate: waiting for the gate in holder-main/,
        ),
        'the gate lock waiting line',
      );
      return { ...chain, gateRun, mainHolder };
    }

    it('moves a lane gate whose plan grew while it waited to the gate lock, prints one plan line, and leaves the lane free while it waits there', async () => {
      const { mergeBase, calls, gateRun, mainHolder } = await startMove();
      // It gave the lane back before it queued for the gate lock, so another
      // lane gate takes the lane now. Holding the lane while it waited for
      // the gate lock is the deadlock order (spec, Design 3).
      const nextLane = await startHolder(repo, 'holder-lane-next', lanePipe());
      expect(gateRun.child.exitCode).toBeNull();
      mainHolder.child.kill();
      const { code } = await soon(gateRun.exited, 'the run to end');

      expect(code).toBe(0);
      // One plan line, printed under the gate lock, for both files.
      expect(gateRun.out.stdout.split('review-gate: plan ')).toHaveLength(2);
      expect(gateRun.out.stdout).toContain(
        `${planLine('guarded', 2, mergeBase, ['vitest', 'scripts-vitest'])}\n`,
      );
      expect(gateRun.out.stdout).not.toContain('running in the small lane');
      expect(calls()).toEqual([`|${SMALL_RUN}`, `|${SPAWN_RUN}`]);
      expect(nextLane.child.exitCode).toBeNull();
    });

    it('plans again once it holds the gate lock after the move: a file created while it waits there is in the count', async () => {
      const { mergeBase, calls, gateRun, mainHolder } = await startMove();
      // Another file the same scripts test reads.
      write(repo, 'nightly/src/main.py', 'RUN_AT = "07:15"\n');
      mainHolder.child.kill();
      const { code } = await soon(gateRun.exited, 'the run to end');

      expect(code).toBe(0);
      expect(gateRun.out.stdout.split('review-gate: plan ')).toHaveLength(2);
      expect(gateRun.out.stdout).toContain(
        `${planLine('guarded', 3, mergeBase, ['vitest', 'scripts-vitest'])}\n`,
      );
      expect(calls()).toEqual([`|${SMALL_RUN}`, `|${SPAWN_RUN}`]);
    });

    it('gives up on the gate lock after the move at the wait cap, exits 1, and has no lock left to release', async () => {
      // Only the second wait, for the gate lock the other child keeps, is
      // cut to FAST_CAP_MS (fastCapPreload with `skip` 1). The lane's wait
      // keeps its 120 min cap on purpose: it ends when startMove's lane
      // holder goes, and a cut cap could fire first on a busy machine (a
      // waiter that holds back waits HANDOVER_GRACE_MS, as long as the cut
      // cap), giving up on the lane instead.
      const { calls, gateRun, mainHolder } = await startMove([
        '--require',
        fastCapPreload(WAIT_CAP_MS, 1),
      ]);
      const { code } = await soon(gateRun.exited, 'the gate to give up');

      expect(code).toBe(1);
      expect(gateRun.out.stderr).toMatch(
        new RegExp(
          `^review-gate run failed: gave up after waiting ${WAIT_CAP_MS / 60_000} min for the gate in holder-main \\(pid ${mainHolder.child.pid}, running \\d+ min\\)`,
          'm',
        ),
      );
      // The lane went back before the gate queued for the gate lock, and the
      // gate lock was never taken, so nothing is held when the run ends.
      expect(gateRun.out.stderr).not.toContain('could not release');
      expect(gateRun.out.stdout).not.toContain('review-gate: plan ');
      expect(calls()).toEqual([]);
      expect(mainHolder.child.exitCode).toBeNull();
    });

    it('gives up on the lane at the wait cap, exits 1, runs no chain, and frees its worktree', async () => {
      const { env, calls } = partialChain(repo);
      write(repo, ...SMALL_CHANGE);
      const laneHolder = await startHolder(repo, 'holder-lane', lanePipe());

      // The wait cap is FAST_CAP_MS (fastCapPreload), and the gate stays
      // up after its run, so only a release in code frees its worktree.
      const linger = lingerPreload(cleanups);
      const waiter = spawnCollected(
        [
          '--require',
          fastCapPreload(),
          '--require',
          linger.preload,
          CLI,
          'run',
        ],
        repo,
        env,
      );
      const failed = await soon(
        waiter.reaches('stderr', /review-gate run failed: .*\n/),
        'the gate to give up',
      );

      expect(failed[0]).toMatch(
        new RegExp(
          `^review-gate run failed: gave up after waiting ${WAIT_CAP_MS / 60_000} min for the gate \\(small lane\\) in holder-lane \\(pid ${laneHolder.child.pid}, running \\d+ min\\)`,
        ),
      );
      expect(waiter.out.stdout).not.toContain('review-gate: plan ');
      expect(calls()).toEqual([]);
      expect(existsSync(path.join(repo, 'ran.txt'))).toBe(false);
      // A second gate in this worktree is not refused, though the first is
      // still up: it runs the same plan in the lane once the lane is free.
      laneHolder.child.kill();
      const next = spawnCollected([CLI, 'run'], repo, env);
      const { code } = await soon(next.exited, 'the second gate to run');

      expect(code).toBe(0);
      expect(next.out.stderr).not.toContain('another gate holds this worktree');
      expect(calls()).toEqual([`1|${SMALL_RUN}`]);
      expect(waiter.child.exitCode).toBeNull();
      linger.release();
      const gaveUp = await soon(waiter.exited, 'the first gate to exit');
      expect(gaveUp.code).toBe(1);
    });
  });
});

describe('fastCapPreload', () => {
  /**
   * The delays a child's setTimeout calls reach the real one with, under
   * `preload`, for calls of 1 s, WAIT_CAP_MS, SMALL_HOLD_CAP_MS and
   * WAIT_CAP_MS, in that order. The 1 s call comes first so that a preload
   * which counted every timer, not just the ones of the cap's length, would
   * skip a different WAIT_CAP_MS call and show in the `skip` row. A recorder
   * loaded first stands in for the real setTimeout, so the preload wraps it.
   */
  function delaysUnder(preload) {
    const dir = makeTempDir('review-gate-delays-');
    write(
      dir,
      'record.cjs',
      [
        'const realSetTimeout = globalThis.setTimeout;',
        'globalThis.delays = [];',
        'globalThis.setTimeout = (fn, ms, ...rest) => {',
        '  globalThis.delays.push(ms);',
        '  return realSetTimeout(fn, ms, ...rest);',
        '};',
      ].join('\n'),
    );
    const script = [
      'globalThis.delays.length = 0;',
      `for (const ms of [1000, ${WAIT_CAP_MS}, ${SMALL_HOLD_CAP_MS}, ${WAIT_CAP_MS}])`,
      '  clearTimeout(setTimeout(() => {}, ms));',
      'console.log(JSON.stringify(globalThis.delays));',
    ].join('\n');
    const child = spawnSync(
      process.execPath,
      [
        '--require',
        path.join(dir, 'record.cjs'),
        '--require',
        preload,
        '-e',
        script,
      ],
      { encoding: 'utf8' },
    );
    expect(child.stderr).toBe('');
    expect(child.status).toBe(0);
    return JSON.parse(child.stdout);
  }

  it.each([
    [
      'cuts every wait cap timer, given no cap',
      [],
      [1000, FAST_CAP_MS, SMALL_HOLD_CAP_MS, FAST_CAP_MS],
    ],
    [
      'cuts only the cap it is given',
      [SMALL_HOLD_CAP_MS],
      [1000, WAIT_CAP_MS, FAST_CAP_MS, WAIT_CAP_MS],
    ],
    [
      'leaves the first `skip` timers of that cap alone, and cuts the rest',
      [WAIT_CAP_MS, 1],
      [1000, WAIT_CAP_MS, SMALL_HOLD_CAP_MS, FAST_CAP_MS],
    ],
  ])('%s', (_what, args, delays) => {
    expect(delaysUnder(fastCapPreload(...args))).toEqual(delays);
  });
});
