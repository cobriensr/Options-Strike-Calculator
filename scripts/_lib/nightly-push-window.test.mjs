// @vitest-environment node

/**
 * The pre-push guard for the nightly Railway service
 * (scripts/_lib/nightly-push-window.mjs, run by .githooks/pre-push through
 * scripts/pre-push.mjs and scripts/_lib/pre-push.mjs, with the uw-stream
 * guard).
 *
 * The parsers and the window test are checked as plain functions. `main` takes
 * the push text, which the entry reads from git's stdin, and runs against a
 * scratch repo with real git: its diffs (a new branch, a deletion,
 * a range, a rename, a merge, an edit and its revert, a force push) are what
 * the guard exists for, so git is not faked. The
 * module reads the Dockerfile of the checkout it lives in, so these tests
 * read this repo's real nightly/Dockerfile; the scratch repo only carries the
 * paths a push would change. The last group pushes to a bare scratch remote
 * through the real hook, with a fixed clock in the hook's node process, to
 * prove the hook finds the entry, the entry reads git's stdin and git stops
 * the push on its exit code. The hook file's own checks (its shebang, exec
 * line and mode) and the two guards running together are in pre-push.test.mjs.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  imageSources,
  inBlockedWindow,
  main,
  touchedImagePaths,
} from './nightly-push-window.mjs';
import {
  cleanEnv,
  git,
  initRepo,
  makeTempDir,
  setupScratchGit,
} from './prune-worktrees.fixtures.mjs';
import {
  addBareRemote,
  commitOn,
  hookedPush as pushThroughHook,
  mergeOn,
  pushLine,
  seededRepo,
  writeFiles,
} from './push-repo.fixtures.mjs';

setupScratchGit();

// vitest runs from the repo root (same convention as review-gate.fixtures.mjs).
const ROOT = process.cwd();
const REAL_DOCKERFILE = readFileSync(
  path.join(ROOT, 'nightly', 'Dockerfile'),
  'utf8',
);

const INSIDE_WINDOW = new Date('2026-11-24T09:00:00Z');
const BYPASS = 'NIGHTLY_PUSH_WINDOW_OK';
const ZERO = '0'.repeat(40);

/**
 * The nightly cron's start, from the crontab literal in nightly/src/main.py.
 * Throws on any other form, so a rewrite of that line fails the test that
 * reads it instead of being skipped.
 */
function readCronStart() {
  const source = readFileSync(
    path.join(ROOT, 'nightly', 'src', 'main.py'),
    'utf8',
  );
  const match = /"value":\s*"(\d+) (\d+) \* \* 2-6"/.exec(source);
  if (match === null) {
    throw new Error(
      'nightly/src/main.py: no `"value": "<minute> <hour> * * 2-6"` crontab; teach this reader the new form',
    );
  }
  return { minute: Number(match[1]), hour: Number(match[2]) };
}

/**
 * A seconds constant of nightly/src/constants.py: an int, or a product of ints
 * (`5 * 3600`). Throws on any other form.
 */
function readSeconds(name) {
  const source = readFileSync(
    path.join(ROOT, 'nightly', 'src', 'constants.py'),
    'utf8',
  );
  const prefix = `${name} = `;
  const line = source
    .split('\n')
    .find((candidate) => candidate.startsWith(prefix));
  if (line === undefined) {
    throw new Error(`nightly/src/constants.py: no line "${prefix}..."`);
  }
  const expression = line.slice(prefix.length).split('#')[0].trim();
  const factors = expression.split('*').map((factor) => factor.trim());
  if (!factors.every((factor) => /^\d+$/.test(factor))) {
    throw new Error(
      `nightly/src/constants.py: ${name} is "${expression}", not an int or a product of ints; teach this reader the new form`,
    );
  }
  return factors.reduce((product, factor) => product * Number(factor), 1);
}

describe('inBlockedWindow', () => {
  it.each([
    ['07:14:59', false],
    ['07:15:00', true],
    ['09:00:00', true],
    ['12:29:59', true],
    ['12:30:00', false],
    ['00:00:00', false],
    ['23:59:59', false],
  ])('%s UTC is blocked: %s', (time, blocked) => {
    expect(inBlockedWindow(new Date(`2026-11-24T${time}Z`))).toBe(blocked);
  });

  it('counts milliseconds, so the edges are exact', () => {
    expect(inBlockedWindow(new Date('2026-11-24T07:14:59.999Z'))).toBe(false);
    expect(inBlockedWindow(new Date('2026-11-24T12:29:59.999Z'))).toBe(true);
  });

  it('reads the UTC clock, not the zone the date is written in', () => {
    // 07:15 at UTC-5 is 12:15 UTC, inside; 12:30 at UTC+5 is 07:30 UTC, inside.
    expect(inBlockedWindow(new Date('2026-11-24T07:15:00-05:00'))).toBe(true);
    expect(inBlockedWindow(new Date('2026-11-24T05:00:00-05:00'))).toBe(true);
    expect(inBlockedWindow(new Date('2026-11-24T08:00:00-05:00'))).toBe(false);
  });

  it('applies on every day of the week', () => {
    // 2026-11-22 is a Sunday, when the cron does not run: the window is by
    // clock only, so a manual run that day is protected too.
    expect(inBlockedWindow(new Date('2026-11-22T09:00:00Z'))).toBe(true);
  });

  it("is the nightly cron's start plus its run deadline and watchdog grace", () => {
    // 07:15 (crontab in nightly/src/main.py) + 5 h + 900 s = 12:30. Reading
    // them keeps the window from being left behind when either one changes.
    const { hour, minute } = readCronStart();
    const start = Date.UTC(2026, 10, 24, hour, minute);
    const runMs =
      (readSeconds('RUN_DEADLINE_SECONDS') +
        readSeconds('WATCHDOG_GRACE_SECONDS')) *
      1000;

    expect(inBlockedWindow(new Date(start - 1000))).toBe(false);
    expect(inBlockedWindow(new Date(start))).toBe(true);
    expect(inBlockedWindow(new Date(start + runMs - 1000))).toBe(true);
    expect(inBlockedWindow(new Date(start + runMs))).toBe(false);
  });
});

describe('imageSources', () => {
  const WATCHED = ['nightly/Dockerfile', '.dockerignore'];

  it('lists the sources of every COPY in order, then the Dockerfile and .dockerignore', () => {
    const dockerfile = [
      'FROM python:3.12-slim',
      'COPY nightly/requirements.txt ./',
      'COPY nightly/src/ ./src/',
    ].join('\n');

    expect(imageSources(dockerfile)).toEqual([
      'nightly/requirements.txt',
      'nightly/src/',
      ...WATCHED,
    ]);
  });

  it('skips a COPY --from stage and never lists a destination', () => {
    const dockerfile = [
      'COPY --from=builder /install /usr/local',
      'COPY --from=0 /a /b',
      'COPY nightly/src/ /app/src/',
    ].join('\n');

    expect(imageSources(dockerfile)).toEqual(['nightly/src/', ...WATCHED]);
  });

  it('reads a multi-source COPY with --chown and line continuations', () => {
    const dockerfile = [
      'COPY --chown=nightly:nightly \\',
      '    scripts/a.py \\',
      '    scripts/b.py \\',
      '    ./scripts/',
    ].join('\n');

    expect(imageSources(dockerfile)).toEqual([
      'scripts/a.py',
      'scripts/b.py',
      ...WATCHED,
    ]);
  });

  it('reads a one-line multi-source COPY with several flags', () => {
    const dockerfile =
      'COPY --chown=nightly:nightly --chmod=0644 ml/src/a.py ml/src/b.py ./ml/src/';

    expect(imageSources(dockerfile)).toEqual([
      'ml/src/a.py',
      'ml/src/b.py',
      ...WATCHED,
    ]);
  });

  it('skips a comment line in the middle of a continued COPY, and blank lines', () => {
    const dockerfile = [
      '# a comment before',
      'COPY scripts/a.py \\',
      '# a comment inside the instruction',
      '',
      '    scripts/b.py ./scripts/',
      '# a comment after',
    ].join('\n');

    expect(imageSources(dockerfile)).toEqual([
      'scripts/a.py',
      'scripts/b.py',
      ...WATCHED,
    ]);
  });

  it('reads CRLF line endings', () => {
    const dockerfile = 'COPY \\\r\n  scripts/a.py \\\r\n  ./scripts/\r\n';

    expect(imageSources(dockerfile)).toEqual(['scripts/a.py', ...WATCHED]);
  });

  it('takes a lower-case copy, strips a leading ./ and lists a source once', () => {
    const dockerfile = [
      'copy ./scripts/a.py ./scripts/',
      'COPY scripts/a.py ./again/',
    ].join('\n');

    expect(imageSources(dockerfile)).toEqual(['scripts/a.py', ...WATCHED]);
  });

  it('reads the JSON array form', () => {
    const dockerfile = 'COPY ["scripts/a.py", "scripts/b.py", "./scripts/"]';

    expect(imageSources(dockerfile)).toEqual([
      'scripts/a.py',
      'scripts/b.py',
      ...WATCHED,
    ]);
  });

  it('reads an ADD of a local source like a COPY', () => {
    const dockerfile = [
      'ADD --chown=nightly:nightly scripts/a.py ./scripts/',
      'add scripts/b.py scripts/c.py ./more/',
    ].join('\n');

    expect(imageSources(dockerfile)).toEqual([
      'scripts/a.py',
      'scripts/b.py',
      'scripts/c.py',
      ...WATCHED,
    ]);
  });

  it.each([
    ['an http URL', 'http://example.com/a?x=1.tar.gz'],
    ['an https URL', 'https://example.com/a.tar.gz'],
    ['a git repository', 'git@github.com:owner/repo.git'],
  ])('skips an ADD source that is %s', (_label, remote) => {
    const dockerfile = `ADD ${remote} scripts/a.py /opt/`;

    // The URL's `?` would be an unmatchable glob if it were not skipped first.
    expect(imageSources(dockerfile)).toEqual(['scripts/a.py', ...WATCHED]);
  });

  it('names the Dockerfile and .dockerignore even when no COPY does', () => {
    expect(imageSources('FROM scratch\nCMD ["true"]\n')).toEqual(WATCHED);
  });

  it('does not take a COPY that is only mentioned inside another instruction', () => {
    expect(imageSources('RUN echo COPY scripts/a.py ./x')).toEqual(WATCHED);
  });

  it.each([
    ['a glob', 'COPY scripts/*.py ./scripts/', 'scripts/*.py'],
    ['a build variable', 'COPY $SRC ./scripts/', '$SRC'],
    ['a heredoc', 'COPY <<EOF /app/file\nbody\nEOF', '<<EOF'],
    ['a JSON array that is not strings', 'COPY ["a", 2, "./x/"]', '["a", 2'],
  ])('refuses %s it cannot match, naming it', (_label, dockerfile, named) => {
    expect(() => imageSources(dockerfile)).toThrow(named);
  });

  it('parses the real nightly/Dockerfile: the files the image copies, not the rest of nightly/', () => {
    const sources = imageSources(REAL_DOCKERFILE);

    expect(sources).toEqual(
      expect.arrayContaining([
        'nightly/src/',
        'nightly/requirements.txt',
        'scripts/_cli_paths.py',
        'ml/src/lottery_scoring.py',
        'nightly/Dockerfile',
        '.dockerignore',
      ]),
    );
    expect(sources).not.toContain('nightly/README.md');
    expect(sources).not.toContain('nightly/tests/');
    expect(sources).not.toContain('nightly/');
    // The builder stage's /install and a destination are not sources.
    expect(sources).not.toContain('/install');
    expect(sources).not.toContain('./scripts/');
    // A continuation that leaked into a source would carry one of these.
    for (const source of sources) {
      expect(source).not.toMatch(/\s|\\|^--/);
    }
  });
});

describe('touchedImagePaths', () => {
  const SOURCES = ['nightly/src/', 'scripts/_cli_paths.py', '.dockerignore'];

  it.each([
    ['an exact file', ['scripts/_cli_paths.py'], ['scripts/_cli_paths.py']],
    [
      'a file under a directory source',
      ['nightly/src/a/b.py'],
      ['nightly/src/a/b.py'],
    ],
    ['the root .dockerignore', ['.dockerignore'], ['.dockerignore']],
    ['a file the image does not copy', ['api/x.ts', 'nightly/README.md'], []],
    ['a nightly/ path outside src/', ['nightly/tests/test_a.py'], []],
    ['a sibling that shares a name prefix', ['nightly/src-old/a.py'], []],
    [
      'a file that extends an exact source name',
      ['scripts/_cli_paths.pyc'],
      [],
    ],
    ['a nested .dockerignore', ['sub/.dockerignore'], []],
    ['nothing', [], []],
  ])('%s', (_label, changed, expected) => {
    expect(touchedImagePaths(changed, SOURCES)).toEqual(expected);
  });

  it('keeps the order of the changed list and only the matching paths', () => {
    expect(
      touchedImagePaths(
        ['z.txt', 'nightly/src/b.py', 'api/a.ts', 'nightly/src/a.py'],
        SOURCES,
      ),
    ).toEqual(['nightly/src/b.py', 'nightly/src/a.py']);
  });

  it('matches a directory source written without its trailing slash', () => {
    expect(touchedImagePaths(['nightly/src/a.py'], ['nightly/src'])).toEqual([
      'nightly/src/a.py',
    ]);
    expect(touchedImagePaths(['nightly/srcs/a.py'], ['nightly/src'])).toEqual(
      [],
    );
  });

  it('matches everything for a source that is the whole build context', () => {
    expect(touchedImagePaths(['api/x.ts'], ['.'])).toEqual(['api/x.ts']);
  });
});

/** The files a push may change, one commit: what the scratch repos start from. */
const BASE_FILES = {
  'nightly/Dockerfile': 'FROM scratch\n',
  'nightly/README.md': 'readme\n',
  'nightly/src/main.py': 'print("main")\n',
  'nightly/tests/test_main.py': 'def test_main(): ...\n',
  'scripts/_cli_paths.py': 'PATHS = ["cli"]\n',
  '.dockerignore': 'node_modules/\n',
  'api/handler.ts': 'export const handler = 1;\n',
};

describe('main', () => {
  let repo;
  let base;
  let lonelyRepo;
  let lonelyHead;

  beforeAll(() => {
    ({ repo, base } = seededRepo('npw-main-', BASE_FILES));
    // What `git fetch` leaves: the remote-tracking ref a new branch is diffed
    // against. No remote is needed for that.
    git(repo, 'update-ref', 'refs/remotes/origin/main', base);
    // A repo that never fetched: no origin/main at all.
    lonelyRepo = initRepo(makeTempDir('npw-lonely-'));
    lonelyHead = git(lonelyRepo, 'rev-parse', 'HEAD');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * Run main on the given pre-push lines, joined into the text the entry reads
   * from git's stdin, in the scratch repo (GIT_DIR is how git itself points a
   * hook at its repository). Returns the exit code and everything main wrote
   * to stderr.
   */
  function runMain(
    lines,
    { now = INSIDE_WINDOW, env = {}, gitDir = path.join(repo, '.git') } = {},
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

  describe('inside the window', () => {
    it.each([
      ['nightly/Dockerfile', { 'nightly/Dockerfile': 'FROM changed\n' }],
      ['.dockerignore', { '.dockerignore': 'changed\n' }],
      ['a new file under nightly/src/', { 'nightly/src/jobs/step.py': 'x\n' }],
      // Without `-z` git quotes this name ("nightly/src/caf\303\251.py") and
      // it no longer matches the prefix.
      ['a non-ASCII name under nightly/src/', { 'nightly/src/café.py': 'x\n' }],
      ['an exact file the image copies', { 'scripts/_cli_paths.py': 'new\n' }],
      ['the deletion of an image file', { 'scripts/_cli_paths.py': null }],
    ])('blocks a push to main that changes only %s', (_file, changes) => {
      const tip = commitOn(repo, base, changes);

      const { code, output } = runMain([pushLine(tip, base)]);

      expect(code).toBe(1);
      expect(output).toContain(Object.keys(changes)[0]);
    });

    it.each([
      ['nightly/README.md', { 'nightly/README.md': 'edited\n' }],
      ['nightly/tests/', { 'nightly/tests/test_new.py': 'x\n' }],
      ['api/', { 'api/other.ts': 'x\n' }],
      ['nothing at all', {}],
    ])('allows a push to main that changes only %s', (_label, changes) => {
      const tip = commitOn(repo, base, changes);

      const { code, output } = runMain([pushLine(tip, base)]);

      expect(code).toBe(0);
      expect(output).toBe('');
    });

    it('allows a push with no ref lines', () => {
      expect(runMain([])).toEqual({ code: 0, output: '' });
    });

    it('diffs remote..local, the whole range and not only the last commit', () => {
      const first = commitOn(repo, base, { 'nightly/src/main.py': 'edit\n' });
      const tip = commitOn(repo, first, { 'api/handler.ts': 'edit\n' });

      const { code, output } = runMain([pushLine(tip, base)]);

      expect(code).toBe(1);
      expect(output).toContain('nightly/src/main.py');
    });

    it('does not count what the remote already has', () => {
      const first = commitOn(repo, base, { 'nightly/src/main.py': 'edit\n' });
      const tip = commitOn(repo, first, { 'api/handler.ts': 'edit\n' });

      const { code, output } = runMain([pushLine(tip, first)]);

      expect(code).toBe(0);
      expect(output).toBe('');
    });

    it('blocks the move of an image file out of its path, as a rename shows only the new name', () => {
      const tip = commitOn(repo, base, {}, [
        ['scripts/_cli_paths.py', 'docs/moved_cli_paths.py'],
      ]);

      const { code, output } = runMain([pushLine(tip, base)]);

      expect(code).toBe(1);
      expect(output).toContain('scripts/_cli_paths.py');
    });

    it('allows a branch deletion without looking at the remote sha', () => {
      // The remote sha is not an object here: a diff would fail and block.
      const unknown = 'f'.repeat(40);

      expect(runMain([pushLine(ZERO, unknown)])).toEqual({
        code: 0,
        output: '',
      });
    });

    it('diffs a main the remote lacks against origin/main, not against its parent', () => {
      const first = commitOn(repo, base, { 'nightly/Dockerfile': 'edit\n' });
      const tip = commitOn(repo, first, { 'api/handler.ts': 'edit\n' });

      const { code, output } = runMain([pushLine(tip, ZERO)]);

      expect(code).toBe(1);
      expect(output).toContain('nightly/Dockerfile');
    });

    it('allows a main the remote lacks when it changes no image file', () => {
      const tip = commitOn(repo, base, { 'api/new-branch.ts': 'x\n' });

      expect(runMain([pushLine(tip, ZERO)])).toEqual({
        code: 0,
        output: '',
      });
    });

    it('does not count what origin/main gained after the local history forked', () => {
      const gained = commitOn(repo, base, { 'nightly/src/gained.py': 'x\n' });
      const tip = commitOn(repo, base, { 'api/side.ts': 'x\n' });
      git(repo, 'update-ref', 'refs/remotes/origin/main', gained);

      try {
        expect(runMain([pushLine(tip, ZERO)])).toEqual({
          code: 0,
          output: '',
        });
      } finally {
        git(repo, 'update-ref', 'refs/remotes/origin/main', base);
      }
    });

    it.each([
      ['a branch other than main', 'refs/heads/feature'],
      ['a new branch other than main', 'refs/heads/feature', ZERO],
      ['a tag', 'refs/tags/v1', ZERO],
    ])(
      'allows an image change pushed to %s',
      (_label, remoteRef, remote = base) => {
        const tip = commitOn(repo, base, { 'nightly/Dockerfile': 'edit\n' });

        // Railway deploys main only, so the other ref is not even diffed.
        expect(runMain([pushLine(tip, remote, remoteRef)])).toEqual({
          code: 0,
          output: '',
        });
      },
    );

    it('does not look at a ref other than main, whatever its remote sha', () => {
      const tip = commitOn(repo, base, { 'nightly/Dockerfile': 'edit\n' });
      const unknown = 'f'.repeat(40);

      expect(runMain([pushLine(tip, unknown, 'refs/heads/feature')])).toEqual({
        code: 0,
        output: '',
      });
    });

    it('refuses a push of several refs when main is the one with the image change', () => {
      const elsewhere = commitOn(repo, base, {
        'nightly/src/on_feature.py': 'x\n',
      });
      const toMain = commitOn(repo, base, { 'nightly/src/on_main.py': 'x\n' });

      const { code, output } = runMain([
        pushLine(ZERO, base, 'refs/heads/gone'),
        pushLine(elsewhere, base, 'refs/heads/feature'),
        pushLine(toMain, base),
      ]);

      expect(code).toBe(1);
      expect(output).toContain('nightly/src/on_main.py');
      expect(output).not.toContain('on_feature.py');
    });

    it('allows a push of several refs when only a ref other than main has the image change', () => {
      const elsewhere = commitOn(repo, base, {
        'nightly/src/on_feature.py': 'x\n',
      });
      const toMain = commitOn(repo, base, { 'api/on_main.ts': 'x\n' });

      expect(
        runMain([
          pushLine(elsewhere, base, 'refs/heads/feature'),
          pushLine(toMain, base),
        ]),
      ).toEqual({ code: 0, output: '' });
    });

    it('names the window end and the bypass, and prints no environment value', () => {
      const tip = commitOn(repo, base, { 'nightly/Dockerfile': 'edit\n' });

      const { code, output } = runMain([pushLine(tip, base)], {
        env: { SECRET_TOKEN: 'sekret-value-42' },
      });

      expect(code).toBe(1);
      expect(output).toContain('12:30 UTC');
      expect(output).toContain(`${BYPASS}=1`);
      expect(output).not.toContain('sekret-value-42');
    });

    it("ends with the override and says it needs the owner's go for this push", () => {
      const tip = commitOn(repo, base, { 'nightly/Dockerfile': 'edit\n' });

      const { code, output } = runMain([pushLine(tip, base)]);

      expect(code).toBe(1);
      expect(output.trimEnd().split('\n').at(-1)).toBe(
        `Push after 12:30 UTC. To push anyway, set ${BYPASS}=1, only with the owner's go for this push: a deploy that cannot wait for the run to end.`,
      );
    });

    it('names at most five paths and counts the rest', () => {
      const changes = Object.fromEntries(
        [1, 2, 3, 4, 5, 6, 7].map((n) => [`nightly/src/f${n}.py`, `${n}\n`]),
      );
      const tip = commitOn(repo, base, changes);

      const { code, output } = runMain([pushLine(tip, base)]);

      expect(code).toBe(1);
      for (const n of [1, 2, 3, 4, 5]) {
        expect(output).toContain(`nightly/src/f${n}.py`);
      }
      expect(output).not.toContain('nightly/src/f6.py');
      expect(output).not.toContain('nightly/src/f7.py');
      expect(output).toContain('2 more');
    });

    describe('counts every pushed commit as pushed: a merge, a revert, a replace ref', () => {
      const REBASE_LINE =
        'If these paths came in through a merge of main, rebase onto origin/main instead of merging, and push again.';

      /** How many times `text` holds `needle`. */
      const countOf = (text, needle) => text.split(needle).length - 1;

      /** main at a commit that writes `mainChanges`; a branch forked from base. */
      function mainAndBranch(mainChanges) {
        const mainSide = commitOn(repo, base, mainChanges);
        const branchTip = commitOn(repo, base, { 'api/branch.ts': 'mine\n' });
        return { mainSide, branchTip };
      }

      /**
       * Run `body` while a replace ref in the scratch repo makes `real` read
       * as `decoy`. `git push` sends the real objects (pack-objects ignores
       * replace refs), so a guard that reads through the ref checks something
       * other than what is pushed.
       */
      function whileReplaced(real, decoy, body) {
        git(repo, 'replace', real, decoy);
        try {
          body();
        } finally {
          git(repo, 'replace', '-d', real);
        }
      }

      it('blocks a merge of main into a branch when main side touched an image file, and says to rebase', () => {
        // The remote has mainSide; the merge's first parent is the branch, so
        // its diff against that parent holds everything main brought in, while
        // the tree diff remote..local (api/branch.ts only) shows none of it.
        const { mainSide, branchTip } = mainAndBranch({
          'nightly/src/main.py': 'from main\n',
        });
        const merged = mergeOn(repo, branchTip, mainSide);
        expect(git(repo, 'diff', '--name-only', mainSide, merged)).toBe(
          'api/branch.ts',
        );

        const { code, output } = runMain([pushLine(merged, mainSide)]);

        expect(code).toBe(1);
        expect(output).toContain('nightly/src/main.py');
        expect(output).toContain(REBASE_LINE);
        // The line comes before the override, which stays the last one.
        expect(output.indexOf(REBASE_LINE)).toBeLessThan(
          output.indexOf(`${BYPASS}=1`),
        );
        expect(output.trimEnd().split('\n').at(-1)).toContain(`${BYPASS}=1`);
      });

      it('blocks that merge when the remote has no main, counting origin/main..local', () => {
        const { mainSide, branchTip } = mainAndBranch({
          'nightly/src/main.py': 'from main\n',
        });
        const merged = mergeOn(repo, branchTip, mainSide);
        // origin/main already holds main's side, so `origin/main...local`
        // (api/branch.ts) has nothing under nightly/ either.
        git(repo, 'update-ref', 'refs/remotes/origin/main', mainSide);

        try {
          const { code, output } = runMain([pushLine(merged, ZERO)]);

          expect(code).toBe(1);
          expect(output).toContain('nightly/src/main.py');
          expect(output).toContain(REBASE_LINE);
        } finally {
          git(repo, 'update-ref', 'refs/remotes/origin/main', base);
        }
      });

      it('allows a merge of main into a branch when main side touched no image file', () => {
        const { mainSide, branchTip } = mainAndBranch({
          'api/main-side.ts': 'from main\n',
        });
        const merged = mergeOn(repo, branchTip, mainSide);

        expect(runMain([pushLine(merged, mainSide)])).toEqual({
          code: 0,
          output: '',
        });
      });

      it('blocks an edit to an image file and its revert pushed together', () => {
        const edit = commitOn(repo, base, { 'nightly/src/main.py': 'edit\n' });
        const revert = commitOn(repo, edit, {
          'nightly/src/main.py': BASE_FILES['nightly/src/main.py'],
        });
        // Net nothing under nightly/: the tree diff is empty.
        expect(git(repo, 'diff', '--name-only', base, revert)).toBe('');

        const { code, output } = runMain([pushLine(revert, base)]);

        expect(code).toBe(1);
        expect(output).toContain('nightly/src/main.py');
      });

      it('blocks a force push that drops a remote commit which touched an image file', () => {
        // The remote's main is `dropped`, which the pushed history does not
        // contain: remote..local lists only `tip`, so the tree diff is what
        // shows the image file changing back.
        const dropped = commitOn(repo, base, {
          'scripts/_cli_paths.py': 'remote edit\n',
        });
        const tip = commitOn(repo, base, { 'api/other.ts': 'x\n' });

        const { code, output } = runMain([pushLine(tip, dropped)]);

        expect(code).toBe(1);
        expect(output).toContain('scripts/_cli_paths.py');
        expect(output).not.toContain(REBASE_LINE);
      });

      it('lists a file two pushed commits touch once, and counts it once', () => {
        const first = commitOn(repo, base, {
          'nightly/src/main.py': 'one\n',
          'nightly/src/first.py': 'x\n',
        });
        const tip = commitOn(repo, first, {
          'nightly/src/main.py': 'two\n',
          'nightly/src/second.py': 'x\n',
        });

        const { code, output } = runMain([pushLine(tip, base)]);

        expect(code).toBe(1);
        expect(countOf(output, 'nightly/src/main.py')).toBe(1);
        expect(countOf(output, 'nightly/src/first.py')).toBe(1);
        expect(countOf(output, 'nightly/src/second.py')).toBe(1);
        // Three paths, not five: no "and N more" from a double count.
        expect(output).not.toContain('more');
      });

      it('lists a file once when two pushes to main touch it', () => {
        const one = commitOn(repo, base, { 'nightly/src/main.py': 'one\n' });
        const two = commitOn(repo, base, { 'nightly/src/main.py': 'two\n' });

        const { code, output } = runMain([
          pushLine(one, base),
          pushLine(two, base),
        ]);

        expect(code).toBe(1);
        expect(countOf(output, 'nightly/src/main.py')).toBe(1);
      });

      it('does not suggest a rebase when no pushed commit is a merge', () => {
        const tip = commitOn(repo, base, { 'nightly/Dockerfile': 'edit\n' });

        const { code, output } = runMain([pushLine(tip, base)]);

        expect(code).toBe(1);
        expect(output).not.toContain('rebase');
        expect(output).not.toContain('merge');
      });

      it('reads a pushed commit as pushed when a replace ref swaps it for one that touches no image file', () => {
        const real = commitOn(repo, base, { 'nightly/src/main.py': 'edit\n' });
        const decoy = commitOn(repo, base, { 'api/decoy.ts': 'x\n' });

        whileReplaced(real, decoy, () => {
          const { code, output } = runMain([pushLine(real, base)]);

          expect(code).toBe(1);
          expect(output).toContain('nightly/src/main.py');
        });
      });

      it('reads the remote commit a force push drops as it is, not as a replace ref shows it', () => {
        // Only the tree diff reaches the dropped commit: it is not in
        // remote..local, so the commit list never lists its files.
        const dropped = commitOn(repo, base, {
          'scripts/_cli_paths.py': 'remote edit\n',
        });
        const decoy = commitOn(repo, base, { 'api/decoy.ts': 'x\n' });
        const tip = commitOn(repo, base, { 'api/other.ts': 'x\n' });

        whileReplaced(dropped, decoy, () => {
          const { code, output } = runMain([pushLine(tip, dropped)]);

          expect(code).toBe(1);
          expect(output).toContain('scripts/_cli_paths.py');
        });
      });

      it('reads a pushed root commit as pushed when the repo sets log.showRoot=false', () => {
        // An orphan history force-pushed over main. Its root commit holds the
        // image files the remote's main already has, so the tree diff
        // remote..local is empty and only the commit's own change shows them.
        // `git log` leaves a root commit's paths out under log.showRoot=false
        // unless it is given --root, while `git push` sends the commit all the
        // same.
        const orphan = git(
          repo,
          'commit-tree',
          `${base}^{tree}`,
          '-m',
          'orphan root',
        );
        expect(git(repo, 'diff', '--name-only', base, orphan)).toBe('');
        expect(git(repo, 'rev-list', '--max-parents=0', orphan)).toBe(orphan);

        // Control: with git's own default the root commit is listed.
        expect(runMain([pushLine(orphan, base)]).code).toBe(1);

        git(repo, 'config', 'log.showRoot', 'false');
        try {
          const { code, output } = runMain([pushLine(orphan, base)]);

          expect(code).toBe(1);
          expect(output).toContain('nightly/src/main.py');
        } finally {
          git(repo, 'config', '--unset', 'log.showRoot');
        }
      });

      it('reads a pushed merge as a merge when a replace ref swaps it for a commit with one parent', () => {
        const { mainSide, branchTip } = mainAndBranch({
          'nightly/src/main.py': 'from main\n',
        });
        const merged = mergeOn(repo, branchTip, mainSide);
        // The decoy has the merge's tree but one parent, mainSide: read through
        // the ref, the push adds only api/branch.ts, in the tree and per commit.
        const decoy = commitOn(repo, mainSide, { 'api/branch.ts': 'mine\n' });
        expect(git(repo, 'rev-parse', `${decoy}^{tree}`)).toBe(
          git(repo, 'rev-parse', `${merged}^{tree}`),
        );

        whileReplaced(merged, decoy, () => {
          const { code, output } = runMain([pushLine(merged, mainSide)]);

          expect(code).toBe(1);
          expect(output).toContain('nightly/src/main.py');
          expect(output).toContain(REBASE_LINE);
        });
      });
    });
  });

  describe('when it cannot tell what a push changes', () => {
    it('tells a stale clone to fetch when the remote main is a commit it does not have', () => {
      const unknown = 'f'.repeat(40);
      const tip = commitOn(repo, base, { 'api/handler.ts': 'edit\n' });

      const { code, output } = runMain([pushLine(tip, unknown)]);

      expect(code).toBe(1);
      expect(output).toContain('has not fetched');
      expect(output).toContain('git fetch origin');
      expect(output).toContain(unknown);
      // The advice comes first and the override last, as the last resort.
      expect(output.indexOf('git fetch origin')).toBeLessThan(
        output.indexOf(`${BYPASS}=1`),
      );
      expect(output.trimEnd().split('\n').at(-1)).toBe(
        `Last resort, to push as it is: set ${BYPASS}=1, only with the owner's go for this push.`,
      );
      expect(output).not.toContain('could not check');
    });

    it('blocks a main the remote lacks when there is no origin/main to diff against', () => {
      const { code, output } = runMain([pushLine(lonelyHead, ZERO)], {
        gitDir: path.join(lonelyRepo, '.git'),
      });

      expect(code).toBe(1);
      expect(output).toContain('could not check');
      expect(output).toContain('origin/main');
      expect(output.trimEnd().split('\n').at(-1)).toBe(
        `Push after 12:30 UTC. To push anyway, set ${BYPASS}=1, only with the owner's go for this push: a deploy that cannot wait for the run to end.`,
      );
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
    });

    it('lets the bypass through', () => {
      const tip = commitOn(repo, base, { 'api/handler.ts': 'edit\n' });

      expect(
        runMain([pushLine(tip, 'f'.repeat(40)), 'not a push line'], {
          env: { [BYPASS]: '1' },
        }),
      ).toEqual({ code: 0, output: '' });
    });
  });

  describe('outside the window, or with the bypass', () => {
    it.each(['2026-11-24T12:30:00Z', '2026-11-24T07:14:59Z'])(
      'allows an image push at %s without running git or reading the lines',
      (at) => {
        const tip = commitOn(repo, base, { 'nightly/Dockerfile': 'edit\n' });

        // Lines that would each block inside the window, one of them junk.
        expect(
          runMain(
            [pushLine(tip, base), pushLine(tip, 'f'.repeat(40)), 'junk'],
            { now: new Date(at) },
          ),
        ).toEqual({ code: 0, output: '' });
      },
    );

    it(`allows a blocked push when ${BYPASS}=1`, () => {
      const tip = commitOn(repo, base, { 'nightly/Dockerfile': 'edit\n' });

      expect(
        runMain([pushLine(tip, base)], { env: { [BYPASS]: '1' } }),
      ).toEqual({ code: 0, output: '' });
    });

    it.each(['0', 'true', 'yes', ''])(
      `still blocks when ${BYPASS} is %j: only 1 is the bypass`,
      (value) => {
        const tip = commitOn(repo, base, { 'nightly/Dockerfile': 'edit\n' });

        const { code } = runMain([pushLine(tip, base)], {
          env: { [BYPASS]: value },
        });

        expect(code).toBe(1);
      },
    );
  });
});

describe('git push through the real hook', () => {
  // The hook's node process gets a fixed clock (NODE_OPTIONS and FIXED_NOW_MS
  // in hookedPush below): the only way to run the unchanged entry inside or
  // outside the window whatever the time of day. The hook runs the uw-stream
  // guard as well. No change here is under uw-stream/, so that guard lets each
  // push through, except where git cannot tell what the push changes (the
  // unfetched remote below): outside its push window it refuses that one too.
  // pre-push.test.mjs covers the two guards together.
  let work;
  let base;
  let remote;
  let branchSeq = 0;

  beforeAll(() => {
    ({ repo: work, base } = seededRepo('npw-work-', BASE_FILES));
  });

  // A fresh bare remote with main at base for every test, so that one test's
  // push never makes the next one's non-fast-forward.
  beforeEach(() => {
    remote = addBareRemote(work, base);
  });

  /** A local branch at a commit on base that writes `changes`; its name. */
  function newBranch(changes) {
    branchSeq += 1;
    const name = `case-${branchSeq}`;
    git(work, 'branch', '-f', name, commitOn(work, base, changes));
    return name;
  }

  /**
   * `git push origin <refspec>` through .githooks, at the clock's time (inside
   * the window unless `at` says otherwise). `executable` is the git to run and
   * `env` any extra environment (cleanEnv); both overrides are dropped from
   * the child's environment.
   */
  function hookedPush(refspec, { at = INSIDE_WINDOW, ...options } = {}) {
    return pushThroughHook(work, refspec, { at, ...options });
  }

  /** What the remote's `ref` points at: "<sha>\t<ref>", or '' when absent. */
  function remoteRef(ref) {
    return git(work, 'ls-remote', 'origin', ref);
  }

  function sha(ref) {
    return git(work, 'rev-parse', ref);
  }

  it('stops an image change pushed to main, and main never moves', () => {
    const branch = newBranch({ 'nightly/src/new_step.py': 'x\n' });

    const result = hookedPush(`${branch}:main`);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('nightly/src/new_step.py');
    expect(result.stderr).toContain(`${BYPASS}=1`);
    expect(remoteRef('refs/heads/main')).toContain(base);
  });

  it('lets the same push through with the bypass', () => {
    const branch = newBranch({ 'nightly/src/new_step.py': 'x\n' });

    const result = hookedPush(`${branch}:main`, { env: { [BYPASS]: '1' } });

    expect(result.status).toBe(0);
    expect(remoteRef('refs/heads/main')).toContain(sha(branch));
  });

  it('lets the same push through outside the window', () => {
    const branch = newBranch({ 'nightly/src/new_step.py': 'x\n' });

    const result = hookedPush(`${branch}:main`, {
      at: new Date('2026-11-24T13:00:00Z'),
    });

    expect(result.status).toBe(0);
    expect(remoteRef('refs/heads/main')).toContain(sha(branch));
  });

  it('lets a push to main that changes no image file through inside the window', () => {
    const branch = newBranch({ 'api/other.ts': 'x\n' });

    const result = hookedPush(`${branch}:main`);

    expect(result.status).toBe(0);
    expect(remoteRef('refs/heads/main')).toContain(sha(branch));
  });

  it('lets an image change through when it goes to a branch other than main', () => {
    const branch = newBranch({ 'nightly/src/new_step.py': 'x\n' });

    const result = hookedPush(`${branch}:refs/heads/side`);

    expect(result.status).toBe(0);
    expect(remoteRef('refs/heads/side')).toContain(sha(branch));
    expect(remoteRef('refs/heads/main')).toContain(base);
  });

  it('stops a second push to main that changes an image file (remote..local)', () => {
    const branch = newBranch({ 'api/first.ts': 'x\n' });
    expect(hookedPush(`${branch}:main`).status).toBe(0);
    const pushed = sha(branch);
    git(
      work,
      'branch',
      '-f',
      branch,
      commitOn(work, branch, { 'scripts/_cli_paths.py': 'changed\n' }),
    );

    const result = hookedPush(`${branch}:main`);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('scripts/_cli_paths.py');
    expect(remoteRef('refs/heads/main')).toContain(pushed);
  });

  it('stops a merge of main into a branch that brings in an image change, and main never moves', () => {
    // An image change reaches main outside the window, then a branch that
    // forked before it merges it in: the push (branch as first parent) shows
    // that change against its first parent but not in the tree diff.
    const mainSide = newBranch({ 'nightly/src/from_main.py': 'x\n' });
    expect(
      hookedPush(`${mainSide}:main`, { at: new Date('2026-11-24T13:00:00Z') })
        .status,
    ).toBe(0);
    const branchTip = commitOn(work, base, { 'api/branch.ts': 'mine\n' });
    git(
      work,
      'branch',
      '-f',
      'merge-case',
      mergeOn(work, branchTip, sha(mainSide)),
    );

    const result = hookedPush('merge-case:main');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('nightly/src/from_main.py');
    expect(result.stderr).toContain('rebase onto origin/main');
    expect(remoteRef('refs/heads/main')).toContain(sha(mainSide));
  });

  it('tells a clone that has not fetched to fetch, when someone else pushed to main', () => {
    const otherParent = makeTempDir('npw-other-');
    git(otherParent, 'clone', '-q', remote, 'clone');
    const other = path.join(otherParent, 'clone');
    writeFiles(other, { 'api/theirs.ts': 'theirs\n' });
    git(other, 'add', '-A');
    git(other, 'commit', '-q', '-m', 'another session');
    git(other, 'push', '-q', 'origin', 'HEAD:main');
    const theirs = git(other, 'rev-parse', 'HEAD');
    const branch = newBranch({ 'api/mine.ts': 'mine\n' });

    const result = hookedPush(`${branch}:main`);

    expect(result.status).not.toBe(0);
    // The uw-stream guard refuses this push as well, with the same advice, so
    // the nightly guard's own refusal is pinned by its prefix.
    expect(result.stderr).toContain(
      'nightly-push-window: origin has commits this clone has not fetched',
    );
    expect(result.stderr).toContain('git fetch origin');
    expect(result.stderr).toContain(theirs);
    expect(remoteRef('refs/heads/main')).toContain(theirs);
  });

  it('is skipped, saying so, when node is not on the PATH: the push goes through', () => {
    const branch = newBranch({ 'nightly/src/new_step.py': 'x\n' });
    // git by its full path (found while node is still on the PATH), and a PATH
    // without any directory that holds node, so the hook cannot find it.
    const executable = findOnPath('git');

    const result = hookedPush(`${branch}:main`, {
      executable,
      env: { [PATH_NAME]: pathWithoutNode() },
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toContain(
      'pre-push: node not found, push window guards skipped',
    );
    expect(remoteRef('refs/heads/main')).toContain(sha(branch));
  });
});

/** This process's PATH variable under the name it has here (Path on Windows). */
const PATH_NAME =
  Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ??
  'PATH';

/** This process's PATH, as a list of directories. */
function pathDirs() {
  return (process.env[PATH_NAME] ?? '')
    .split(path.delimiter)
    .filter((dir) => dir !== '');
}

/** True when the directory holds a node executable. */
function holdsNode(dir) {
  return ['node', 'node.exe'].some((name) => existsSync(path.join(dir, name)));
}

/** The full path of an executable on this process's PATH. */
function findOnPath(name) {
  for (const dir of pathDirs()) {
    for (const candidate of [name, `${name}.exe`]) {
      const full = path.join(dir, candidate);
      if (existsSync(full)) return full;
    }
  }
  throw new Error(`${name} is not on the PATH`);
}

/**
 * This process's PATH minus every directory that holds node. Not an empty
 * PATH: on Windows git.exe needs its own directories on it to start.
 */
function pathWithoutNode() {
  return pathDirs()
    .filter((dir) => !holdsNode(dir))
    .join(path.delimiter);
}
