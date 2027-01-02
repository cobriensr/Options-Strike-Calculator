// @vitest-environment node

/**
 * Commit-gate tests, second half: the hook's partial-commit and rename
 * cases, the commits that need no review (docs, Python and `.github` paths,
 * with no marker), the commits that need one and the plan the marker holds
 * (which areas it covers, and drift reported before it), per-worktree
 * markers, and the review-gate CLI. review-gate.test.mjs has the first half
 * and the overview, and review-gate.plan.cli.test.mjs the plan `run` builds;
 * they are split so vitest runs them on separate workers. Shared helpers are
 * in review-gate.fixtures.mjs.
 * Specs: docs/superpowers/specs/commit-gate-2026-10-28.md and
 * docs/superpowers/specs/2026-12-04-gate-tiers-design.md.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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
  HOLD_CAP_MS,
  QUEUE_VERSION,
  WAIT_CAP_MS,
  gatePipeName,
  worktreePipeName,
} from './gate-lock.mjs';
import { NOTHING_TO_CHECK, buildPlan } from './gate-plan.mjs';
import { STAGES } from './gate-stages.mjs';
import { GATE_RUNS_FILE, WARM_STAMP } from './review-gate.mjs';
import {
  CLI,
  DRIFTED,
  FULL_PLAN,
  MARKER,
  NO_MARKER,
  RAN_MARKER_CHAIN,
  ROOT,
  SEAL_REFUSED,
  chainShell,
  claudeCommit,
  cleanups,
  fastCapPreload,
  forBash,
  gate,
  gateEnv,
  git,
  headSubject,
  initRepo,
  levelWithOrigin,
  markerFile,
  planFile,
  planLine,
  readHolderLine,
  recordPlan,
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
import {
  adminDir,
  makeTempDir,
  setupScratchGit,
} from './scratch-git.fixtures.mjs';

setupScratchGit();
setupGateChildren();

// The same describe name and repo setup as in review-gate.test.mjs, so these
// tests keep their `pre-commit hook > …` path.
describe('pre-commit hook', () => {
  let repo = '';

  beforeEach(() => {
    repo = initRepo(makeTempDir('review-gate-'));
  });

  describe('a partial commit (`git commit -- <path>`)', () => {
    // a.txt is staged and sealed as reviewed, then edited again on disk.
    beforeEach(() => {
      write(repo, 'a.txt', 'a reviewed and staged\n');
      git(repo, 'add', '--', 'a.txt');
      review(repo);
      write(repo, 'a.txt', 'edited after the review, never staged\n');
    });

    it('checks the next-index git builds from the working tree, and blocks', () => {
      const result = claudeCommit(repo, '--', 'a.txt');

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${DRIFTED}\n  a.txt\n`);
      expect(headSubject(repo)).toBe('base');
    });

    it('while a plain commit of the staged, reviewed content is allowed', () => {
      const result = claudeCommit(repo);

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(git(repo, 'show', 'HEAD:a.txt')).toBe('a reviewed and staged');
    });
  });

  // One test per diff: each fails if `--no-renames` is dropped from that
  // diff alone, because rename detection would hide the deleted path there.
  describe('--no-renames', () => {
    it('in stagedPaths: a reviewed copy staged with an unreviewed deletion blocks', () => {
      // With rename detection, staged would be [z.txt] and drifted [a.txt]:
      // no overlap, and the unreviewed deletion of a.txt would commit.
      write(repo, 'z.txt', readFileSync(path.join(repo, 'a.txt'), 'utf8'));
      review(repo);
      git(repo, 'rm', '-q', '--', 'a.txt');
      git(repo, 'add', '--', 'z.txt');

      const result = claudeCommit(repo);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${DRIFTED}\n  a.txt\n`);
      expect(result.stderr).not.toContain('  z.txt');
      expect(headSubject(repo)).toBe('base');
    });

    it('in driftedPaths: an unreviewed deletion that reads as a rename from the sealed tree blocks', () => {
      // HEAD has identical x.txt and y.txt. Review saw y.txt deleted; the
      // commit deletes x.txt instead. Sealed tree [x] vs index [y] is a
      // rename x -> y, so with rename detection drifted would be [y.txt],
      // staged is [x.txt], and the unreviewed deletion would commit.
      write(repo, 'x.txt', 'same content\n');
      write(repo, 'y.txt', 'same content\n');
      git(repo, 'add', '--', 'x.txt', 'y.txt');
      git(repo, 'commit', '-q', '-m', 'twins');
      rmSync(path.join(repo, 'y.txt'));
      review(repo);
      git(repo, 'checkout', '--', 'y.txt');
      git(repo, 'rm', '-q', '--', 'x.txt');

      const result = claudeCommit(repo);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${DRIFTED}\n  x.txt\n`);
      expect(result.stderr).not.toContain('  y.txt');
      expect(headSubject(repo)).toBe('twins');
    });

    // The area of a path, not the path, is what decides whether a commit needs
    // a marker, so a rename that crosses areas must list both sides.
    it.each([
      ['an app file renamed into docs', 'api/a.ts', 'docs/a.md'],
      ['a docs file renamed into app', 'docs/a.md', 'api/a.ts'],
    ])('in stagedPaths: %s needs a marker', (_label, from, to) => {
      // With rename detection the first would list only docs/a.md, a commit
      // that needs no marker, and the deletion of api/a.ts would go unreviewed.
      write(repo, from, 'export const a = 1;\n'.repeat(5));
      git(repo, 'add', '--', from);
      git(repo, 'commit', '-q', '-m', `add ${from}`);
      mkdirSync(path.dirname(path.join(repo, to)), { recursive: true });
      git(repo, 'mv', from, to);

      const result = claudeCommit(repo);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(NO_MARKER);
      expect(headSubject(repo)).toBe(`add ${from}`);
    });
  });

  /** Write `file` and stage it. */
  function stage(file, body = 'x\n') {
    write(repo, file, body);
    git(repo, 'add', '--', file);
  }

  describe('a commit that needs no review', () => {
    it.each([
      ['a docs file', 'docs/notes.md'],
      ['a Python file', 'ml/a.py'],
      ['a workflow file', '.github/workflows/x.yml'],
    ])('goes through with no marker: %s', (_label, file) => {
      stage(file);

      const result = claudeCommit(repo);

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(headSubject(repo)).toBe('claude');
      expect(existsSync(markerFile(repo))).toBe(false);
    });

    it('goes through without reading the marker, so a corrupt one blocks nothing', () => {
      write(adminDir(repo), MARKER, '{not json');
      stage('docs/notes.md');

      const result = claudeCommit(repo);

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(headSubject(repo)).toBe('claude');
    });
  });

  describe('a commit that needs a review', () => {
    it.each([
      ['a guarded Python file', ['nightly/src/constants.py']],
      ['the guarded workflow', ['.github/workflows/ci.yml']],
      ['a Markdown file and an app file', ['README.md', 'api/x.ts']],
    ])('is blocked with no marker: %s', (_label, files) => {
      for (const file of files) stage(file);

      const result = claudeCommit(repo);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `review-gate: commit blocked. ${NO_MARKER}`,
      );
      expect(headSubject(repo)).toBe('base');
    });
  });

  // A commit of only a hook needs a seal, and the gate that gives it is a
  // `tooling` plan: Prettier and the syntax check, in the small lane. The gate
  // runs for real in the scratch repo, the syntax check included.
  describe('a commit of only Claude Code tooling', () => {
    const HOOK = '.claude/hooks/made-up-guard.sh';

    /** A scratch repo's copy of a script of this repo: it hands on to it. */
    const handOn = (script) =>
      `await import(${JSON.stringify(pathToFileURL(script).href)});\n`;

    /**
     * Set `repo` up to run a tooling chain for real. Its
     * `scripts/review-gate.mjs` and `scripts/check-tooling-syntax.mjs` hand on
     * to this repo's own, and `prettier` is a stand-in first on the PATH that
     * writes down what it was asked for. `review:steps` names the two segments
     * a tooling chain copies. `repo` ends level with origin/main, so what a
     * test adds is the only changed file. Returns the merge-base, the env of a
     * run as `npm run review` makes it, and `prettierRuns()`, the stand-in's
     * calls so far.
     */
    function toolingChain() {
      const bin = makeTempDir('review-gate-tooling-bin-');
      const trace = path.join(bin, 'prettier-calls.txt');
      writeFileSync(
        path.join(bin, 'prettier'),
        `#!/usr/bin/env bash\necho "$*" >> "${forBash(trace)}"\n`,
        { mode: 0o755 },
      );
      write(repo, 'scripts/review-gate.mjs', handOn(CLI));
      write(
        repo,
        'scripts/check-tooling-syntax.mjs',
        handOn(path.join(ROOT, 'scripts', 'check-tooling-syntax.mjs')),
      );
      writePackage(
        repo,
        'prettier --stand-in && node scripts/check-tooling-syntax.mjs',
      );
      const mergeBase = levelWithOrigin(repo);
      const pathName =
        Object.keys(process.env).find(
          (name) => name.toUpperCase() === 'PATH',
        ) ?? 'PATH';
      return {
        mergeBase,
        env: {
          npm_lifecycle_event: 'review',
          [pathName]: `${bin}${path.delimiter}${process.env[pathName]}`,
        },
        prettierRuns: () =>
          existsSync(trace)
            ? readFileSync(trace, 'utf8').trim().split('\n')
            : [],
      };
    }

    it('is refused with no seal, and goes through after a tooling gate sealed it', () => {
      const { mergeBase, env, prettierRuns } = toolingChain();
      stage(HOOK, '#!/usr/bin/env bash\ntrue\n');

      const refused = claudeCommit(repo);

      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain(
        `review-gate: commit blocked. ${NO_MARKER}`,
      );

      const gateRun = runCli(repo, env);

      expect(gateRun.stderr).toBe('');
      expect(gateRun.status).toBe(0);
      expect(gateRun.stdout).toContain(
        `${planLine('tooling', 1, mergeBase)}\n`,
      );
      expect(gateRun.stdout).toContain(
        'review-gate: running in the small lane',
      );
      expect(prettierRuns()).toEqual(['--stand-in']);
      expect(gateRun.stdout).toContain('tooling syntax: 1 files, 0 failed');
      expect(JSON.parse(readFileSync(markerFile(repo), 'utf8')).plan).toEqual({
        full: false,
        areas: ['tooling'],
      });

      const passed = claudeCommit(repo);

      expect(passed.stderr).toBe('');
      expect(passed.status).toBe(0);
      expect(headSubject(repo)).toBe('claude');
    });

    it('seals nothing when the check finds a broken hook, so the commit stays refused', () => {
      const { env } = toolingChain();
      // an `if` with no `fi`
      stage(HOOK, '#!/usr/bin/env bash\nif true; then\n');

      const gateRun = runCli(repo, env);

      expect(gateRun.status).toBe(1);
      expect(gateRun.stderr).toContain(`tooling syntax: ${HOOK}: `);
      expect(gateRun.stderr).toContain('tooling syntax: 1 files, 1 failed');
      expect(existsSync(markerFile(repo))).toBe(false);
      const refused = claudeCommit(repo);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain(NO_MARKER);
    });
  });

  describe('against the plan the marker holds', () => {
    /**
     * A review of one scripts file, as a plan of just that file would seal it.
     * `api/x.ts` is written first, so the sealed tree holds it: whatever is
     * blocked below is blocked for its area, not for drift. (`seal` lists the
     * changed paths to check the plan, which takes an origin/main.)
     */
    function sealScriptsOnly() {
      write(repo, 'api/x.ts', 'export {};\n');
      write(repo, 'package.json', '{}\n');
      write(repo, 'LICENSE', 'license\n');
      write(repo, 'nightly/src/main.py', 'main\n');
      write(repo, 'scripts/a.mjs', 'a\n');
      git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      recordPlan(
        repo,
        buildPlan({ paths: ['scripts/a.mjs'], full: false, ci: false }),
      );
      const sealed = gate(repo, 'seal', { npm_lifecycle_event: 'review' });
      expect(sealed.stderr).toBe('');
      expect(sealed.status).toBe(0);
    }

    it('lets a commit of the files the plan covers through', () => {
      sealScriptsOnly();
      git(repo, 'add', '--', 'scripts/a.mjs');

      const result = claudeCommit(repo);

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(headSubject(repo)).toBe('claude');
    });

    it.each([
      ['an app file', 'api/x.ts', 'app'],
      ['a guarded file', 'nightly/src/main.py', 'guarded'],
      ['a global file', 'package.json', 'global'],
      ['a file in no area', 'LICENSE', 'unknown'],
    ])(
      'blocks %s after a scripts-only seal, naming the area and the path',
      (_label, file, area) => {
        sealScriptsOnly();
        git(repo, 'add', '--', file);

        const result = claudeCommit(repo);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          `review-gate: commit blocked. ${file} is `,
        );
        expect(result.stderr).toContain(`\`${area}\``);
        expect(result.stderr).toContain(
          'Run `npm run review`, then commit again (`npm run review -- --full` if the plan still leaves the area out).',
        );
        expect(headSubject(repo)).toBe('base');
      },
    );

    it('blocks for the plan when a covered file is staged along with one it does not cover', () => {
      sealScriptsOnly();
      git(repo, 'add', '--', 'scripts/a.mjs', 'api/x.ts');

      const result = claudeCommit(repo);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('api/x.ts is in the `app` area');
      expect(result.stderr).not.toContain('scripts/a.mjs');
    });

    it('reports drift before the plan, when a staged file is both', () => {
      sealScriptsOnly();
      stage('api/x.ts', 'edited after the seal\n');

      const result = claudeCommit(repo);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${DRIFTED}\n  api/x.ts\n`);
      expect(result.stderr).not.toContain('`app` area');
    });
  });
});

describe('linked worktrees', () => {
  let repo = '';
  let linked = '';

  beforeEach(() => {
    repo = initRepo(makeTempDir('review-gate-wt-'));
    linked = path.join(path.dirname(repo), 'linked');
    git(repo, 'worktree', 'add', '-q', '-b', 'linked', linked, 'HEAD');
  });

  it('keeps a separate marker in each worktree admin dir', () => {
    const mainMarker = path.join(repo, '.git', MARKER);
    const linkedMarker = path.join(repo, '.git', 'worktrees', 'linked', MARKER);
    expect(markerFile(repo)).toBe(mainMarker);
    expect(markerFile(linked)).toBe(linkedMarker);

    review(repo);
    expect(existsSync(mainMarker)).toBe(true);
    expect(existsSync(linkedMarker)).toBe(false);

    write(linked, 'a.txt', 'edited in the linked worktree\n');
    git(linked, 'add', '--', 'a.txt');
    const blocked = claudeCommit(linked);
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain(NO_MARKER);

    const mainBody = readFileSync(mainMarker, 'utf8');
    review(linked);
    expect(existsSync(linkedMarker)).toBe(true);
    expect(readFileSync(mainMarker, 'utf8')).toBe(mainBody);

    const cleared = gate(linked, 'clear');
    expect(cleared.status).toBe(0);
    expect(existsSync(linkedMarker)).toBe(false);
    expect(readFileSync(mainMarker, 'utf8')).toBe(mainBody);
  });

  it('commits in a sealed linked worktree while the unsealed main stays blocked', () => {
    write(linked, 'a.txt', 'reviewed in the linked worktree\n');
    review(linked);
    git(linked, 'add', '--', 'a.txt');

    const result = claudeCommit(linked);

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(headSubject(linked)).toBe('claude');

    write(repo, 'b.txt', 'edited in main\n');
    git(repo, 'add', '--', 'b.txt');
    const blocked = claudeCommit(repo);
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain(NO_MARKER);
  });
});

describe('review-gate CLI', () => {
  let repo = '';

  beforeEach(() => {
    repo = initRepo(makeTempDir('review-gate-cli-'));
  });

  function leftoverTempIndexes() {
    return readdirSync(adminDir(repo)).filter((name) =>
      name.startsWith('review-gate-index'),
    );
  }

  it('seal records the whole working tree, HEAD and the plan without touching the real index', () => {
    write(repo, 'a.txt', 'modified, unstaged\n');
    write(repo, 'c.txt', 'untracked\n');
    write(repo, 'ignored.txt', 'gitignored\n');
    recordPlan(repo, FULL_PLAN);
    const before = Date.now();

    const result = gate(repo, 'seal', { npm_lifecycle_event: 'review' });

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const marker = JSON.parse(readFileSync(markerFile(repo), 'utf8'));
    expect(Object.keys(marker).sort()).toEqual([
      'head',
      'plan',
      'sealedAt',
      'tree',
    ]);
    expect(marker.plan).toEqual({ full: true, areas: [] });
    expect(marker.head).toBe(git(repo, 'rev-parse', 'HEAD'));
    expect(git(repo, 'cat-file', '-t', marker.tree)).toBe('tree');
    expect(git(repo, 'ls-tree', '-r', '--name-only', marker.tree)).toBe(
      ['.gitignore', 'a.txt', 'b.txt', 'c.txt'].join('\n'),
    );
    expect(git(repo, 'show', `${marker.tree}:a.txt`)).toBe(
      'modified, unstaged',
    );
    const sealedAt = Date.parse(marker.sealedAt);
    expect(sealedAt).toBeGreaterThanOrEqual(before - 1000);
    expect(sealedAt).toBeLessThanOrEqual(Date.now());
    expect(result.stdout).toContain(marker.tree);
    // The real index is untouched: nothing staged, c.txt still untracked.
    expect(git(repo, 'diff', '--cached', '--name-only')).toBe('');
    expect(git(repo, 'status', '--porcelain')).toBe('M a.txt\n?? c.txt');
    expect(leftoverTempIndexes()).toEqual([]);
  });

  it.each([
    ['unset', undefined, 'npm_lifecycle_event is unset'],
    ['"test"', 'test', 'npm_lifecycle_event is "test"'],
    ['"review:fast"', 'review:fast', 'npm_lifecycle_event is "review:fast"'],
    [
      '"review:steps" (that script run directly, not through the runner)',
      'review:steps',
      'npm_lifecycle_event is "review:steps"',
    ],
  ])('seal refuses when npm_lifecycle_event is %s', (_label, event, detail) => {
    const result = gate(repo, 'seal', { npm_lifecycle_event: event });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(SEAL_REFUSED);
    expect(result.stderr).toContain(detail);
    expect(existsSync(markerFile(repo))).toBe(false);
    expect(leftoverTempIndexes()).toEqual([]);
  });

  it('seal refuses without a plan on record, so it cannot seal outside a run of the gate', () => {
    const result = gate(repo, 'seal', { npm_lifecycle_event: 'review' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'review-gate seal failed: no plan on record for this run; run npm run review',
    );
    expect(existsSync(markerFile(repo))).toBe(false);
    expect(leftoverTempIndexes()).toEqual([]);
  });

  it('seal removes its temp index and writes no marker when git add fails', () => {
    // An embedded repo with no commit makes `git add -A` exit 128.
    const nested = path.join(repo, 'nested');
    mkdirSync(nested);
    git(nested, 'init', '-q');
    write(nested, 'n.txt', 'n\n');
    recordPlan(repo, FULL_PLAN);

    const result = gate(repo, 'seal', { npm_lifecycle_event: 'review' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('review-gate seal failed: git add -A');
    expect(result.stderr).toContain("'nested/' does not have a commit");
    expect(existsSync(markerFile(repo))).toBe(false);
    expect(leftoverTempIndexes()).toEqual([]);
  });

  it('clear removes the marker, and succeeds when there is none', () => {
    review(repo);
    expect(existsSync(markerFile(repo))).toBe(true);

    const first = gate(repo, 'clear');
    expect(first.stderr).toBe('');
    expect(first.status).toBe(0);
    expect(existsSync(markerFile(repo))).toBe(false);

    const second = gate(repo, 'clear');
    expect(second.stderr).toBe('');
    expect(second.status).toBe(0);
  });

  it('a cleared marker blocks the next commit', () => {
    write(repo, 'a.txt', 'reviewed\n');
    review(repo);
    gate(repo, 'clear');
    git(repo, 'add', '--', 'a.txt');

    const result = claudeCommit(repo);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(NO_MARKER);
  });

  it.each([
    ['an unknown subcommand', ['bogus']],
    ['no subcommand', []],
    ['an extra argument', ['check', 'extra']],
    ['run with an unknown flag', ['run', '--bogus']],
    ['run with --full and a stray argument', ['run', '--full', 'extra']],
    ['--full on a subcommand that takes none', ['clear', '--full']],
    ['--full as the subcommand', ['--full']],
    ['--github on a subcommand that takes none', ['seal', '--github']],
    ['stage with no id', ['stage']],
    ['stage with two ids', ['stage', 'vitest', 'seal']],
  ])('prints usage and exits 2 for %s', (_label, args) => {
    const result = run(repo, process.execPath, [CLI, ...args]);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      'usage: node scripts/review-gate.mjs <clear|seal|check|run [--full|--github]|stage <id>>',
    );
  });
});

// Only the refusals: nothing here gets as far as a call to GitHub. What the
// command does is in full-gate-github.test.mjs.
describe('review-gate run --github', () => {
  let repo = '';

  beforeEach(() => {
    repo = initRepo(makeTempDir('review-gate-github-'));
    writePackage(repo, RAN_MARKER_CHAIN);
  });

  const TYPED = [
    ['-- --github', ['--github'], {}],
    ['--github, which npm hands on', [], { npm_config_github: 'true' }],
  ];

  // HEAD is on main here, and every full or plain run would go on and plan.
  it.each(TYPED)(
    'hands `npm run review %s` to the gate on GitHub, which refuses main',
    (_label, flags, env) => {
      const result = runCli(
        repo,
        { npm_lifecycle_event: 'review', ...env },
        flags,
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(
        /^review-gate run failed: not sent to GitHub: HEAD is on main/,
      );
      expect(result.stdout).toBe('');
      expect(existsSync(path.join(repo, 'ran.txt'))).toBe(false);
    },
  );

  it.each(TYPED)('is a usage error in CI, typed as %s', (_l, flags, env) => {
    const result = runCli(
      repo,
      { npm_lifecycle_event: 'review', CI: 'true', ...env },
      flags,
    );

    expect(result.status).toBe(2);
    expect(result.stderr).toBe(
      'review-gate run: --github is for a worktree on your own machine, and CI=true is set\n',
    );
    expect(result.stdout).toBe('');
  });

  it('is refused in a worktree where another gate runs', async () => {
    const pipe = worktreePipe(repo);
    await startHolder(repo, 'holder-wt', pipe);

    const result = runCli(repo, { npm_lifecycle_event: 'review' }, [
      '--github',
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('another gate holds this worktree');
  });
});

// `review:steps` runs `stage scripts-vitest` between the floor check and the
// scripts run, and review-summary opens that stage's zone on its line. The
// command reads no repository, so these tests run in an empty directory and
// skip the `initRepo` setup of the CLI tests above.
describe('review-gate stage <id>, the marker review-summary reads', () => {
  let cwd = '';

  beforeAll(() => {
    cwd = makeTempDir('review-gate-stage-');
  });

  const stage = (...args) =>
    run(cwd, process.execPath, [CLI, 'stage', ...args]);

  it('prints exactly the marker line for scripts-vitest and exits 0', () => {
    const result = stage('scripts-vitest');

    expect(result.stdout).toBe('review-gate: stage scripts-vitest\n');
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it.each(STAGES.map(({ id }) => id))(
    'prints the marker line for the stage %s and exits 0',
    (id) => {
      const result = stage(id);

      expect(result.stdout).toBe(`review-gate: stage ${id}\n`);
      expect(result.status).toBe(0);
    },
  );

  it('exits 1 for an id that is not a stage, naming it and the stages, and prints no marker', () => {
    const result = stage('scripts-vitst');

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    // review-summary.test.mjs builds this line the same way.
    expect(result.stderr).toBe(
      `review-gate stage failed: no stage scripts-vitst (the stages are ${STAGES.map(({ id }) => id).join(', ')})\n`,
    );
  });
});

/**
 * A chain that prints `cache:yes` or `cache:no` by whether `.cache/` exists in
 * the working directory when it runs; writes the package.json, and puts a
 * `.cache/eslint/entry` file (a folder with something inside) in `dir`.
 */
function writeCacheProbe(dir) {
  writePackage(
    dir,
    "node -e \"console.log(require('fs').existsSync('.cache') ? 'cache:yes' : 'cache:no')\"",
  );
  write(dir, path.join('.cache', 'eslint', 'entry'), 'cached\n');
}

/** The worktree pipe of the worktree `cwd` is in, as `run` there names it. */
function worktreePipe(cwd) {
  return worktreePipeName(git(cwd, 'rev-parse', '--absolute-git-dir'), cwd);
}

// No timeout of its own: these tests start children, so they take the file's
// FIXTURE_TIMEOUT, which sits above SLOW_CHILD_TIMEOUT (spawn-timeout.fixtures.mjs).
describe('review-gate run', () => {
  let repo = '';

  beforeEach(() => {
    repo = initRepo(makeTempDir('review-gate-run-'));
    writeChain(repo);
  });

  it.each([0, 3, 127])(
    'runs review:steps in the working directory and exits with its code (%i)',
    (code) => {
      writePackage(repo, 'node chain.cjs');

      const result = runCli(repo, { CHAIN_EXIT: String(code) });

      expect(result.status).toBe(code);
      expect(result.stdout).toContain(`chain ran in ${repo}`);
      // Nobody held the lock: no waiting line.
      expect(result.stderr).not.toContain('waiting for the gate');
    },
  );

  it('lets the chain seal, because npm_lifecycle_event reaches it as it was', () => {
    writePackage(repo, `node "${forBash(CLI)}" seal`);

    const result = runCli(repo, { npm_lifecycle_event: 'review' });

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('review-gate: sealed tree');
    expect(existsSync(markerFile(repo))).toBe(true);
    // The run recorded its plan before the chain, and the chain's seal read it.
    expect(JSON.parse(readFileSync(markerFile(repo), 'utf8')).plan).toEqual({
      full: true,
      areas: [],
    });
  });

  it('does not let the chain seal when it is not run as `npm run review`', () => {
    writePackage(repo, `node "${forBash(CLI)}" seal`);

    const result = runCli(repo, { npm_lifecycle_event: 'review:steps' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(SEAL_REFUSED);
    expect(existsSync(markerFile(repo))).toBe(false);
  });

  it('reads review:steps from npm_package_json when it is set, else from package.json in the working directory', () => {
    writePackage(
      repo,
      'node -e "console.log(\'steps from the working directory\')"',
    );
    const elsewhere = path.join(repo, 'elsewhere');
    const named = writePackage(
      elsewhere,
      'node -e "console.log(\'steps from the named file\')"',
    );

    const withEnv = runCli(repo, { npm_package_json: named });
    const without = runCli(repo);

    expect(withEnv.status).toBe(0);
    expect(withEnv.stdout).toContain('steps from the named file');
    expect(withEnv.stdout).not.toContain('steps from the working directory');
    expect(without.status).toBe(0);
    expect(without.stdout).toContain('steps from the working directory');
  });

  it('runs under the default shell when npm names none', () => {
    writePackage(repo, 'node chain.cjs');

    // Both spellings: a vitest worker on Windows sees npm's own one
    // upper-cased, and that copy would still name a shell.
    const result = runCli(repo, {
      npm_config_script_shell: undefined,
      NPM_CONFIG_SCRIPT_SHELL: undefined,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`chain ran in ${repo}`);
  });

  it('runs under the shell npm names, not the default one', () => {
    // `[[ ]]` is bash: cmd.exe has no such command and dash (the Linux sh)
    // answers "not found", so only the named shell exits 0.
    writePackage(repo, '[[ -n $BASH_VERSION ]]');

    const result = runCli(repo);

    expect(result.status).toBe(0);
  });

  it('holds the lock for the whole chain, as the worktree it runs in, and the worktree pipe with it', async () => {
    write(
      repo,
      'hold.cjs',
      [
        "const fs = require('node:fs');",
        "console.log('chain started');",
        'setTimeout(() => process.exit(0), 120000);',
        'setInterval(() => {',
        '  if (fs.existsSync(process.env.HOLD_TRIGGER)) process.exit(4);',
        '}, 50);',
      ].join('\n'),
    );
    writePackage(repo, 'node hold.cjs');
    const trigger = path.join(repo, 'trigger');
    // However the test ends, the chain is told to leave.
    cleanups.push(() => write(repo, 'trigger', 'go'));
    const gateRun = spawnCollected([CLI, 'run'], repo, {
      npm_config_script_shell: chainShell(),
      HOLD_TRIGGER: trigger,
    });
    await soon(
      gateRun.reaches('stdout', /chain started/),
      'the chain to start',
    );

    // Who a waiter would be told: this process, in this worktree, and on the
    // gate lock the hold cap its chain runs under and whether its plan is
    // full (here it is: with no origin/main to compare, everything runs).
    const thisGate = {
      pid: gateRun.child.pid,
      worktree: git(repo, 'rev-parse', '--show-toplevel'),
      startedAt: expect.any(Number),
      queue: QUEUE_VERSION,
    };
    expect(
      await soon(readHolderLine(gatePipeName('.git', repo)), 'the line'),
    ).toEqual({ ...thisGate, holdCapMin: HOLD_CAP_MS / 60_000, full: true });
    // And who a second gate in this worktree would be refused for: the same
    // process, which took the worktree pipe first and keeps it as long. That
    // pipe names no cap: nobody waits on it.
    expect(
      await soon(
        readHolderLine(worktreePipe(repo)),
        "the worktree pipe's line",
      ),
    ).toEqual(thisGate);

    write(repo, 'trigger', 'go');
    const { code } = await soon(gateRun.exited, 'the run to end');
    expect(code).toBe(4);
  });

  it.each([
    ['no scripts at all', '{"name":"scratch"}'],
    ['no review:steps', '{"scripts":{"test":"vitest"}}'],
    ['an empty review:steps', '{"scripts":{"review:steps":"  "}}'],
    ['a review:steps that is not a string', '{"scripts":{"review:steps":42}}'],
  ])('exits 2 and runs nothing when package.json has %s', (_what, body) => {
    write(repo, 'package.json', body);

    const result = runCli(repo);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('no "review:steps" script in');
    expect(result.stderr).toContain(path.join(repo, 'package.json'));
    expect(result.stdout).not.toContain('chain ran');
  });

  it.each([
    ['is missing', undefined, 'cannot read'],
    ['is not JSON', '{ not json', 'not valid JSON'],
  ])('exits 1 and runs nothing when package.json %s', (_what, body, detail) => {
    if (body !== undefined) write(repo, 'package.json', body);

    const result = runCli(repo);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(detail);
    expect(result.stdout).not.toContain('chain ran');
  });

  it('fails at once for a repository with no review:steps, even while the gate is busy', async () => {
    write(repo, 'package.json', '{"scripts":{}}');
    await startHolder(repo, 'holder-wt');

    const gateRun = spawnCollected([CLI, 'run'], repo, {
      npm_config_script_shell: chainShell(),
    });
    // Not queued behind the holder: a missing script is found before the lock.
    const { code } = await soon(gateRun.exited, 'the run to fail');

    expect(code).toBe(2);
    expect(gateRun.out.stderr).toContain('no "review:steps" script in');
    expect(gateRun.out.stderr).not.toContain('waiting for the gate');
  });

  it('exits 1 and runs nothing when git cannot name the repository (not a git repository)', () => {
    // No common dir to name the lock after: the run fails at `git rev-parse`,
    // before the lock is involved. The next test is the one for the lock.
    const outside = makeTempDir('review-gate-nogit-');
    writePackage(outside, RAN_MARKER_CHAIN);

    const result = runCli(outside, {
      // Keep git from finding a repository above the temp dir.
      GIT_CEILING_DIRECTORIES: path.dirname(outside),
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('review-gate run failed:');
    expect(result.stderr).toContain('not a git repository');
    expect(existsSync(path.join(outside, 'ran.txt'))).toBe(false);
  });

  it('fails closed: a gate that waits out the wait cap exits 1 and never runs the chain', async () => {
    // Test only: the wait cap (WAIT_CAP_MS, 120 min) becomes FAST_CAP_MS in
    // the child (fastCapPreload).
    writePackage(repo, RAN_MARKER_CHAIN);
    await startHolder(repo, 'holder-wt');

    const waiter = spawnCollected(
      ['--require', fastCapPreload(), CLI, 'run'],
      repo,
      { npm_config_script_shell: chainShell() },
    );
    const { code } = await soon(waiter.exited, 'the capped wait to end');

    expect(code).toBe(1);
    // The lock's message, with the CLI's prefix and not the lock's own as well.
    expect(waiter.out.stderr).toMatch(
      new RegExp(
        `review-gate run failed: gave up after waiting ${WAIT_CAP_MS / 60_000} min for the gate in holder-wt \\(pid \\d+, running \\d+ min\\)`,
      ),
    );
    expect(waiter.out.stderr).not.toContain('failed: review-gate:');
    expect(existsSync(path.join(repo, 'ran.txt'))).toBe(false);
  });

  it('waits for a holder in another worktree of the same repository, names it, and runs when it is gone', async () => {
    const linked = path.join(path.dirname(repo), 'linked');
    git(repo, 'worktree', 'add', '-q', '-b', 'linked', linked, 'HEAD');
    writeChain(linked);
    writePackage(linked, 'node chain.cjs');
    const holder = await startHolder(repo, 'holder-wt');

    // The waiter has the same lock from the other worktree. The handover when
    // the holder goes is the holder's socket closing, not a timer, so this
    // does not wait out the 15 s fallback.
    const waiter = spawnCollected([CLI, 'run'], linked, {
      npm_config_script_shell: chainShell(),
    });
    const line = await soon(
      waiter.reaches('stderr', /review-gate: waiting for the gate in (.*)\n/),
      'the waiting line',
    );

    // The holder's running time is whatever the machine's speed made it.
    expect(line[0]).toMatch(
      new RegExp(
        `^review-gate: waiting for the gate in holder-wt \\(pid ${holder.child.pid}, running \\d+ min\\)(?:; place \\d+ of \\d+ in line)?\\n$`,
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(waiter.child.exitCode).toBeNull();
    expect(waiter.out.stdout).not.toContain('chain ran');

    holder.child.kill();
    const { code } = await soon(waiter.exited, 'the waiter to run and exit');

    expect(code).toBe(0);
    expect(waiter.out.stdout).toContain(`chain ran in ${linked}`);
  });

  describe('the worktree lock', () => {
    /** The refusal as `run` prints it, for the holder with `pid`. */
    const refusedBy = (pid) =>
      new RegExp(
        `review-gate run failed: another gate holds this worktree \\(pid ${pid}, since \\d\\d:\\d\\d CT, queued or running\\); let it finish, then run npm run review again\\n`,
      );

    it('refuses a second gate in a worktree whose pipe another gate holds, at once, with the gate lock free', async () => {
      writePackage(repo, RAN_MARKER_CHAIN);
      const holder = await startHolder(repo, 'holder-wt', worktreePipe(repo));

      const result = runCli(repo);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `review-gate run failed: another gate holds this worktree (pid ${holder.child.pid}, since `,
      );
      expect(result.stderr).toMatch(refusedBy(holder.child.pid));
      // Refused, not queued: the gate lock was free, and no chain ran.
      expect(result.stderr).not.toContain('waiting for the gate');
      expect(result.stdout).not.toContain('review-gate: plan ');
      expect(existsSync(path.join(repo, 'ran.txt'))).toBe(false);
      // It never queued, so it is no run of the gate-runs ledger's.
      expect(existsSync(path.join(repo, '.git', GATE_RUNS_FILE))).toBe(false);
    });

    it('refuses a nothing-to-check run there too, and leaves the marker and plan record as they were', async () => {
      writePackage(repo, RAN_MARKER_CHAIN);
      levelWithOrigin(repo);
      review(repo);
      write(repo, 'docs/x.md', 'a doc\n');
      const files = [markerFile(repo), planFile(repo)];
      const before = files.map((file) => readFileSync(file));
      const holder = await startHolder(repo, 'holder-wt', worktreePipe(repo));

      const result = runCli(repo, { npm_lifecycle_event: 'review' });

      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(refusedBy(holder.child.pid));
      expect(result.stdout).not.toContain(NOTHING_TO_CHECK);
      // The running gate's seal reads these: not a byte of them changed.
      expect(files.map((file) => readFileSync(file))).toEqual(before);
    });

    it('does not refuse a gate in another worktree of the same repository', async () => {
      const linked = path.join(path.dirname(repo), 'linked');
      git(repo, 'worktree', 'add', '-q', '-b', 'linked', linked, 'HEAD');
      writePackage(linked, `node "${forBash(CLI)}" seal`);
      await startHolder(repo, 'holder-wt', worktreePipe(repo));

      const result = runCli(linked, { npm_lifecycle_event: 'review' });

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('review-gate: sealed tree');
      expect(existsSync(markerFile(linked))).toBe(true);
    });

    it('fails closed when the worktree pipe cannot be taken', () => {
      // Test only: in the child, a listen on a worktree pipe (its name holds
      // `-wt-`) fails as one the OS will not allow does. Nothing else changes.
      const dir = makeTempDir('review-gate-wt-preload-');
      write(
        dir,
        'failing-listen.cjs',
        [
          "const net = require('node:net');",
          'const realListen = net.Server.prototype.listen;',
          'net.Server.prototype.listen = function (...args) {',
          "  if (String(args[0]).includes('-wt-')) {",
          "    const error = new Error('listen EACCES: permission denied ' + args[0]);",
          "    process.nextTick(() => this.emit('error', Object.assign(error, { code: 'EACCES' })));",
          '    return this;',
          '  }',
          '  return realListen.apply(this, args);',
          '};',
        ].join('\n'),
      );
      writePackage(repo, RAN_MARKER_CHAIN);

      const result = run(
        repo,
        process.execPath,
        ['--require', path.join(dir, 'failing-listen.cjs'), CLI, 'run'],
        { npm_config_script_shell: chainShell() },
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(
        /review-gate run failed: cannot take the worktree lock \S+-wt-[0-9a-f]{12}: EACCES\n/,
      );
      expect(existsSync(path.join(repo, 'ran.txt'))).toBe(false);
    });
  });

  describe('--full and the cache clear', () => {
    const cacheEntry = () => path.join(repo, '.cache', 'eslint', 'entry');
    /** What `.cache/` holds: after a passing full chain, only its stamp. */
    const cacheNames = () => readdirSync(path.join(repo, '.cache'));

    beforeEach(() => {
      writeCacheProbe(repo);
    });

    /**
     * The repo is level with origin/main and one global file changed: a plan
     * that is full for its path's sake, with no reason. (An `app` path no longer
     * is: its plan runs `gate-select`, which this scratch repo has no chain for.)
     */
    function onlyAGlobalFileChanged() {
      const mergeBase = levelWithOrigin(repo);
      write(repo, 'vite.config.ts', 'export {};\n');
      return mergeBase;
    }

    it('a plain run where git cannot list the changes is a full plan, which clears .cache', () => {
      // No origin/main in this repo: the plan is full, and git's failure is
      // the reason, so nothing is trusted from an earlier gate.
      const result = runCli(repo);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        'review-gate: plan full, git could not list the changes; --full runs everything',
      );
      expect(result.stdout).toContain('cache:no');
      expect(cacheNames()).toEqual([WARM_STAMP]);
    });

    it('run --full deletes .cache, entries and all, before the chain runs, and nothing else', () => {
      const result = runCli(repo, {}, ['--full']);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        'review-gate: plan full, --full; --full runs everything',
      );
      expect(result.stdout).toContain('cache:no');
      expect(cacheNames()).toEqual([WARM_STAMP]);
      // The sibling files are still there: only .cache went.
      expect(existsSync(path.join(repo, 'a.txt'))).toBe(true);
      expect(existsSync(path.join(repo, 'package.json'))).toBe(true);
    });

    it('run --full works when there is no .cache yet, as on a fresh clone', () => {
      rmSync(path.join(repo, '.cache'), { recursive: true });

      const result = runCli(repo, {}, ['--full']);

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('cache:no');
    });

    it.each([
      ['CI=true', { CI: 'true' }, 'CI'],
      // `npm run review --full`, without the `--`, reaches the script as this
      // variable and not as an argument (npm 11 reads --full as its own config).
      [
        'npm_config_full=true, as `npm run review --full` sets it',
        { npm_config_full: 'true' },
        '--full',
      ],
    ])(
      'with %s in the environment the plan names it as the reason and the chain sees no .cache',
      (_label, env, reason) => {
        onlyAGlobalFileChanged();

        const result = runCli(repo, env);

        expect(result.status).toBe(0);
        // The plan names the one cause, in place of the count.
        expect(result.stdout).toContain(
          `review-gate: plan full, ${reason}; --full runs everything`,
        );
        expect(result.stdout).toContain('cache:no');
        expect(existsSync(cacheEntry())).toBe(false);
      },
    );

    // Every cause of a full plan clears `.cache/` now (`shouldClearCaches` is
    // `plan.full`), so these rows have no cache to check: they say the plan
    // names no reason, and only the path made it full.
    it.each([
      ['CI=false', { CI: 'false' }],
      ['CI=1', { CI: '1' }],
      [
        'npm_config_full empty, as `--full=false` sets it',
        { npm_config_full: '' },
      ],
    ])(
      'with %s in the environment the plan names no reason, only its changed file',
      (_label, env) => {
        const mergeBase = onlyAGlobalFileChanged();

        const result = runCli(repo, env);

        expect(result.status).toBe(0);
        expect(result.stdout).toContain(planLine('full', 1, mergeBase));
      },
    );

    describe('the environment the tests hand a gate child', () => {
      afterEach(() => {
        vi.unstubAllEnvs();
      });

      it('leaves out an inherited CI and npm_config_full, so a CI runner or `npm run review --full` does not turn every spawned gate into a full run', () => {
        vi.stubEnv('CI', 'true');
        vi.stubEnv('npm_config_full', 'true');

        const names = Object.keys(gateEnv()).map((name) => name.toUpperCase());

        expect(names).not.toContain('CI');
        expect(names).not.toContain('NPM_CONFIG_FULL');
      });

      it('leaves out an inherited npm_config_github, so no spawned gate sends itself to GitHub', () => {
        vi.stubEnv('npm_config_github', 'true');

        const names = Object.keys(gateEnv()).map((name) => name.toUpperCase());

        expect(names).not.toContain('NPM_CONFIG_GITHUB');
      });

      it('leaves out an inherited VITEST_MAX_WORKERS, so a test run or shell that sets it does not cap a spawned gate', () => {
        // A lane gate's chain sets it for the tests it runs; a spawned gate
        // that kept it would run its own main-lock chain under that cap.
        vi.stubEnv('VITEST_MAX_WORKERS', '1');

        const names = Object.keys(gateEnv()).map((name) => name.toUpperCase());

        expect(names).not.toContain('VITEST_MAX_WORKERS');
      });

      it('still passes a CI the test sets itself', () => {
        expect(gateEnv({ CI: 'true' }).CI).toBe('true');
      });
    });

    it('clears only after it has the lock: a --full run waiting its turn leaves .cache to the gate ahead of it', async () => {
      const holder = await startHolder(repo, 'holder-wt');
      const waiter = spawnCollected([CLI, 'run', '--full'], repo, {
        npm_config_script_shell: chainShell(),
      });
      await soon(
        waiter.reaches('stderr', /review-gate: waiting for the gate in/),
        'the waiting line',
      );

      // The holder's chain is using these caches right now.
      expect(existsSync(cacheEntry())).toBe(true);
      expect(waiter.out.stdout).not.toContain('cache:');

      holder.child.kill();
      const { code } = await soon(waiter.exited, 'the waiter to run and exit');

      expect(code).toBe(0);
      expect(waiter.out.stdout).toContain('cache:no');
      expect(cacheNames()).toEqual([WARM_STAMP]);
    });

    it('fails closed: a clear that fails exits 1, names the error and never runs the chain', () => {
      // Test only: in the child, deleting .cache fails the way a file another
      // process holds open does on Windows (EBUSY). Nothing else changes.
      write(
        repo,
        'failing-clear.cjs',
        [
          "const fs = require('node:fs');",
          'const realRmSync = fs.rmSync;',
          'fs.rmSync = (target, ...rest) => {',
          "  if (String(target).endsWith('.cache')) {",
          "    const message = 'EBUSY: resource busy or locked, rmdir ' + target;",
          "    throw Object.assign(new Error(message), { code: 'EBUSY' });",
          '  }',
          '  return realRmSync(target, ...rest);',
          '};',
          "require('node:module').syncBuiltinESMExports();",
        ].join('\n'),
      );
      writePackage(repo, RAN_MARKER_CHAIN);

      const result = run(
        repo,
        process.execPath,
        [
          '--require',
          path.join(repo, 'failing-clear.cjs'),
          CLI,
          'run',
          '--full',
        ],
        { npm_config_script_shell: chainShell() },
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        'review-gate run failed: could not clear .cache: EBUSY: resource busy or locked',
      );
      expect(existsSync(path.join(repo, 'ran.txt'))).toBe(false);
    });
  });
});
