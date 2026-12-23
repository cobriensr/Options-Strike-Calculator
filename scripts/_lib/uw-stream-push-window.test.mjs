// @vitest-environment node

/**
 * The pre-push guard for the uw-stream Railway service
 * (scripts/_lib/uw-stream-push-window.mjs), which .githooks/pre-push runs
 * through scripts/pre-push.mjs. Nothing here pushes through the hook (that is
 * pre-push.test.mjs): `main` is called with the push text and a `now`.
 *
 * The window and the prefix are checked as plain functions. `main` runs
 * against a scratch repo with real git, because the diffs it relies on (a new
 * branch, a deletion, a range, a rename, a merge, a force push) are what the
 * guard exists for; its git code is shared with the nightly guard
 * (scripts/_lib/pushed-paths.mjs, which nightly-push-window.test.mjs also
 * drives), so this file covers how the uw-stream rule uses it.
 *
 * Spec: docs/superpowers/specs/2026-12-22-uw-stream-push-guard-design.md.
 */
import path from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  cleanEnv,
  git,
  initRepo,
  makeTempDir,
  setupScratchGit,
} from './prune-worktrees.fixtures.mjs';
import { pushedPaths, REBASE_ADVICE } from './pushed-paths.mjs';
import {
  commitOn,
  mergeOn,
  pushLine,
  seededRepo,
} from './push-repo.fixtures.mjs';
import { inBreak, main, touchedStreamPaths } from './uw-stream-push-window.mjs';

// The machine's zone for this file: neither Central nor UTC, so a guard that
// read the machine's clock, or UTC, instead of Central would fail the window
// rows on any box, not only on one that runs elsewhere than Chicago. Hoisted
// above the imports because the guard builds its clock when it loads.
const { MACHINE_ZONE, originalTz } = vi.hoisted(() => {
  const originalTz = process.env.TZ;
  process.env.TZ = 'Asia/Tokyo';
  return { MACHINE_ZONE: 'Asia/Tokyo', originalTz };
});

// The real pushedPaths, wrapped so a test can see whether `main` called it:
// the break and the bypass promise to read neither git's lines nor the repo.
vi.mock('./pushed-paths.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, pushedPaths: vi.fn(actual.pushedPaths) };
});

setupScratchGit();

afterAll(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

const BYPASS = 'UW_STREAM_PUSH_WINDOW_OK';
const ZERO = '0'.repeat(40);

/** The two windows, as a refusal words them. */
const WINDOWS =
  '16:00 to 16:45 CT on a weekday, or from Friday 16:00 to Sunday 16:45 CT';

/** What a refusal's last line says about the override. */
const OVERRIDE_RULE =
  "only with the owner's go for this push: a fix for a broken live feed, or a holiday when the market is already closed";

/** Tue 15:00 CT, outside the break, and Tue 16:30 CT, inside it. */
const OUTSIDE_BREAK = new Date('2026-11-24T15:00:00-06:00');
const IN_BREAK = new Date('2026-11-24T16:30:00-06:00');

describe('inBreak', () => {
  // 2026-11-23 is a Monday and CST (UTC-6) holds through that week, so the
  // offsets below are -06:00. A row's label is the Central clock time.
  it.each([
    ['Tue 15:59:59.999', '2026-11-24T15:59:59.999-06:00', false],
    ['Tue 16:00', '2026-11-24T16:00:00-06:00', true],
    ['Tue 16:00:00.001', '2026-11-24T16:00:00.001-06:00', true],
    ['Tue 16:30', '2026-11-24T16:30:00-06:00', true],
    ['Tue 16:44:59.999', '2026-11-24T16:44:59.999-06:00', true],
    ['Tue 16:45', '2026-11-24T16:45:00-06:00', false],
    ['Tue 16:59', '2026-11-24T16:59:00-06:00', false],
    ['Tue 17:00', '2026-11-24T17:00:00-06:00', false],
    ['Tue 23:00', '2026-11-24T23:00:00-06:00', false],
    ['Mon 00:00', '2026-11-23T00:00:00-06:00', false],
    ['Mon 16:00', '2026-11-23T16:00:00-06:00', true],
    ['Mon 16:45', '2026-11-23T16:45:00-06:00', false],
    ['Thu 16:44:59.999', '2026-11-26T16:44:59.999-06:00', true],
    ['Thu 16:45', '2026-11-26T16:45:00-06:00', false],
    ['Fri 15:59:59.999', '2026-11-27T15:59:59.999-06:00', false],
    ['Fri 16:00', '2026-11-27T16:00:00-06:00', true],
    ['Fri 16:45', '2026-11-27T16:45:00-06:00', true],
    ['Fri 23:00', '2026-11-27T23:00:00-06:00', true],
    ['Fri 23:59:59.999', '2026-11-27T23:59:59.999-06:00', true],
    ['Sat 00:00', '2026-11-28T00:00:00-06:00', true],
    ['Sat 12:00', '2026-11-28T12:00:00-06:00', true],
    ['Sat 23:59:59.999', '2026-11-28T23:59:59.999-06:00', true],
    ['Sun 00:00', '2026-11-29T00:00:00-06:00', true],
    ['Sun 10:00', '2026-11-29T10:00:00-06:00', true],
    ['Sun 16:44:59.999', '2026-11-29T16:44:59.999-06:00', true],
    ['Sun 16:45', '2026-11-29T16:45:00-06:00', false],
    ['Sun 23:59', '2026-11-29T23:59:00-06:00', false],
    ['Mon 00:00 after the weekend', '2026-11-30T00:00:00-06:00', false],
  ])('%s CT is in the break: %s', (_label, at, allowed) => {
    expect(inBreak(new Date(at))).toBe(allowed);
  });

  it.each([
    [
      'Sun 16:44:59.999 CDT, the spring-forward Sunday',
      '2026-03-08T16:44:59.999-05:00',
      true,
    ],
    [
      'Sun 16:45 CDT, the spring-forward Sunday',
      '2026-03-08T16:45:00-05:00',
      false,
    ],
    [
      'Sun 16:44:59.999 CST, the fall-back Sunday',
      '2026-11-01T16:44:59.999-06:00',
      true,
    ],
    ['Sun 16:45 CST, the fall-back Sunday', '2026-11-01T16:45:00-06:00', false],
  ])('%s: %s', (_label, at, allowed) => {
    expect(inBreak(new Date(at))).toBe(allowed);
  });

  it.each([
    ['Tue 15:59:59.999 CDT', '2026-07-14T15:59:59.999-05:00', false],
    ['Tue 16:00 CDT', '2026-07-14T16:00:00-05:00', true],
    ['Tue 16:44:59.999 CDT', '2026-07-14T16:44:59.999-05:00', true],
    ['Tue 16:45 CDT', '2026-07-14T16:45:00-05:00', false],
  ])(
    'reads daylight time, not a fixed offset: %s is %s',
    (_label, at, allowed) => {
      expect(inBreak(new Date(at))).toBe(allowed);
    },
  );

  it('reads the Central clock, not the zone the date is written in or the machine runs in', () => {
    // The pin at the top of the file holds: this process is not on Central time.
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(MACHINE_ZONE);
    // The same instant, Tue 16:00 CT, written three ways.
    expect(inBreak(new Date('2026-11-24T16:00:00-06:00'))).toBe(true);
    expect(inBreak(new Date('2026-11-24T22:00:00Z'))).toBe(true);
    expect(inBreak(new Date('2026-11-25T07:00:00+09:00'))).toBe(true);
    // 16:45 CT, written in UTC+9, and 16:00 UTC, which is 10:00 CT: a clock
    // read in UTC would call that one the break.
    expect(inBreak(new Date('2026-11-25T07:45:00+09:00'))).toBe(false);
    expect(inBreak(new Date('2026-11-24T16:00:00Z'))).toBe(false);
  });
});

describe('touchedStreamPaths', () => {
  it.each([
    ['uw-stream/README.md', ['uw-stream/README.md'], ['uw-stream/README.md']],
    ['a nested file', ['uw-stream/src/a/b.py'], ['uw-stream/src/a/b.py']],
    [
      'a test file of the service',
      ['uw-stream/tests/test_a.py'],
      ['uw-stream/tests/test_a.py'],
    ],
    [
      'a sibling that shares the name prefix, uw-streamer/x',
      ['uw-streamer/x'],
      [],
    ],
    [
      'a docs path that holds the name, docs/uw-stream/x',
      ['docs/uw-stream/x'],
      [],
    ],
    ['a file named uw-stream at the root', ['uw-stream'], []],
    ['another service', ['nightly/src/main.py', 'api/x.ts'], []],
    ['nothing', [], []],
  ])('%s', (_label, changed, expected) => {
    expect(touchedStreamPaths(changed)).toEqual(expected);
  });

  it('keeps the order of the changed list and only the matching paths', () => {
    expect(
      touchedStreamPaths([
        'z.txt',
        'uw-stream/b.py',
        'api/a.ts',
        'uw-stream/a.py',
      ]),
    ).toEqual(['uw-stream/b.py', 'uw-stream/a.py']);
  });
});

/** The files a push may change, one commit: what the scratch repos start from. */
const BASE_FILES = {
  'uw-stream/README.md': 'readme\n',
  'uw-stream/src/main.py': 'print("main")\n',
  'uw-stream/tests/test_main.py': 'def test_main(): ...\n',
  'uw-streamer/x': 'a sibling\n',
  'docs/uw-stream/x': 'docs\n',
  'nightly/src/main.py': 'print("nightly")\n',
  'api/handler.ts': 'export const handler = 1;\n',
};

describe('main', () => {
  let repo;
  let base;
  let lonelyRepo;
  let lonelyHead;
  let notARepo;

  beforeAll(() => {
    ({ repo, base } = seededRepo('usw-main-', BASE_FILES));
    // What `git fetch` leaves: the remote-tracking ref a new branch is diffed
    // against. No remote is needed for that.
    git(repo, 'update-ref', 'refs/remotes/origin/main', base);
    // A repo that never fetched: no origin/main at all.
    lonelyRepo = initRepo(makeTempDir('usw-lonely-'));
    lonelyHead = git(lonelyRepo, 'rev-parse', 'HEAD');
    // A folder git cannot open as a repository.
    notARepo = makeTempDir('usw-none-');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * Run main on the given stdin lines the way the hook will, in the scratch
   * repo (GIT_DIR is how git itself points a hook at its repository). Returns
   * the exit code and everything main wrote to stderr.
   */
  function runMain(
    lines,
    { now = OUTSIDE_BREAK, env = {}, gitDir = path.join(repo, '.git') } = {},
  ) {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const code = main({
      pushText: lines.map((line) => `${line}\n`).join(''),
      env: cleanEnv({ GIT_DIR: gitDir, ...env }, [BYPASS]),
      now,
    });
    const output = errors.mock.calls.map((call) => call.join(' ')).join('\n');
    return { code, output };
  }

  /** A refusal ends with the override line, which names the variable and its rule. */
  function expectEndsWithOverride(output) {
    const last = output.trimEnd().split('\n').at(-1);
    expect(last).toContain(`${BYPASS}=1`);
    expect(last).toContain(OVERRIDE_RULE);
  }

  describe('outside the break', () => {
    it.each([
      ['uw-stream/README.md', { 'uw-stream/README.md': 'edited\n' }],
      [
        'a new file under uw-stream/src/',
        { 'uw-stream/src/jobs/step.py': 'x\n' },
      ],
      [
        'a test file under uw-stream/tests/',
        { 'uw-stream/tests/test_new.py': 'x\n' },
      ],
      // Without `-z` git quotes this name ("uw-stream/src/caf\303\251.py") and
      // it no longer matches the prefix.
      ['a non-ASCII name under uw-stream/', { 'uw-stream/src/café.py': 'x\n' }],
      ['the deletion of a uw-stream/ file', { 'uw-stream/src/main.py': null }],
    ])('blocks a push to main that changes only %s', (_label, changes) => {
      const tip = commitOn(repo, base, changes);

      const { code, output } = runMain([pushLine(tip, base)]);

      expect(code).toBe(1);
      expect(output).toContain(Object.keys(changes)[0]);
    });

    it.each([
      ['a sibling folder, uw-streamer/', { 'uw-streamer/y': 'x\n' }],
      ['docs/uw-stream/', { 'docs/uw-stream/y': 'x\n' }],
      [
        'nightly/ (a rule of the other guard)',
        { 'nightly/src/main.py': 'edit\n' },
      ],
      ['api/', { 'api/other.ts': 'x\n' }],
      ['nothing at all', {}],
    ])('allows a push to main that changes only %s', (_label, changes) => {
      const tip = commitOn(repo, base, changes);

      expect(runMain([pushLine(tip, base)])).toEqual({ code: 0, output: '' });
    });

    it('allows a push with no ref lines', () => {
      expect(runMain([])).toEqual({ code: 0, output: '' });
    });

    it('diffs remote..local, the whole range and not only the last commit', () => {
      const first = commitOn(repo, base, { 'uw-stream/src/main.py': 'edit\n' });
      const tip = commitOn(repo, first, { 'api/handler.ts': 'edit\n' });

      const { code, output } = runMain([pushLine(tip, base)]);

      expect(code).toBe(1);
      expect(output).toContain('uw-stream/src/main.py');
    });

    it('does not count what the remote already has', () => {
      const first = commitOn(repo, base, { 'uw-stream/src/main.py': 'edit\n' });
      const tip = commitOn(repo, first, { 'api/handler.ts': 'edit\n' });

      expect(runMain([pushLine(tip, first)])).toEqual({ code: 0, output: '' });
    });

    it('diffs a main the remote lacks against origin/main, not against its parent', () => {
      const first = commitOn(repo, base, { 'uw-stream/README.md': 'edit\n' });
      const tip = commitOn(repo, first, { 'api/handler.ts': 'edit\n' });

      const { code, output } = runMain([pushLine(tip, ZERO)]);

      expect(code).toBe(1);
      expect(output).toContain('uw-stream/README.md');
    });

    it('allows a main the remote lacks when it changes nothing under uw-stream/', () => {
      const tip = commitOn(repo, base, { 'api/new-branch.ts': 'x\n' });

      expect(runMain([pushLine(tip, ZERO)])).toEqual({ code: 0, output: '' });
    });

    it('does not count what origin/main gained after the local history forked', () => {
      const gained = commitOn(repo, base, { 'uw-stream/gained.py': 'x\n' });
      const tip = commitOn(repo, base, { 'api/side.ts': 'x\n' });
      git(repo, 'update-ref', 'refs/remotes/origin/main', gained);

      try {
        expect(runMain([pushLine(tip, ZERO)])).toEqual({ code: 0, output: '' });
      } finally {
        git(repo, 'update-ref', 'refs/remotes/origin/main', base);
      }
    });

    it('blocks a merge of main into a branch when the main side touched uw-stream/, and says to rebase', () => {
      // The remote has mainSide; the merge's first parent is the branch, so
      // its diff against that parent holds everything main brought in, while
      // the tree diff remote..local (api/branch.ts only) shows none of it.
      const mainSide = commitOn(repo, base, {
        'uw-stream/src/main.py': 'from main\n',
      });
      const branchTip = commitOn(repo, base, { 'api/branch.ts': 'mine\n' });
      const merged = mergeOn(repo, branchTip, mainSide);
      expect(git(repo, 'diff', '--name-only', mainSide, merged)).toBe(
        'api/branch.ts',
      );

      const { code, output } = runMain([pushLine(merged, mainSide)]);

      expect(code).toBe(1);
      expect(output).toContain('uw-stream/src/main.py');
      expect(output).toContain(REBASE_ADVICE);
      // The line comes before the override, which stays the last one.
      expect(output.indexOf(REBASE_ADVICE)).toBeLessThan(
        output.indexOf(`${BYPASS}=1`),
      );
      expectEndsWithOverride(output);
    });

    it('allows a merge of main into a branch when the main side touched nothing under uw-stream/', () => {
      const mainSide = commitOn(repo, base, { 'api/main-side.ts': 'main\n' });
      const branchTip = commitOn(repo, base, { 'api/branch.ts': 'mine\n' });
      const merged = mergeOn(repo, branchTip, mainSide);

      expect(runMain([pushLine(merged, mainSide)])).toEqual({
        code: 0,
        output: '',
      });
    });

    it('blocks a force push that drops a remote commit which touched uw-stream/', () => {
      // The remote's main is `dropped`, which the pushed history does not
      // contain: remote..local lists only `tip`, so the tree diff is what
      // shows the file changing back.
      const dropped = commitOn(repo, base, {
        'uw-stream/src/main.py': 'remote edit\n',
      });
      const tip = commitOn(repo, base, { 'api/other.ts': 'x\n' });

      const { code, output } = runMain([pushLine(tip, dropped)]);

      expect(code).toBe(1);
      expect(output).toContain('uw-stream/src/main.py');
      expect(output).not.toContain(REBASE_ADVICE);
    });

    it('allows the deletion of main without looking at the remote sha', () => {
      // The remote sha is not an object here: a diff would fail and block.
      const unknown = 'f'.repeat(40);

      expect(runMain([pushLine(ZERO, unknown)])).toEqual({
        code: 0,
        output: '',
      });
    });

    it('blocks the move of a uw-stream/ file out of the folder, under its old name', () => {
      // A rename shows only the new name by default, which would hide the
      // removal from uw-stream/.
      const tip = commitOn(repo, base, {}, [
        ['uw-stream/src/main.py', 'docs/moved_main.py'],
      ]);

      const { code, output } = runMain([pushLine(tip, base)]);

      expect(code).toBe(1);
      expect(output).toContain('uw-stream/src/main.py');
    });

    it.each([
      ['a branch other than main', 'refs/heads/feature'],
      ['a new branch other than main', 'refs/heads/feature', ZERO],
      ['a tag', 'refs/tags/v1', ZERO],
    ])(
      'allows a uw-stream/ change pushed to %s',
      (_label, remoteRef, remote = base) => {
        const tip = commitOn(repo, base, { 'uw-stream/README.md': 'edit\n' });

        // Railway deploys main only, so the other ref is not even diffed.
        expect(runMain([pushLine(tip, remote, remoteRef)])).toEqual({
          code: 0,
          output: '',
        });
      },
    );

    it('does not look at a ref other than main, whatever its remote sha', () => {
      const tip = commitOn(repo, base, { 'uw-stream/README.md': 'edit\n' });

      expect(
        runMain([pushLine(tip, 'f'.repeat(40), 'refs/heads/feature')]),
      ).toEqual({ code: 0, output: '' });
    });

    it('names the paths, both windows and the override, and says nothing of a rebase without a merge', () => {
      const tip = commitOn(repo, base, { 'uw-stream/README.md': 'edit\n' });

      const { code, output } = runMain([pushLine(tip, base)]);

      expect(code).toBe(1);
      expect(output).toContain('uw-stream/README.md');
      expect(output).toContain(WINDOWS);
      expect(output).not.toContain('rebase');
      expectEndsWithOverride(output);
      // A Windows PowerShell 5.1 console on an OEM code page garbles a non-ASCII
      // character: the refusal is ASCII, as the nightly one and the hook's are.
      expect(output).toMatch(/^[\n -~]*$/);
    });

    it.each([
      [5, 5, 0],
      [6, 5, 1],
      [7, 5, 2],
    ])('with %i paths, names %i and counts %i more', (total, shown, more) => {
      const changes = Object.fromEntries(
        Array.from({ length: total }, (_, i) => [
          `uw-stream/src/f${i + 1}.py`,
          `${i + 1}\n`,
        ]),
      );
      const tip = commitOn(repo, base, changes);

      const { code, output } = runMain([pushLine(tip, base)]);

      expect(code).toBe(1);
      for (let n = 1; n <= total; n += 1) {
        expect(output.includes(`uw-stream/src/f${n}.py`)).toBe(n <= shown);
      }
      if (more === 0) expect(output).not.toContain('more');
      else expect(output).toContain(`and ${more} more`);
    });
  });

  describe('when it cannot tell what a push changes', () => {
    it('tells a stale clone to fetch when the remote main is a commit it does not have', () => {
      const unknown = 'f'.repeat(40);
      const tip = commitOn(repo, base, { 'api/handler.ts': 'edit\n' });

      const { code, output } = runMain([pushLine(tip, unknown)]);

      expect(code).toBe(1);
      // It leads with the fix; the override stays the last line.
      expect(output.split('\n')[0]).toContain('git fetch origin');
      expect(output).toContain('has not fetched');
      expect(output).toContain(unknown);
      expect(output).not.toContain('could not check');
      expectEndsWithOverride(output);
    });

    it('blocks a main the remote lacks when there is no origin/main to diff against', () => {
      const { code, output } = runMain([pushLine(lonelyHead, ZERO)], {
        gitDir: path.join(lonelyRepo, '.git'),
      });

      expect(code).toBe(1);
      expect(output).toContain('could not check');
      expect(output).toContain('origin/main');
      expectEndsWithOverride(output);
    });

    it.each([
      ['a line that is not a push line', 'not a push line'],
      ['a line with too few fields', `refs/heads/x ${'a'.repeat(40)}`],
      [
        'a sha that is not hex',
        'refs/heads/x --output=/x refs/heads/x ' + 'a'.repeat(40),
      ],
    ])('blocks %s', (_label, line) => {
      const { code, output } = runMain([line]);

      expect(code).toBe(1);
      expect(output).toContain('unexpected pre-push line');
      expectEndsWithOverride(output);
    });

    it('prints no value of the environment in any refusal', () => {
      const env = {
        SECRET_TOKEN: 'sekret-value-42',
        [BYPASS]: 'sekret-bypass-9',
      };
      const tip = commitOn(repo, base, { 'uw-stream/README.md': 'edit\n' });
      const refusals = [
        // Paths: the push is blocked.
        runMain([pushLine(tip, base)], { env }),
        // Unfetched remote.
        runMain([pushLine(tip, 'f'.repeat(40))], { env }),
        // A line git cannot be given.
        runMain(['not a push line'], { env }),
        // A git failure: no origin/main.
        runMain([pushLine(lonelyHead, ZERO)], {
          env,
          gitDir: path.join(lonelyRepo, '.git'),
        }),
      ];

      for (const { code, output } of refusals) {
        expect(code).toBe(1);
        expect(output).not.toBe('');
        expect(output).not.toContain('sekret-value-42');
        expect(output).not.toContain('sekret-bypass-9');
      }
    });
  });

  describe(`the override, ${BYPASS}=1`, () => {
    it('lets a blocked push through, reading neither the lines nor the repository', () => {
      const tip = commitOn(repo, base, { 'uw-stream/README.md': 'edit\n' });
      vi.mocked(pushedPaths).mockClear();

      expect(
        runMain([pushLine(tip, base), 'not a push line'], {
          env: { [BYPASS]: '1' },
          gitDir: notARepo,
        }),
      ).toEqual({ code: 0, output: '' });
      expect(pushedPaths).not.toHaveBeenCalled();
    });

    it.each(['0', 'true', 'yes', ''])(
      'still blocks when it is %j: only 1 is the override',
      (value) => {
        const tip = commitOn(repo, base, { 'uw-stream/README.md': 'edit\n' });

        const { code } = runMain([pushLine(tip, base)], {
          env: { [BYPASS]: value },
        });

        expect(code).toBe(1);
      },
    );
  });

  describe('in the break', () => {
    it('allows a uw-stream/ change', () => {
      const tip = commitOn(repo, base, { 'uw-stream/README.md': 'edit\n' });

      expect(runMain([pushLine(tip, base)], { now: IN_BREAK })).toEqual({
        code: 0,
        output: '',
      });
    });

    it('reads nothing: malformed lines in a folder that is no repository still pass, and git is not asked', () => {
      vi.mocked(pushedPaths).mockClear();

      expect(
        runMain(['not a push line', pushLine('f'.repeat(40), 'e'.repeat(40))], {
          now: IN_BREAK,
          gitDir: notARepo,
        }),
      ).toEqual({ code: 0, output: '' });
      expect(pushedPaths).not.toHaveBeenCalled();
    });

    it('holds to the edges: the last millisecond before 16:45 passes, 16:45 is refused', () => {
      const tip = commitOn(repo, base, { 'uw-stream/README.md': 'edit\n' });

      const before = runMain([pushLine(tip, base)], {
        now: new Date('2026-11-24T16:44:59.999-06:00'),
      });
      const after = runMain([pushLine(tip, base)], {
        now: new Date('2026-11-24T16:45:00-06:00'),
      });

      expect(before).toEqual({ code: 0, output: '' });
      expect(after.code).toBe(1);
    });
  });
});
