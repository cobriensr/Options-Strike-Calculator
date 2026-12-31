// @vitest-environment node

/**
 * The full-gate push guard (scripts/_lib/full-gate-push.mjs), which
 * .githooks/pre-push runs through scripts/pre-push.mjs. Nothing here pushes
 * through the hook (that is pre-push.test.mjs): `main` is called with the push
 * text, over a scratch repo with real git, because what it decides rests on
 * diffs, trees and reverts. Lines of the record are added with `addFullSeal`,
 * the function the gate adds its own with.
 *
 * Two failures matter: a push of a gate file no full gate tested going through,
 * and a fine push refused, which costs someone a full gate. There is no
 * override, so both are pinned.
 *
 * Spec: docs/superpowers/specs/2026-12-30-gate-reach-and-branch-gates-design.md,
 * 2.3 and Phase 3.
 */
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fullGateCovers, main } from './full-gate-push.mjs';
import { addFullSeal, FULL_SEALS_FILE } from './full-gate-record.mjs';
import { git as moduleGit, runGit } from './git-run.mjs';
import {
  commitOn,
  mergeOn,
  pushLine,
  seededRepo,
  writeFiles,
} from './push-repo.fixtures.mjs';
import {
  cleanEnv,
  git,
  makeTempDir,
  setupScratchGit,
} from './scratch-git.fixtures.mjs';

// The real git runners, wrapped so one test can fail a single git call, which a
// healthy repo won't do on demand, and another can read every call's arguments.
vi.mock('./git-run.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    git: vi.fn(actual.git),
    runGit: vi.fn(actual.runGit),
  };
});

setupScratchGit();

const ZERO = '0'.repeat(40);
/** An object id no scratch repo holds. */
const MADE_UP = 'f'.repeat(40);

/** A refusal's first line, and what it adds when it lists files of the push. */
const REFUSED = 'full-gate-push: push to main refused.';
const UNTESTED =
  " These files still need a full gate, run on all of the push's gate and config files together:";
const ALSO_RAN =
  "The closest full gate also ran with these, which the push doesn't have that way. Before the next one, commit them, take them out, or, if they came from main, rebase onto origin/main:";
const WAY_OUT =
  'Run `npm run review -- --full` in a checkout of the pushed commit, then push again. A clean `git revert` of a commit on main needs no gate, unless the push has a merge commit or drops a commit of main: then rebase onto origin/main first.';

/** A package.json whose `version` and `zod` lines sit far apart. */
const PACKAGE = [
  '{',
  '  "name": "scratch",',
  '  "version": "1.0.0",',
  '  "private": true,',
  '  "type": "module",',
  '  "scripts": {',
  '    "build": "vite build",',
  '    "test": "vitest"',
  '  },',
  '  "keywords": [],',
  '  "license": "ISC",',
  '  "dependencies": {',
  '    "zod": "4.0.0"',
  '  }',
  '}',
  '',
].join('\n');

/** PACKAGE with its version, and optionally its zod line, changed. */
const pkg = (version, zod = '4.0.0') =>
  PACKAGE.replace('"version": "1.0.0"', `"version": "${version}"`).replace(
    '"zod": "4.0.0"',
    `"zod": "${zod}"`,
  );

const BASE_FILES = {
  'package.json': PACKAGE,
  'package-lock.json': '{ "lockfileVersion": 3 }\n',
  'vite.config.ts': 'export default {};\n',
  'vitest.shard.config.ts': 'export default {};\n',
  'api/x.ts': 'export const x = 1;\n',
  'docs/a.md': 'a doc\n',
  '.githooks/pre-commit': '#!/bin/sh\nexit 0\n',
};

let repo;
let base;

beforeAll(() => {
  ({ repo, base } = seededRepo('fgp-', BASE_FILES));
  // What `git fetch` leaves: the ref a main the remote lacks is measured from.
  git(repo, 'update-ref', 'refs/remotes/origin/main', base);
});

const recordFile = () => path.join(repo, '.git', FULL_SEALS_FILE);

afterEach(() => {
  // Every test starts with no record, and origin/main at the base.
  rmSync(recordFile(), { recursive: true, force: true });
  git(repo, 'update-ref', 'refs/remotes/origin/main', base);
  vi.mocked(runGit).mockReset();
  vi.mocked(moduleGit).mockReset();
});

const treeOf = (rev) => git(repo, 'rev-parse', `${rev}^{tree}`);

/** A line on the record for the tree of `rev`, as a full gate would add it. */
function gated(rev, paths, { tree = treeOf(rev), commonDir } = {}) {
  addFullSeal(commonDir ?? path.join(repo, '.git'), {
    v: 1,
    tree,
    sealedAt: '2026-01-02T03:04:05.000Z',
    worktree: repo,
    paths,
  });
}

/**
 * `main` over the given pre-push lines, pointed at the scratch repo as git
 * points a hook at its own (GIT_DIR, GIT_WORK_TREE). The exit code and all it
 * wrote to stderr.
 */
function runMain(
  lines,
  { gitDir = path.join(repo, '.git'), tree = repo } = {},
) {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const code = main({
      pushText: lines.map((line) => `${line}\n`).join(''),
      env: cleanEnv({ GIT_DIR: gitDir, GIT_WORK_TREE: tree }),
    });
    const output = errors.mock.calls.map((call) => call.join(' ')).join('\n');
    return { code, output };
  } finally {
    errors.mockRestore();
  }
}

const PASSES = { code: 0, output: '' };

/** A commit on `parent` with this message, writing `changes`; its sha. */
function commitWith(parent, changes, message) {
  git(repo, 'checkout', '-q', '--detach', parent);
  writeFiles(repo, changes);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '--allow-empty', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

/** git's own `git revert` of each of `commits` in turn, on `parent`. */
function revertOn(parent, ...commits) {
  git(repo, 'checkout', '-q', '--detach', parent);
  for (const commit of commits) git(repo, 'revert', '--no-edit', commit);
  return git(repo, 'rev-parse', 'HEAD');
}

/** A revert that conflicts, fixed by hand with `resolution`, then committed. */
function handRevertOn(parent, commit, resolution) {
  git(repo, 'checkout', '-q', '--detach', parent);
  expect(() => git(repo, 'revert', '--no-edit', commit)).toThrow(
    /could not revert/,
  );
  writeFiles(repo, resolution);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '--no-edit');
  return git(repo, 'rev-parse', 'HEAD');
}

/** The message body a revert of `commit` writes. */
const revertMessage = (commit, subject = 'Revert something') =>
  `${subject}\n\nThis reverts commit ${commit}.`;

describe('a push with no gate file', () => {
  it('goes through with no record, and prints nothing', () => {
    const tip = commitOn(repo, base, {
      'api/x.ts': 'export const x = 2;\n',
      'docs/a.md': 'a doc, changed\n',
    });

    expect(runMain([pushLine(tip, base)])).toEqual(PASSES);
  });

  it.each([
    ['to a branch', 'refs/heads/topic'],
    ['of a tag', 'refs/tags/v1'],
  ])('goes through for a push %s, whatever it changes', (_what, remoteRef) => {
    const tip = commitOn(repo, base, { 'package.json': pkg('1.0.1') });

    expect(runMain([pushLine(tip, base, remoteRef)])).toEqual(PASSES);
  });

  it('goes through for a push that deletes main', () => {
    expect(runMain([pushLine(ZERO, base)])).toEqual(PASSES);
  });

  it("goes through for a merge of main that leaves no gate file different from the remote's", () => {
    const branch = commitOn(repo, base, { 'api/x.ts': 'mine\n' });
    const mainSide = commitOn(repo, base, { 'package.json': pkg('1.0.1') });
    const tip = mergeOn(repo, branch, mainSide);

    expect(runMain([pushLine(tip, mainSide)])).toEqual(PASSES);
  });
});

describe('the refusal', () => {
  it('gives the reason, the files and the command when there is no record at all', () => {
    const tip = commitOn(repo, base, { 'package.json': pkg('1.0.1') });

    expect(runMain([pushLine(tip, base)])).toEqual({
      code: 1,
      output: [`${REFUSED}${UNTESTED}`, '  package.json', WAY_OUT].join('\n'),
    });
  });

  it('lists what the closest record did not test as pushed, and what it ran with that the push lacks', () => {
    const gate = commitOn(repo, base, {
      'package.json': pkg('1.0.1'),
      'stray.txt': 'untracked while it ran\n',
    });
    gated(gate, ['package.json', 'stray.txt']);
    const tip = commitOn(repo, base, { 'package.json': pkg('1.0.2') });

    expect(runMain([pushLine(tip, base)])).toEqual({
      code: 1,
      output: [
        `${REFUSED}${UNTESTED}`,
        '  package.json',
        ALSO_RAN,
        '  stray.txt',
        WAY_OUT,
      ].join('\n'),
    });
  });

  it.each([
    [
      'vite.config.ts, edited and never committed',
      { 'vite.config.ts': 'export default { edited: true };\n' },
      'vite.config.ts',
    ],
    [
      'stray.txt, untracked during the gate',
      { 'stray.txt': 'a note\n' },
      'stray.txt',
    ],
  ])(
    'says the gate ran with %s, when the push holds the rest as tested',
    (_what, extra, listed) => {
      const changes = { 'package.json': pkg('1.0.1') };
      const gate = commitOn(repo, base, { ...changes, ...extra });
      gated(gate, ['package.json', listed]);
      const tip = commitOn(repo, base, changes);

      expect(runMain([pushLine(tip, base)])).toEqual({
        code: 1,
        output: [REFUSED, ALSO_RAN, `  ${listed}`, WAY_OUT].join('\n'),
      });
    },
  );
});

describe('the record', () => {
  it('lets through files a recorded gate ran on as they are pushed', () => {
    const tip = commitOn(repo, base, {
      'package.json': pkg('1.0.1'),
      'notes.txt': 'a file in no area\n',
    });
    gated(tip, ['notes.txt', 'package.json']);

    expect(runMain([pushLine(tip, base)])).toEqual(PASSES);
  });

  it.each([
    ['written from a linked worktree and read from the main one', false],
    ['written in the main folder and read from a linked worktree', true],
  ])('is one for every worktree: %s', (_what, fromLinked) => {
    const linked = path.join(makeTempDir('fgp-linked-'), 'linked');
    git(repo, 'worktree', 'add', '-q', '--detach', linked, base);
    const tip = commitOn(repo, base, { 'package.json': pkg('1.0.1') });
    const commonDir = git(
      linked,
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    );
    gated(tip, ['package.json'], fromLinked ? {} : { commonDir });

    const options = fromLinked
      ? {
          gitDir: git(linked, 'rev-parse', '--absolute-git-dir'),
          tree: linked,
        }
      : {};
    expect(runMain([pushLine(tip, base)], options)).toEqual(PASSES);
  });

  it('covers commits cherry-picked onto another base, whose ids all differ', () => {
    const gate = commitOn(repo, base, { 'package.json': pkg('1.0.1') });
    gated(gate, ['package.json']);
    const otherBase = commitOn(repo, base, { 'api/x.ts': 'another base\n' });
    git(repo, 'checkout', '-q', '--detach', otherBase);
    git(repo, 'cherry-pick', gate);
    const tip = git(repo, 'rev-parse', 'HEAD');
    expect(tip).not.toBe(gate);
    expect(treeOf(tip)).not.toBe(treeOf(gate));

    expect(runMain([pushLine(tip, otherBase)])).toEqual(PASSES);
  });

  it("covers a branch rebased over a gate file that changed on the remote's main", () => {
    const gate = commitOn(repo, base, { 'package.json': pkg('1.0.1') });
    gated(gate, ['package.json']);
    const remoteMain = commitOn(repo, base, {
      'vite.config.ts': 'export default { theirs: true };\n',
    });
    const tip = commitOn(repo, remoteMain, { 'package.json': pkg('1.0.1') });

    expect(runMain([pushLine(tip, remoteMain)])).toEqual(PASSES);
  });

  it('takes no two records together: package.json from one gate and the lockfile from another', () => {
    const one = commitOn(repo, base, { 'package.json': pkg('1.0.1') });
    const two = commitOn(repo, base, { 'package-lock.json': '{ "two": 1 }\n' });
    gated(one, ['package.json']);
    gated(two, ['package-lock.json']);
    const tip = commitOn(repo, base, {
      'package.json': pkg('1.0.1'),
      'package-lock.json': '{ "two": 1 }\n',
    });

    // A recorded gate did run on package.json as it is pushed, so the refusal
    // says what is missing: one gate over both files.
    expect(runMain([pushLine(tip, base)])).toEqual({
      code: 1,
      output: [`${REFUSED}${UNTESTED}`, '  package.json', WAY_OUT].join('\n'),
    });
  });

  it('refuses a gate file edited in a later commit than the gate saw', () => {
    const gate = commitOn(repo, base, { 'package.json': pkg('1.0.1') });
    gated(gate, ['package.json']);
    const tip = commitOn(repo, gate, { 'package.json': pkg('1.0.2') });

    const { code, output } = runMain([pushLine(tip, base)]);

    expect(code).toBe(1);
    expect(output).toContain(`${UNTESTED}\n  package.json\n`);
  });

  it('refuses a change of mode alone, until a record has the new mode', () => {
    git(repo, 'checkout', '-q', '--detach', base);
    chmodSync(path.join(repo, '.githooks', 'pre-commit'), 0o755);
    git(repo, 'update-index', '--chmod=+x', '.githooks/pre-commit');
    git(repo, 'commit', '-q', '-m', 'mode only');
    const tip = git(repo, 'rev-parse', 'HEAD');
    expect(treeOf(tip)).not.toBe(treeOf(base));
    gated(base, ['.githooks/pre-commit']);

    const { code, output } = runMain([pushLine(tip, base)]);
    expect(code).toBe(1);
    expect(output).toContain('\n  .githooks/pre-commit\n');

    gated(tip, ['.githooks/pre-commit']);
    expect(runMain([pushLine(tip, base)])).toEqual(PASSES);
  });

  it('refuses a deleted gate file that the recorded tree still has', () => {
    const tip = commitOn(repo, base, { 'vitest.shard.config.ts': null });
    gated(base, []);

    const { code, output } = runMain([pushLine(tip, base)]);

    expect(code).toBe(1);
    expect(output).toContain('\n  vitest.shard.config.ts\n');
  });

  it('lets a deleted gate file through when the recorded tree lacks it too', () => {
    const tip = commitOn(repo, base, { 'vitest.shard.config.ts': null });
    const gate = commitOn(repo, tip, { 'api/x.ts': 'during\n' });
    gated(gate, ['vitest.shard.config.ts']);

    expect(runMain([pushLine(tip, base)])).toEqual(PASSES);
  });

  it('counts a tree git has pruned as no record, with no git error in the text', () => {
    const tip = commitOn(repo, base, { 'package.json': pkg('1.0.1') });
    gated(tip, ['package.json'], { tree: MADE_UP });

    expect(runMain([pushLine(tip, base)])).toEqual({
      code: 1,
      output: [`${REFUSED}${UNTESTED}`, '  package.json', WAY_OUT].join('\n'),
    });
  });

  it.each([
    ['older', ['one', 'three']],
    ['newer', ['three', 'one']],
  ])(
    'lists the fewest paths a record missed, with that record the %s one',
    (_what, order) => {
      const changes = {
        'package.json': pkg('1.0.1'),
        'package-lock.json': '{ "two": 1 }\n',
        'vite.config.ts': 'export default { three: true };\n',
      };
      const records = {
        one: commitOn(repo, base, {
          'package.json': changes['package.json'],
          'package-lock.json': changes['package-lock.json'],
        }),
        three: commitOn(repo, base, { 'api/x.ts': 'none of the three\n' }),
      };
      for (const name of order) gated(records[name], []);
      const tip = commitOn(repo, base, changes);

      expect(runMain([pushLine(tip, base)])).toEqual({
        code: 1,
        output: [`${REFUSED}${UNTESTED}`, '  vite.config.ts', WAY_OUT].join(
          '\n',
        ),
      });
    },
  );

  it.each([
    ['package.json', 'package-lock.json'],
    ['package-lock.json', 'package.json'],
  ])(
    'compares with the newer of two records that miss as many: %s tested, then %s',
    (older, newer) => {
      const changes = {
        'package.json': pkg('1.0.1'),
        'package-lock.json': '{ "two": 1 }\n',
      };
      for (const file of [older, newer]) {
        gated(commitOn(repo, base, { [file]: changes[file] }), []);
      }
      const tip = commitOn(repo, base, changes);

      // The newer record tested `newer`, so what it missed is the other.
      expect(runMain([pushLine(tip, base)]).output.split('\n')).toEqual([
        `${REFUSED}${UNTESTED}`,
        `  ${older}`,
        WAY_OUT,
      ]);
    },
  );

  it('is covered by an older record when a newer one misses', () => {
    const tip = commitOn(repo, base, { 'package.json': pkg('1.0.1') });
    gated(tip, ['package.json']);
    gated(base, []);

    expect(runMain([pushLine(tip, base)])).toEqual(PASSES);
  });
});

describe('fullGateCovers', () => {
  /** What git runs with for the scratch repo, as `runMain` gives it. */
  const env = () =>
    cleanEnv({ GIT_DIR: path.join(repo, '.git'), GIT_WORK_TREE: repo });
  const covers = (files, treeish) => fullGateCovers(files, treeish, env());

  it('is true when one record holds the files as a commit, or its tree, has them', () => {
    const tip = commitOn(repo, base, {
      'package.json': pkg('1.0.1'),
      'api/x.ts': 'export const x = 2;\n',
    });
    gated(tip, ['package.json']);

    expect(covers(['package.json'], tip)).toBe(true);
    expect(covers(['package.json'], treeOf(tip))).toBe(true);
  });

  it('is false when a file differs from what the record holds', () => {
    gated(commitOn(repo, base, { 'package.json': pkg('1.0.1') }), [
      'package.json',
    ]);
    const tip = commitOn(repo, base, { 'package.json': pkg('1.0.2') });

    expect(covers(['package.json'], tip)).toBe(false);
  });

  it('is false with no record', () => {
    const tip = commitOn(repo, base, { 'package.json': pkg('1.0.1') });

    expect(covers(['package.json'], tip)).toBe(false);
  });

  it("is false when a path on the record's own line differs, asked about or not", () => {
    gated(
      commitOn(repo, base, {
        'package.json': pkg('1.0.1'),
        'vite.config.ts': 'export default { theirs: true };\n',
      }),
      ['package.json', 'vite.config.ts'],
    );
    const tip = commitOn(repo, base, { 'package.json': pkg('1.0.1') });

    expect(covers(['package.json'], tip)).toBe(false);
  });

  it('throws when the record cannot be read', () => {
    const tip = commitOn(repo, base, { 'package.json': pkg('1.0.1') });
    mkdirSync(recordFile());

    expect(() => covers(['package.json'], tip)).toThrow(/EISDIR/);
  });
});

describe('what the push is compared with', () => {
  it("refuses a force push that drops a gate file's change from the remote's main", () => {
    const theirs = commitOn(repo, base, { 'package.json': pkg('1.0.1') });
    const tip = commitOn(repo, base, { 'api/x.ts': 'mine\n' });

    const { code, output } = runMain([pushLine(tip, theirs)]);

    expect(code).toBe(1);
    expect(output).toContain('\n  package.json\n');
  });

  it('refuses a gate file on a remote with no main until a record covers it', () => {
    const tip = commitOn(repo, base, { 'package.json': pkg('1.0.1') });

    const { code, output } = runMain([pushLine(tip, ZERO)]);
    expect(code).toBe(1);
    expect(output).toContain('\n  package.json\n');

    gated(tip, ['package.json']);
    expect(runMain([pushLine(tip, ZERO)])).toEqual(PASSES);
  });

  it('takes a new main from the fork point: what origin/main gained since is not this push', () => {
    const gained = commitOn(repo, base, { 'package.json': pkg('1.0.1') });
    git(repo, 'update-ref', 'refs/remotes/origin/main', gained);
    const tip = commitOn(repo, base, { 'api/x.ts': 'mine\n' });

    expect(runMain([pushLine(tip, ZERO)])).toEqual(PASSES);
  });

  it("refuses, saying to fetch, when the remote's main is a commit this clone lacks", () => {
    const tip = commitOn(repo, base, { 'api/x.ts': 'mine\n' });

    const { code, output } = runMain([pushLine(tip, MADE_UP)]);

    expect(code).toBe(1);
    expect(output).toContain(REFUSED);
    expect(output).toContain('run `git fetch origin`');
    expect(output).toContain(MADE_UP);
  });

  it('reads the commits as they are pushed, not through a replace ref', () => {
    const tip = commitOn(repo, base, { 'package.json': pkg('1.0.1') });
    git(repo, 'replace', tip, base);
    try {
      expect(runMain([pushLine(tip, base)]).code).toBe(1);
    } finally {
      git(repo, 'replace', '-d', tip);
    }
  });
});

describe('when it cannot tell', () => {
  it('throws, which refuses the push, when the record cannot be read', () => {
    const tip = commitOn(repo, base, { 'package.json': pkg('1.0.1') });
    mkdirSync(recordFile());

    expect(() => runMain([pushLine(tip, base)])).toThrow(/EISDIR/);
  });

  it('throws when git cannot diff the push, as for a local commit this clone does not have', () => {
    expect(() => runMain([pushLine(MADE_UP, base)])).toThrow(/git .*diff/);
  });
});

describe('a clean revert', () => {
  /** A commit on main that bumps package.json's version. */
  const bumped = (on = base, version = '1.0.1') =>
    commitOn(repo, on, { 'package.json': pkg(version) });

  it('goes through with no record', () => {
    const c1 = bumped();

    expect(runMain([pushLine(revertOn(c1, c1), c1)])).toEqual(PASSES);
  });

  it('goes through after a later commit on main edited another part of the file', () => {
    const c1 = bumped();
    const c2 = commitOn(repo, c1, { 'package.json': pkg('1.0.1', '4.1.0') });

    expect(runMain([pushLine(revertOn(c2, c1), c2)])).toEqual(PASSES);
  });

  it('goes through when one push holds two, newest first, on the same line', () => {
    const c1 = bumped();
    const c2 = bumped(c1, '1.0.2');

    expect(runMain([pushLine(revertOn(c2, c2, c1), c2)])).toEqual(PASSES);
  });

  it('goes through when the conflict was in a file that needs no gate', () => {
    const c1 = commitOn(repo, base, {
      'package.json': pkg('1.0.1'),
      'api/x.ts': 'one\n',
    });
    const c2 = commitOn(repo, c1, { 'api/x.ts': 'two\n' });
    const tip = handRevertOn(c2, c1, { 'api/x.ts': 'resolved\n' });

    expect(runMain([pushLine(tip, c2)])).toEqual(PASSES);
  });

  it('goes through on a remote with no main, for a commit on origin/main', () => {
    const c1 = bumped();
    git(repo, 'update-ref', 'refs/remotes/origin/main', c1);

    expect(runMain([pushLine(revertOn(c1, c1), ZERO)])).toEqual(PASSES);
  });

  it('leaves the other gate files to the record, and lists only those', () => {
    const c1 = bumped();
    const tip = commitOn(repo, revertOn(c1, c1), {
      'vite.config.ts': 'export default { mine: true };\n',
    });

    expect(runMain([pushLine(tip, c1)]).output).toBe(
      [`${REFUSED}${UNTESTED}`, '  vite.config.ts', WAY_OUT].join('\n'),
    );
    // A record that never held package.json as the revert leaves it.
    const gate = commitOn(repo, c1, {
      'vite.config.ts': 'export default { mine: true };\n',
    });
    gated(gate, ['vite.config.ts']);
    expect(runMain([pushLine(tip, c1)])).toEqual(PASSES);
  });
});

describe("a revert in a push that is not a straight line on the remote's main", () => {
  /** A commit on main that bumps package.json's version. */
  const bumped = (on = base, version = '1.0.1') =>
    commitOn(repo, on, { 'package.json': pkg(version) });

  /** Refused, with package.json as the one file that needs a gate. */
  const REFUSED_FOR_PACKAGE = {
    code: 1,
    output: [`${REFUSED}${UNTESTED}`, '  package.json', WAY_OUT].join('\n'),
  };

  it('is not exempt when a merge of main keeps the reverted file over what main did to it since', () => {
    const c1 = bumped();
    const reverted = revertOn(c1, c1);
    const c2 = commitOn(repo, c1, {
      'package.json': pkg('1.0.2'),
      'package-lock.json': '{ "after": "the revert" }\n',
    });
    // The merge takes main's lockfile and keeps the branch's package.json, so
    // it differs from its first parent in the lockfile alone.
    git(repo, 'checkout', '-q', '--detach', reverted);
    git(repo, 'merge', '-q', '--no-ff', '-X', 'ours', '-m', 'merge main', c2);
    const tip = git(repo, 'rev-parse', 'HEAD');

    expect(runMain([pushLine(tip, c2)])).toEqual(REFUSED_FOR_PACKAGE);
  });

  it("is not exempt in a force push that drops a commit of the remote's main on the same file", () => {
    const c1 = bumped();
    const theirs = commitOn(repo, c1, {
      'package.json': pkg('1.0.1', '4.1.0'),
    });

    expect(runMain([pushLine(revertOn(c1, c1), theirs)])).toEqual(
      REFUSED_FOR_PACKAGE,
    );
  });

  it('is not exempt on a remote with no main, when the push is not on top of origin/main', () => {
    const c1 = bumped();
    const theirs = commitOn(repo, c1, {
      'package.json': pkg('1.0.1', '4.1.0'),
    });
    git(repo, 'update-ref', 'refs/remotes/origin/main', theirs);

    expect(runMain([pushLine(revertOn(c1, c1), ZERO)])).toEqual(
      REFUSED_FOR_PACKAGE,
    );
  });

  it('is not exempt behind a clean merge of main that touches no gate file the push changes', () => {
    const c1 = bumped();
    const reverted = revertOn(c1, c1);
    const c2 = commitOn(repo, c1, { 'api/x.ts': 'main moved on\n' });
    const tip = mergeOn(repo, reverted, c2);

    expect(runMain([pushLine(tip, c2)])).toEqual(REFUSED_FOR_PACKAGE);
  });

  it('is exempt once rebased instead of merged, after main edited another part of the file', () => {
    const c1 = bumped();
    const reverted = revertOn(c1, c1);
    const c2 = commitOn(repo, c1, { 'package.json': pkg('1.0.1', '4.1.0') });
    const merged = mergeOn(repo, reverted, c2);
    git(repo, 'checkout', '-q', '--detach', reverted);
    git(repo, 'rebase', '-q', c2);
    const rebased = git(repo, 'rev-parse', 'HEAD');

    expect(runMain([pushLine(merged, c2)])).toEqual(REFUSED_FOR_PACKAGE);
    expect(runMain([pushLine(rebased, c2)])).toEqual(PASSES);
  });
});

describe('what is not a clean revert', () => {
  /** A commit on main that bumps package.json's version. */
  const bumped = (on = base, version = '1.0.1') =>
    commitOn(repo, on, { 'package.json': pkg(version) });

  /** The push of `tip` over `remote` is refused and lists `file`. */
  function refusedFor(tip, remote, file = 'package.json') {
    const { code, output } = runMain([pushLine(tip, remote)]);
    expect(code).toBe(1);
    expect(output).toContain(`\n  ${file}\n`);
  }

  it('an ordinary commit that edits the file beside a clean revert', () => {
    const c1 = bumped();
    const tip = commitOn(repo, revertOn(c1, c1), {
      'package.json': pkg('1.0.0', '4.1.0'),
    });

    refusedFor(tip, c1);
  });

  it('a revert that conflicted in the file and was fixed by hand', () => {
    const c1 = bumped();
    const c2 = bumped(c1, '1.0.2');
    const tip = handRevertOn(c2, c1, { 'package.json': pkg('1.0.0-hand') });

    refusedFor(tip, c2);
  });

  it('a conflict fixed by keeping what git left there: the file came back after main deleted it', () => {
    const c1 = commitOn(repo, base, {
      'vitest.shard.config.ts': 'export default { one: true };\n',
    });
    const c2 = commitOn(repo, c1, { 'vitest.shard.config.ts': null });
    const tip = handRevertOn(c2, c1, {});

    refusedFor(tip, c2, 'vitest.shard.config.ts');
  });

  it('a revert of a revert', () => {
    const c1 = bumped();
    const reverted = revertOn(c1, c1);

    refusedFor(revertOn(reverted, reverted), reverted);
  });

  it('a revert of a commit that is only in this push', () => {
    const first = bumped();
    const second = commitOn(repo, first, {
      'package.json': pkg('1.0.1', '4.1.0'),
    });

    refusedFor(revertOn(second, second), base);
  });

  it("a revert that names a commit the remote's main does not have", () => {
    const side = commitOn(repo, base, { 'package.json': pkg('1.0.1') });
    const onMain = commitOn(repo, base, {
      'package.json': pkg('1.0.1'),
      'api/x.ts': 'main\n',
    });
    const tip = commitWith(
      onMain,
      { 'package.json': PACKAGE },
      revertMessage(side),
    );

    refusedFor(tip, onMain);
  });

  it('an old version brought back by an ordinary commit', () => {
    const c1 = bumped();

    refusedFor(commitOn(repo, c1, { 'package.json': PACKAGE }), c1);
  });

  it('an ordinary commit whose message quotes the revert line, with other content', () => {
    const c1 = bumped();
    const tip = commitWith(
      c1,
      { 'package.json': pkg('1.0.1', '4.1.0') },
      revertMessage(c1, 'Explain an earlier revert'),
    );

    refusedFor(tip, c1);
  });

  it('a commit with two revert lines', () => {
    const c1 = bumped();
    const tip = commitWith(
      c1,
      { 'package.json': PACKAGE },
      `${revertMessage(c1)}\nThis reverts commit ${c1}.`,
    );

    refusedFor(tip, c1);
  });

  it('a merge commit that carries the revert line', () => {
    const c1 = bumped();
    const side = commitOn(repo, c1, { 'api/x.ts': 'side\n' });
    git(repo, 'checkout', '-q', '--detach', c1);
    git(repo, 'merge', '-q', '--no-ff', '--no-commit', side);
    writeFiles(repo, { 'package.json': PACKAGE });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', revertMessage(c1));

    refusedFor(git(repo, 'rev-parse', 'HEAD'), c1);
  });

  it('a revert of a merge commit', () => {
    const mainSide = commitOn(repo, base, { 'api/x.ts': 'main\n' });
    const side = commitOn(repo, base, { 'package.json': pkg('1.0.1') });
    const merged = mergeOn(repo, mainSide, side);
    git(repo, 'checkout', '-q', '--detach', merged);
    git(repo, 'revert', '--no-edit', '-m', '1', merged);

    refusedFor(git(repo, 'rev-parse', 'HEAD'), merged);
  });

  it('a revert of the first commit, which has no parent', () => {
    const first = git(repo, 'rev-list', '--max-parents=0', base);
    const tip = revertOn(base, first);

    refusedFor(tip, base, '.gitignore');
  });

  it('a revert line that names no commit this clone has', () => {
    const c1 = bumped();
    const tip = commitWith(
      c1,
      { 'package.json': PACKAGE },
      revertMessage(MADE_UP),
    );

    refusedFor(tip, c1);
  });

  it("a gate file no pushed commit changed: a force push that drops the remote's commit", () => {
    const c0 = commitOn(repo, base, { 'api/x.ts': 'zero\n' });
    const theirs = bumped(c0);

    refusedFor(revertOn(c0, c0), theirs);
  });

  it('throws when git merge-tree fails, and does not read that as a conflict', async () => {
    const c1 = bumped();
    const tip = revertOn(c1, c1);
    const actual = await vi.importActual('./git-run.mjs');
    vi.mocked(runGit).mockImplementation((args, env, options) =>
      args.includes('merge-tree')
        ? { status: 128, stdout: '', stderr: 'fatal: made up' }
        : actual.runGit(args, env, options),
    );

    expect(() => runMain([pushLine(tip, c1)])).toThrow(
      /git .*merge-tree.*: fatal: made up/,
    );
  });
});

describe('the git calls', () => {
  it('all read the objects as they are pushed', () => {
    const c1 = commitOn(repo, base, { 'package.json': pkg('1.0.1') });
    git(repo, 'update-ref', 'refs/remotes/origin/main', c1);
    const tip = commitOn(repo, revertOn(c1, c1), {
      'vite.config.ts': 'export default { mine: true };\n',
    });
    gated(tip, ['vite.config.ts']);
    vi.mocked(moduleGit).mockClear();
    vi.mocked(runGit).mockClear();

    // A remote with no main, so the fork point is asked for too.
    expect(runMain([pushLine(tip, ZERO)])).toEqual(PASSES);

    const calls = [
      ...vi.mocked(moduleGit).mock.calls,
      ...vi.mocked(runGit).mock.calls,
    ].map(([args]) => args);
    for (const args of calls) expect(args[0]).toBe('--no-replace-objects');
    // Every kind of call the guard makes was among them.
    expect([...new Set(calls.map((args) => args[1]))].sort()).toEqual([
      'cat-file',
      'diff',
      'log',
      'merge-base',
      'merge-tree',
      'rev-parse',
    ]);
  });
});
