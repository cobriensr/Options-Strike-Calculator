// @vitest-environment node

/**
 * The pre-push entry: scripts/_lib/pre-push.mjs, which .githooks/pre-push runs
 * through scripts/pre-push.mjs, and the hook file itself.
 *
 * `main` is checked with each guard's module replaced by `vi.mock`, so a guard
 * can refuse, throw or reject on demand and the entry's own rules show: it reads
 * git's stdin once, runs every guard on that text even after one refuses, and
 * refuses the push when a guard refuses, throws or rejects, or when stdin
 * cannot be read. The guards' own rules have their own test files
 * (nightly-push-window.test.mjs, uw-stream-push-window.test.mjs,
 * full-gate-push.test.mjs).
 *
 * The last group pushes to a bare scratch remote through the real hook, with a
 * fixed clock in the hook's node process (hookedPush in
 * push-repo.fixtures.mjs), to prove the hook finds the entry, the entry reads
 * git's stdin, the real guards run on it, and git stops the push on the exit
 * code. The unit tests mock the guards, so this is the only place they run
 * together. The node-missing line is pushed through in
 * nightly-push-window.test.mjs.
 *
 * Spec: docs/superpowers/specs/2026-12-22-uw-stream-push-guard-design.md.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { main as fullGateMain } from './full-gate-push.mjs';
import { addFullSeal } from './full-gate-record.mjs';
import { main as nightlyMain } from './nightly-push-window.mjs';
import { main, PUSH_GUARDS } from './pre-push.mjs';
import {
  addBareRemote,
  commitOn,
  hookedPush,
  seededRepo,
} from './push-repo.fixtures.mjs';
import { git, setupScratchGit } from './scratch-git.fixtures.mjs';
import { main as uwStreamMain } from './uw-stream-push-window.mjs';

vi.mock('./full-gate-push.mjs', () => ({ main: vi.fn() }));
vi.mock('./nightly-push-window.mjs', () => ({ main: vi.fn() }));
vi.mock('./uw-stream-push-window.mjs', () => ({ main: vi.fn() }));

setupScratchGit();

// vitest runs from the repo root (same convention as review-gate.fixtures.mjs).
const ROOT = process.cwd();

/** The overrides of the two guards, as the real-hook tests set them. */
const NIGHTLY_BYPASS = 'NIGHTLY_PUSH_WINDOW_OK';
const UW_STREAM_BYPASS = 'UW_STREAM_PUSH_WINDOW_OK';

describe('PUSH_GUARDS', () => {
  it('names each guard by its own message prefix, nightly first', () => {
    expect(PUSH_GUARDS.map((guard) => guard.name)).toEqual([
      'nightly-push-window',
      'uw-stream-push-window',
      'full-gate-push',
    ]);
  });

  it("holds each guard's own main", () => {
    expect(PUSH_GUARDS[0].main).toBe(nightlyMain);
    expect(PUSH_GUARDS[1].main).toBe(uwStreamMain);
    expect(PUSH_GUARDS[2].main).toBe(fullGateMain);
  });
});

describe('main', () => {
  // A line with a non-ASCII ref, so the split of its bytes across two chunks
  // (below) lands inside a character.
  const PUSH_TEXT = `refs/heads/café ${'a'.repeat(40)} refs/heads/main ${'b'.repeat(40)}\n`;
  const ENV = { MADE_UP: 'value' };
  const NOW = new Date('2026-11-24T15:00:00Z');

  let errors;

  beforeEach(() => {
    nightlyMain.mockReset().mockReturnValue(0);
    uwStreamMain.mockReset().mockReturnValue(0);
    fullGateMain.mockReset().mockReturnValue(0);
    errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** git's stdin as a stream in two chunks, split inside the "é". */
  function stdinOfPushText() {
    const bytes = Buffer.from(PUSH_TEXT);
    const inside = bytes.indexOf(0xc3) + 1;
    return Readable.from([bytes.subarray(0, inside), bytes.subarray(inside)]);
  }

  const run = (stdin = stdinOfPushText()) =>
    main({ stdin, env: ENV, now: NOW });

  /** Every line main wrote to stderr, one entry per console.error call. */
  const printed = () => errors.mock.calls.map((call) => call.join(' '));

  it('hands every guard the same text of stdin, the env and the clock', async () => {
    await expect(run()).resolves.toBe(0);

    for (const guard of [nightlyMain, uwStreamMain, fullGateMain]) {
      expect(guard).toHaveBeenCalledTimes(1);
      const [input] = guard.mock.calls[0];
      // Exactly these three keys: no stream, no helper.
      expect(input).toEqual({ pushText: PUSH_TEXT, env: ENV, now: NOW });
      expect(input.env).toBe(ENV);
      expect(input.now).toBe(NOW);
    }
  });

  it('runs the guards in PUSH_GUARDS order, and prints nothing of its own when none refuses', async () => {
    const order = [];
    nightlyMain.mockImplementation(() => {
      order.push('nightly');
      return 0;
    });
    uwStreamMain.mockImplementation(() => {
      order.push('uw-stream');
      return 0;
    });
    fullGateMain.mockImplementation(() => {
      order.push('full-gate');
      return 0;
    });

    await expect(run()).resolves.toBe(0);

    expect(order).toEqual(['nightly', 'uw-stream', 'full-gate']);
    expect(printed()).toEqual([]);
  });

  it.each([
    ['all return 0', 0, 0, 0, 0],
    ['the first refuses', 1, 0, 0, 1],
    ['the second refuses', 0, 1, 0, 1],
    ['the third refuses', 0, 0, 1, 1],
    ['all refuse', 1, 1, 1, 1],
  ])(
    'with %s, runs every guard and returns the verdict',
    async (_label, first, second, third, expected) => {
      nightlyMain.mockReturnValue(first);
      uwStreamMain.mockReturnValue(second);
      fullGateMain.mockReturnValue(third);

      await expect(run()).resolves.toBe(expected);

      expect(nightlyMain).toHaveBeenCalledTimes(1);
      expect(uwStreamMain).toHaveBeenCalledTimes(1);
      expect(fullGateMain).toHaveBeenCalledTimes(1);
      // The guards print their own refusals (mocked here): the entry adds none.
      expect(printed()).toEqual([]);
    },
  );

  it.each([
    ['2', 2],
    ['undefined', undefined],
    ['null', null],
  ])(
    'counts a return of %s as a refusal: only 0 lets a push go',
    async (_label, value) => {
      nightlyMain.mockReturnValue(0);
      uwStreamMain.mockReturnValue(value);

      await expect(run()).resolves.toBe(1);
    },
  );

  it('takes a guard that answers with a promise, as one that answers at once', async () => {
    nightlyMain.mockResolvedValue(1);
    uwStreamMain.mockResolvedValue(0);

    await expect(run()).resolves.toBe(1);
    expect(uwStreamMain).toHaveBeenCalledTimes(1);

    nightlyMain.mockResolvedValue(0);
    uwStreamMain.mockResolvedValue(1);

    await expect(run()).resolves.toBe(1);

    nightlyMain.mockResolvedValue(0);
    uwStreamMain.mockResolvedValue(0);

    await expect(run()).resolves.toBe(0);
  });

  describe('a guard that throws or rejects', () => {
    it('counts a throw from the first guard as a refusal, names the guard, and still runs the second', async () => {
      nightlyMain.mockImplementation(() => {
        throw new Error('boom');
      });

      await expect(run()).resolves.toBe(1);

      expect(printed()).toEqual([
        'pre-push: nightly-push-window failed (boom); push refused',
      ]);
      expect(uwStreamMain).toHaveBeenCalledTimes(1);
      expect(uwStreamMain.mock.calls[0][0].pushText).toBe(PUSH_TEXT);
    });

    it('counts a rejection from the second guard as a refusal, and names the guard', async () => {
      uwStreamMain.mockRejectedValue(new Error('boom'));

      await expect(run()).resolves.toBe(1);

      expect(printed()).toEqual([
        'pre-push: uw-stream-push-window failed (boom); push refused',
      ]);
      expect(nightlyMain).toHaveBeenCalledTimes(1);
    });

    it('refuses with a line for each when all fail, in guard order', async () => {
      nightlyMain.mockRejectedValue(new Error('first'));
      uwStreamMain.mockImplementation(() => {
        throw new Error('second');
      });
      fullGateMain.mockImplementation(() => {
        throw new Error('third');
      });

      await expect(run()).resolves.toBe(1);

      expect(printed()).toEqual([
        'pre-push: nightly-push-window failed (first); push refused',
        'pre-push: uw-stream-push-window failed (second); push refused',
        'pre-push: full-gate-push failed (third); push refused',
      ]);
    });

    it('refuses when one guard throws even though the other returns 0', async () => {
      nightlyMain.mockReturnValue(0);
      uwStreamMain.mockImplementation(() => {
        throw new Error('boom');
      });

      await expect(run()).resolves.toBe(1);
    });

    it.each([
      ['a string', 'plain text', 'plain text'],
      ['a number', 42, '42'],
      ['null', null, 'null'],
    ])(
      'prints String(err) for a thrown non-Error: %s',
      async (_label, thrown, shown) => {
        uwStreamMain.mockImplementation(() => {
          throw thrown;
        });

        await expect(run()).resolves.toBe(1);

        expect(printed()).toEqual([
          `pre-push: uw-stream-push-window failed (${shown}); push refused`,
        ]);
      },
    );
  });

  describe('when stdin cannot be read', () => {
    /** A stream whose first read destroys it with `error`. */
    const failingStdin = (error) =>
      new Readable({
        read() {
          this.destroy(error);
        },
      });

    it('refuses the push, says why, and runs no guard', async () => {
      await expect(run(failingStdin(new Error('boom')))).resolves.toBe(1);

      expect(printed()).toEqual([
        'pre-push: could not read the refs being pushed (boom); push refused',
      ]);
      expect(nightlyMain).not.toHaveBeenCalled();
      expect(uwStreamMain).not.toHaveBeenCalled();
      expect(fullGateMain).not.toHaveBeenCalled();
    });

    it('refuses even though every guard would have let the push go', async () => {
      await expect(run(failingStdin(new Error('EPIPE')))).resolves.toBe(1);
    });
  });
});

describe('.githooks/pre-push in this repo', () => {
  const HOOK = path.join(ROOT, '.githooks', 'pre-push');

  it('is a sh script that execs the entry with git stdin passed through', () => {
    const lines = readFileSync(HOOK, 'utf8').split('\n');

    expect(lines[0]).toBe('#!/bin/sh');
    expect(lines).toContain(
      'exec node "$(dirname "$0")/../scripts/pre-push.mjs"',
    );
  });

  it('skips itself, saying so on stderr, when node is not on the PATH, before it execs', () => {
    const lines = readFileSync(HOOK, 'utf8').split('\n');
    const guard = lines.indexOf(
      "command -v node >/dev/null 2>&1 || { echo 'pre-push: node not found, push guards skipped' >&2; exit 0; }",
    );
    const exec = lines.findIndex((line) => line.startsWith('exec node '));

    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(exec);
  });

  it('is executable in the index, so git runs it on Linux and macOS', () => {
    // Windows ignores the mode (core.fileMode=false); CI's ubuntu checkout
    // skips a 100644 hook with only a hint, and the guards would never run.
    const entry = git(ROOT, 'ls-files', '--stage', '--', '.githooks/pre-push');

    expect(entry).toMatch(/^100755 [0-9a-f]+ 0\t\.githooks\/pre-push$/);
  });
});

describe('git push through the real hook', () => {
  // Times, all on Tue 2026-11-24 (CST, UTC-6). Nightly's run window is
  // 07:15-12:30 UTC; the uw-stream push window is 16:00-16:45 CT.
  /** 09:00 CT: outside both windows. */
  const OUTSIDE_BOTH = new Date('2026-11-24T15:00:00Z');
  /** 16:10 CT: inside the uw-stream push window, outside nightly's run. */
  const IN_BREAK = new Date('2026-11-24T22:10:00Z');
  /** 03:00 CT: inside nightly's run window, outside the uw-stream one. */
  const IN_NIGHTLY_RUN = new Date('2026-11-24T09:00:00Z');

  /** The files a push may change, one commit: what the scratch repo starts from. */
  const BASE_FILES = {
    'nightly/Dockerfile': 'FROM scratch\n',
    'nightly/src/main.py': 'print("main")\n',
    'uw-stream/README.md': 'readme\n',
    'uw-stream/src/main.py': 'print("stream")\n',
    'api/handler.ts': 'export const handler = 1;\n',
    'package.json': '{ "version": "1.0.0" }\n',
  };

  let work;
  let base;
  let branchSeq = 0;

  beforeAll(() => {
    ({ repo: work, base } = seededRepo('pp-work-', BASE_FILES));
  });

  // A fresh bare remote with main at base for every test, so that one test's
  // push never makes the next one's non-fast-forward.
  beforeEach(() => {
    addBareRemote(work, base);
  });

  /** A local branch at a commit on base that writes `changes`; its name. */
  function newBranch(changes) {
    branchSeq += 1;
    const name = `case-${branchSeq}`;
    git(work, 'branch', '-f', name, commitOn(work, base, changes));
    return name;
  }

  const push = (branch, options) => hookedPush(work, `${branch}:main`, options);

  /** What the remote's main points at: "<sha>\trefs/heads/main". */
  const remoteMain = () => git(work, 'ls-remote', 'origin', 'refs/heads/main');

  const sha = (ref) => git(work, 'rev-parse', ref);

  it('stops a uw-stream change pushed outside the push window, names the path, and main never moves', () => {
    const branch = newBranch({ 'uw-stream/src/new_step.py': 'x\n' });

    const result = push(branch, { at: OUTSIDE_BOTH });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('uw-stream-push-window: push refused');
    expect(result.stderr).toContain('uw-stream/src/new_step.py');
    expect(result.stderr).toContain(`${UW_STREAM_BYPASS}=1`);
    expect(result.stderr).not.toContain('nightly-push-window');
    expect(remoteMain()).toContain(base);
  });

  it('lets the same push through in the push window', () => {
    const branch = newBranch({ 'uw-stream/src/new_step.py': 'x\n' });

    const result = push(branch, { at: IN_BREAK });

    expect(result.status).toBe(0);
    expect(remoteMain()).toContain(sha(branch));
  });

  it('lets the same push through outside the push window with the uw-stream override', () => {
    const branch = newBranch({ 'uw-stream/src/new_step.py': 'x\n' });

    const result = push(branch, {
      at: OUTSIDE_BOTH,
      env: { [UW_STREAM_BYPASS]: '1' },
    });

    expect(result.status).toBe(0);
    expect(remoteMain()).toContain(sha(branch));
  });

  it('lets a push that changes neither service through inside the nightly run', () => {
    const branch = newBranch({ 'api/other.ts': 'x\n' });

    const result = push(branch, { at: IN_NIGHTLY_RUN });

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('push refused');
    expect(remoteMain()).toContain(sha(branch));
  });

  it("stops a gate file's change that no full gate tested, and lets it through once one is on record", () => {
    const branch = newBranch({ 'package.json': '{ "version": "1.0.1" }\n' });

    const refused = push(branch, { at: OUTSIDE_BOTH });

    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('full-gate-push: push to main refused.');
    expect(refused.stderr).toContain('\n  package.json\n');
    expect(remoteMain()).toContain(base);

    addFullSeal(path.join(work, '.git'), {
      v: 1,
      tree: sha(`${branch}^{tree}`),
      sealedAt: '2026-01-02T03:04:05.000Z',
      worktree: work,
      paths: ['package.json'],
    });
    const accepted = push(branch, { at: OUTSIDE_BOTH });

    expect(accepted.status).toBe(0);
    expect(accepted.stderr).not.toContain('push refused');
    expect(remoteMain()).toContain(sha(branch));
  });

  describe('one push that changes both nightly/src/ and uw-stream/, inside the nightly run and outside the push window', () => {
    const CHANGES = {
      'nightly/src/new_step.py': 'x\n',
      'uw-stream/src/new_step.py': 'x\n',
    };

    it('prints both refusals, nightly first, and main never moves', () => {
      const branch = newBranch(CHANGES);

      const result = push(branch, { at: IN_NIGHTLY_RUN });

      expect(result.status).not.toBe(0);
      const nightly = result.stderr.indexOf(
        'nightly-push-window: push refused',
      );
      const uwStream = result.stderr.indexOf(
        'uw-stream-push-window: push refused',
      );
      expect(nightly).toBeGreaterThanOrEqual(0);
      expect(uwStream).toBeGreaterThan(nightly);
      expect(result.stderr).toContain('nightly/src/new_step.py');
      expect(result.stderr).toContain('uw-stream/src/new_step.py');
      expect(remoteMain()).toContain(base);
    });

    it('is still refused, by the uw-stream guard alone, with only the nightly override', () => {
      const branch = newBranch(CHANGES);

      const result = push(branch, {
        at: IN_NIGHTLY_RUN,
        env: { [NIGHTLY_BYPASS]: '1' },
      });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('uw-stream-push-window: push refused');
      expect(result.stderr).not.toContain('nightly-push-window');
      expect(remoteMain()).toContain(base);
    });

    it('is still refused, by the nightly guard alone, with only the uw-stream override', () => {
      const branch = newBranch(CHANGES);

      const result = push(branch, {
        at: IN_NIGHTLY_RUN,
        env: { [UW_STREAM_BYPASS]: '1' },
      });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('nightly-push-window: push refused');
      expect(result.stderr).not.toContain('uw-stream-push-window');
      expect(remoteMain()).toContain(base);
    });

    it('goes through with both overrides', () => {
      const branch = newBranch(CHANGES);

      const result = push(branch, {
        at: IN_NIGHTLY_RUN,
        env: { [NIGHTLY_BYPASS]: '1', [UW_STREAM_BYPASS]: '1' },
      });

      expect(result.status).toBe(0);
      expect(remoteMain()).toContain(sha(branch));
    });

    it('is not unlocked by overrides exported in the shell that runs the tests', () => {
      const branch = newBranch(CHANGES);
      const inherited = [NIGHTLY_BYPASS, UW_STREAM_BYPASS].map((name) => [
        name,
        process.env[name],
      ]);
      for (const [name] of inherited) vi.stubEnv(name, '1');

      let result;
      try {
        result = push(branch, { at: IN_NIGHTLY_RUN });
      } finally {
        for (const [name, value] of inherited) vi.stubEnv(name, value);
      }

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('nightly-push-window: push refused');
      expect(result.stderr).toContain('uw-stream-push-window: push refused');
      expect(remoteMain()).toContain(base);
    });
  });
});
