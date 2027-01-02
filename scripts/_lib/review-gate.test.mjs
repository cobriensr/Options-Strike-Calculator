// @vitest-environment node

/**
 * Tests for the commit gate: scripts/_lib/review-gate.mjs, its CLI
 * scripts/review-gate.mjs, and .githooks/pre-commit. decideCommit,
 * needsMarker, decidePlanCoverage and planFlags get table tests, clearCaches,
 * the gate-runs ledger and the warm stamp get unit tests (rmSync and
 * renameSync wrapped, see the vi.mock below), and package.json's cache paths
 * are checked against CACHE_DIR. The plan record, `seal` and `readMarker` run
 * in-process against throwaway repos (the test moves into each). Everything
 * else runs real git against throwaway repos under the OS temp dir, with the
 * repo's real hook wired in through an absolute core.hooksPath, so a commit
 * here goes through the same sh -> node -> git path a Claude commit does.
 * Spec: docs/superpowers/specs/commit-gate-2026-10-28.md,
 * docs/superpowers/specs/2026-12-04-gate-tiers-design.md and
 * docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md (the
 * ledger and the stamp).
 *
 * The suite is split in two so vitest runs the halves on separate workers.
 * This file has decideCommit, needsMarker, decidePlanCoverage, planFlags,
 * clearCaches, the cache paths, the ledger, the warm stamp, the plan record
 * and the seal, the hook's main cases and the hook's file mode;
 * review-gate.cli.test.mjs has the hook's partial-commit, rename and
 * plan-coverage cases (and the commits that need no marker), linked worktrees
 * and the CLI. Shared helpers are in review-gate.fixtures.mjs.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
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
import { changedPaths } from './gate-changes.mjs';
import { buildPlan } from './gate-plan.mjs';
import { LOCAL_ENV_VARS } from './git-run.mjs';
import {
  CHECK_FAILED,
  FULL_PLAN,
  NO_MARKER,
  ROOT,
  claudeCommit,
  gateEnv,
  git,
  headSubject,
  initRepo,
  markerFile,
  planFile,
  review,
  run,
  write,
} from './review-gate.fixtures.mjs';
import {
  CACHE_DIR,
  FAILURES_FILE,
  GATE_RUNS_FILE,
  GATE_RUNS_MAX_BYTES,
  LEAVE_LANE_FILE,
  PLAN_FILE,
  TIME_LIMITS_FILE,
  WARM_STAMP,
  appendGateRun,
  cachesWarm,
  chainReporters,
  clearCaches,
  clearFailures,
  clearLeaveRequest,
  clearTimeLimits,
  decideCommit,
  decidePlanCoverage,
  driftedPaths,
  failuresPath,
  needsMarker,
  planFlags,
  readFailures,
  readGateRuns,
  readLeaveRequest,
  readMarker,
  readPlanRecord,
  readTimeLimits,
  seal,
  sealTree,
  stagedPaths,
  timeLimitsPath,
  workingTree,
  writeLeaveRequest,
  writePlanRecord,
  writeWarmStamp,
} from './review-gate.mjs';
import {
  adminDir,
  makeTempDir,
  setupScratchGit,
} from './scratch-git.fixtures.mjs';

// Wraps the real rmSync, renameSync and readdirSync, so every other test here
// deletes, renames and lists for real. The clearCaches tests and the ledger's
// rotation tests queue one call (mockImplementationOnce) to see what it asks of
// the file system, and to fail the way a file another process holds open, or
// has just moved, does, which a real disk won't do on demand. One warm-stamp
// test makes every listing fail, as on a machine with no install above the
// temp folder.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readdirSync: vi.fn(actual.readdirSync),
    renameSync: vi.fn(actual.renameSync),
    rmSync: vi.fn(actual.rmSync),
  };
});

setupScratchGit();

// `changedPaths` and `seal` run git with process.env: a git hook's GIT_DIR and
// GIT_INDEX_FILE would aim them at the real repository.
beforeAll(() => {
  for (const name of LOCAL_ENV_VARS) vi.stubEnv(name, undefined);
});

describe('decideCommit', () => {
  it.each([
    ['nothing is staged', [], []],
    ['nothing is staged and the working tree drifted', [], ['src/edited.ts']],
    ['every staged path matches the sealed tree', ['src/reviewed.ts'], []],
    ['only unstaged paths drifted', ['src/reviewed.ts'], ['unstaged/other.ts']],
  ])('allows the commit (null) when %s', (_label, staged, drifted) => {
    expect(decideCommit({ staged, drifted })).toBeNull();
  });

  it('blocks when a staged path drifted, naming it and the fix', () => {
    const reason = decideCommit({
      staged: ['src/edited.ts'],
      drifted: ['src/edited.ts'],
    });

    expect(typeof reason).toBe('string');
    expect(reason).toContain('src/edited.ts');
    expect(reason).toContain('npm run review');
  });

  it('lists each offending path on its own indented line, in staged order', () => {
    const reason = decideCommit({
      staged: ['src/edited.ts', 'docs/new.md'],
      drifted: ['docs/new.md', 'src/edited.ts'],
    });

    expect(reason).toBe(
      [
        'commit blocked. These staged files changed after the last passing `npm run review`:',
        '  src/edited.ts',
        '  docs/new.md',
        'Run `npm run review`, then commit again.',
      ].join('\n'),
    );
  });

  it('names every staged drifted path and only those', () => {
    const reason = decideCommit({
      staged: ['src/reviewed.ts', 'src/edited.ts', 'docs/new.md'],
      drifted: ['src/edited.ts', 'docs/new.md', 'unstaged/other.ts'],
    });

    expect(reason).toContain('src/edited.ts');
    expect(reason).toContain('docs/new.md');
    expect(reason).not.toContain('src/reviewed.ts');
    expect(reason).not.toContain('unstaged/other.ts');
  });

  it('names paths with spaces and non-ASCII characters verbatim', () => {
    const reason = decideCommit({
      staged: ['docs/café notes.md'],
      drifted: ['docs/café notes.md'],
    });

    expect(reason).toContain('docs/café notes.md');
  });
});

describe('needsMarker', () => {
  it.each([
    ['nothing', []],
    ['only a docs file', ['docs/notes.md']],
    ['only a Markdown file at the root', ['README.md']],
    ['only a Python file', ['ml/a.py']],
    ['only a Python file in a service', ['sidecar/src/a.py']],
    ['only a Python script under scripts/', ['scripts/a.py']],
    ['only a workflow file', ['.github/workflows/x.yml']],
    [
      'only docs, Python and workflow files',
      ['docs/notes.md', 'ml/a.py', '.github/workflows/x.yml'],
    ],
  ])('is false when %s is staged', (_label, staged) => {
    expect(needsMarker(staged)).toBe(false);
  });

  it.each([
    ['a Python file the JS tests read (guarded)', 'nightly/src/constants.py'],
    ['the workflow a JS test reads (guarded)', '.github/workflows/ci.yml'],
    [
      'a doc a JS test reads (guarded)',
      'docs/superpowers/specs/cron-monitor-coverage-2026-10-29.md',
    ],
    ['an app file', 'api/x.ts'],
    ['a scripts file', 'scripts/a.mjs'],
    ['a global file', 'package.json'],
    ['a file in no area', 'LICENSE'],
    ['a tooling file', '.claude/hooks/a.sh'],
  ])('is true when %s is staged', (_label, file) => {
    expect(needsMarker([file])).toBe(true);
  });

  it.each([
    ['first', ['api/x.ts', 'README.md', 'ml/a.py']],
    ['in the middle', ['README.md', 'api/x.ts', 'ml/a.py']],
    ['last', ['README.md', 'ml/a.py', 'api/x.ts']],
  ])(
    'is true when a path that needs one is %s among paths that do not',
    (_label, staged) => {
      expect(needsMarker(staged)).toBe(true);
    },
  );
});

describe('decidePlanCoverage', () => {
  const FIX =
    'Run `npm run review`, then commit again (`npm run review -- --full` if the plan still leaves the area out).';
  const FULL = { full: true, areas: [] };
  const NONE = { full: false, areas: [] };
  const sealed = (...areas) => ({ full: false, areas });

  it.each([
    ['a full plan covers an app file', ['api/x.ts'], FULL],
    ['a full plan covers a global file', ['package.json'], FULL],
    ['a full plan covers a file in no area', ['LICENSE'], FULL],
    [
      'a guarded seal covers a guarded file',
      ['nightly/src/main.py'],
      sealed('guarded'),
    ],
    ['an app seal covers an app file', ['api/x.ts'], sealed('app')],
    [
      'a scripts seal covers a scripts file',
      ['scripts/a.mjs'],
      sealed('scripts'),
    ],
    [
      'a seal of several areas covers a commit across them',
      ['api/x.ts', 'scripts/a.mjs'],
      sealed('app', 'scripts'),
    ],
    [
      'a tooling seal covers a tooling file',
      ['.claude/hooks/a.sh'],
      sealed('tooling'),
    ],
    [
      'a seal of no area covers docs, Python and workflow files',
      ['docs/notes.md', 'ml/a.py', '.github/workflows/x.yml'],
      NONE,
    ],
    ['nothing is staged', [], NONE],
  ])('allows the commit (null): %s', (_label, staged, plan) => {
    expect(decidePlanCoverage({ staged, plan })).toBeNull();
  });

  it.each([
    [
      'an app file after a scripts seal',
      ['api/x.ts'],
      sealed('scripts'),
      'app',
      'api/x.ts',
    ],
    [
      'an app file after a seal of no area',
      ['api/x.ts'],
      NONE,
      'app',
      'api/x.ts',
    ],
    [
      'a guarded file after a scripts seal',
      ['nightly/src/main.py'],
      sealed('scripts'),
      'guarded',
      'nightly/src/main.py',
    ],
    [
      'a scripts file after a guarded seal',
      ['scripts/a.mjs'],
      sealed('guarded'),
      'scripts',
      'scripts/a.mjs',
    ],
    [
      'a tooling file after a scripts seal',
      ['.claude/hooks/a.sh'],
      sealed('scripts'),
      'tooling',
      '.claude/hooks/a.sh',
    ],
    [
      'a global file after a scripts seal',
      ['package.json'],
      sealed('scripts'),
      'global',
      'package.json',
    ],
    [
      'a file in no area after a scripts seal',
      ['LICENSE'],
      sealed('scripts'),
      'unknown',
      'LICENSE',
    ],
    [
      'a global file after a seal of every other sealed area',
      ['package.json'],
      sealed('guarded', 'app', 'scripts', 'tooling'),
      'global',
      'package.json',
    ],
    [
      // `seal` never writes this: a plan with a global path is full. Only a
      // full plan covers global, whatever else a marker says.
      'a global file after a plan that names global but is not full',
      ['package.json'],
      sealed('global', 'guarded', 'app', 'scripts', 'tooling'),
      'global',
      'package.json',
    ],
  ])(
    'blocks %s, naming the area and the path',
    (_label, staged, plan, area, file) => {
      const reason = decidePlanCoverage({ staged, plan });

      expect(reason).toContain(`\`${area}\``);
      expect(reason).toContain(file);
      expect(reason.endsWith(FIX)).toBe(true);
    },
  );

  it('words the block for an area a plan lacks', () => {
    expect(
      decidePlanCoverage({ staged: ['api/x.ts'], plan: sealed('scripts') }),
    ).toBe(
      `commit blocked. api/x.ts is in the \`app\` area, which the last passing \`npm run review\` did not check (its plan covered: scripts). ${FIX}`,
    );
  });

  it('says a plan that covered no area covered none', () => {
    expect(decidePlanCoverage({ staged: ['api/x.ts'], plan: NONE })).toContain(
      '(its plan covered: no area)',
    );
  });

  it('words the block for a path only a full review covers', () => {
    expect(
      decidePlanCoverage({ staged: ['LICENSE'], plan: sealed('scripts') }),
    ).toBe(
      `commit blocked. LICENSE is in no area the gate knows (\`unknown\`), so only a full review checks it, and the last passing \`npm run review\` was not full (its plan covered: scripts). ${FIX}`,
    );
    expect(
      decidePlanCoverage({ staged: ['package.json'], plan: sealed('scripts') }),
    ).toBe(
      `commit blocked. package.json is in the \`global\` area, so only a full review checks it, and the last passing \`npm run review\` was not full (its plan covered: scripts). ${FIX}`,
    );
  });

  it.each([
    [
      'the first path that needs an area, in staged order',
      ['README.md', 'api/x.ts', 'scripts/a.mjs'],
      sealed(),
      'api/x.ts',
      'scripts/a.mjs',
    ],
    [
      'the other order, naming the other path',
      ['README.md', 'scripts/a.mjs', 'api/x.ts'],
      sealed(),
      'scripts/a.mjs',
      'api/x.ts',
    ],
    [
      'the first path the plan lacks, skipping one it covers',
      ['api/x.ts', 'scripts/a.mjs'],
      sealed('app'),
      'scripts/a.mjs',
      'api/x.ts',
    ],
  ])('names %s', (_label, staged, plan, named, skipped) => {
    const reason = decidePlanCoverage({ staged, plan });

    expect(reason).toContain(named);
    expect(reason).not.toContain(skipped);
  });

  // A branch gate's seal (`branch: true`) covers a `global` or `unknown` path
  // only for a commit on a branch: what is committed on main ships with the
  // next push.
  describe('a branch gate', () => {
    const branchSeal = (...areas) => ({ full: false, branch: true, areas });
    const NOT_FULL = 'and the last passing `npm run review` was not full';
    const NEITHER =
      'and the last passing `npm run review` was neither a branch gate nor full';

    it.each([
      [
        'a global and a no-area file',
        ['package.json', 'notes.txt'],
        branchSeal('global'),
      ],
      ['a no-area file, sealed with no area', ['notes.txt'], branchSeal()],
      ['a global file, sealed with no area', ['package.json'], branchSeal()],
    ])('covers %s on a branch', (_label, staged, plan) => {
      expect(decidePlanCoverage({ staged, plan, onBranch: true })).toBeNull();
    });

    it.each([
      ['off a branch', false],
      ['when the caller does not say', undefined],
    ])('covers no global file %s', (_label, onBranch) => {
      const reason = decidePlanCoverage({
        staged: ['package.json', 'notes.txt'],
        plan: branchSeal('global'),
        onBranch,
      });

      expect(reason).toBe(
        `commit blocked. package.json is in the \`global\` area, so only a full review checks it, ${NOT_FULL} (its plan covered: global). ${FIX}`,
      );
    });

    it('covers no no-area file off a branch', () => {
      expect(
        decidePlanCoverage({
          staged: ['notes.txt'],
          plan: branchSeal(),
          onBranch: false,
        }),
      ).toBe(
        `commit blocked. notes.txt is in no area the gate knows (\`unknown\`), so only a full review checks it, ${NOT_FULL} (its plan covered: no area). ${FIX}`,
      );
    });

    it.each([
      ['package.json', 'is in the `global` area'],
      ['notes.txt', 'is in no area the gate knows (`unknown`)'],
    ])(
      'says on a branch that a seal that is neither a branch gate nor full does not cover %s',
      (file, what) => {
        expect(
          decidePlanCoverage({
            staged: [file],
            plan: sealed('app'),
            onBranch: true,
          }),
        ).toBe(
          `commit blocked. ${file} ${what}, so only a branch gate or a full review checks it, ${NEITHER} (its plan covered: app). ${FIX}`,
        );
      },
    );

    it('checks every other area by its name, on a branch too', () => {
      expect(
        decidePlanCoverage({
          staged: ['api/x.ts'],
          plan: branchSeal('global'),
          onBranch: true,
        }),
      ).toBe(
        `commit blocked. api/x.ts is in the \`app\` area, which the last passing \`npm run review\` did not check (its plan covered: global). ${FIX}`,
      );
    });

    it.each([true, false])(
      'leaves a full plan covering a global file, on a branch: %s',
      (onBranch) => {
        expect(
          decidePlanCoverage({
            staged: ['package.json'],
            plan: FULL,
            onBranch,
          }),
        ).toBeNull();
      },
    );
  });
});

describe('planFlags', () => {
  // `full` is what a person asked for, and `ci` is what a CI runner is: the
  // plan names a different reason for each, so they are told apart.
  it.each([
    ['no arguments and no CI', [], {}, { full: false, ci: false }],
    ['--full', ['--full'], {}, { full: true, ci: false }],
    [
      '--full among other arguments',
      ['--other', '--full'],
      {},
      { full: true, ci: false },
    ],
    ['CI=true', [], { CI: 'true' }, { full: false, ci: true }],
    [
      'CI=true and --full',
      ['--full'],
      { CI: 'true' },
      { full: true, ci: true },
    ],
    ['CI=false', [], { CI: 'false' }, { full: false, ci: false }],
    ['CI=1, which is not "true"', [], { CI: '1' }, { full: false, ci: false }],
    ['CI set to undefined', [], { CI: undefined }, { full: false, ci: false }],
    [
      'an argument that only starts with --full',
      ['--fullest'],
      {},
      { full: false, ci: false },
    ],
    // `npm run review --full`, without the `--`, is not passed on as an
    // argument: npm reads it as its own config and sets this variable.
    [
      'npm_config_full=true, as `npm run review --full` sets it',
      [],
      { npm_config_full: 'true' },
      { full: true, ci: false },
    ],
    [
      'npm_config_full empty, as `--full=false` sets it',
      [],
      { npm_config_full: '' },
      { full: false, ci: false },
    ],
    [
      'npm_config_full=false',
      [],
      { npm_config_full: 'false' },
      { full: false, ci: false },
    ],
    [
      'npm_config_full=true and CI=true',
      [],
      { npm_config_full: 'true', CI: 'true' },
      { full: true, ci: true },
    ],
  ])('is decided as %s', (_label, args, env, expected) => {
    expect(planFlags({ args, env })).toEqual({ github: false, ...expected });
  });

  // A gate on GitHub is always the full one, whichever way the flag is typed.
  it.each([
    ['--github', ['--github'], {}, false],
    [
      'npm_config_github=true, as `npm run review --github` sets it',
      [],
      { npm_config_github: 'true' },
      false,
    ],
    ['--github and CI=true', ['--github'], { CI: 'true' }, true],
  ])('sends a full gate to GitHub for %s', (_label, args, env, ci) => {
    expect(planFlags({ args, env })).toEqual({ full: true, ci, github: true });
  });

  it.each([
    ['an argument that only starts with --github', ['--githubx'], {}],
    ['npm_config_github empty', [], { npm_config_github: '' }],
    ['npm_config_github=false', [], { npm_config_github: 'false' }],
  ])('keeps the gate here for %s', (_label, args, env) => {
    expect(planFlags({ args, env })).toEqual({
      full: false,
      ci: false,
      github: false,
    });
  });
});

describe('clearCaches', () => {
  const root = path.resolve('some-worktree');

  beforeEach(() => {
    vi.mocked(rmSync).mockClear();
  });

  afterEach(() => {
    // Back to the wrapped real function, whatever a test left queued.
    vi.mocked(rmSync).mockReset();
  });

  it('deletes <root>/.cache, entries and all, and retries a file that is briefly busy', () => {
    vi.mocked(rmSync).mockImplementationOnce(() => undefined);

    clearCaches(root);

    // maxRetries is what rides out an EBUSY, EPERM or ENOTEMPTY from a
    // scanner or an editor on Windows.
    expect(rmSync).toHaveBeenCalledTimes(1);
    expect(rmSync).toHaveBeenCalledWith(
      path.join(root, CACHE_DIR),
      expect.objectContaining({ recursive: true, force: true, maxRetries: 5 }),
    );
  });

  it('fails closed once the retries run out: the error names the clear and keeps the original text', () => {
    const original = Object.assign(
      new Error("EBUSY: resource busy or locked, rmdir 'some-worktree/.cache'"),
      { code: 'EBUSY' },
    );
    vi.mocked(rmSync).mockImplementationOnce(() => {
      throw original;
    });

    expect(() => clearCaches(root)).toThrow(
      `could not clear ${CACHE_DIR}: ${original.message}`,
    );
  });

  it('keeps the original error as the cause', () => {
    const original = Object.assign(
      new Error('EPERM: operation not permitted'),
      {
        code: 'EPERM',
      },
    );
    vi.mocked(rmSync).mockImplementationOnce(() => {
      throw original;
    });

    expect(() => clearCaches(root)).toThrow(
      expect.objectContaining({ cause: original }),
    );
  });
});

describe("package.json's cache paths", () => {
  // `--full` deletes CACHE_DIR and nothing else. A cache a script keeps
  // somewhere else would survive it, so every one of these flags must point
  // under CACHE_DIR, and the scripts must still use them (a renamed flag finds
  // none, and the check would pass on nothing).
  const { scripts } = JSON.parse(
    readFileSync(path.join(ROOT, 'package.json'), 'utf8'),
  );

  /** Every value given to `flag` in any script, as `{ script, value }`. */
  function valuesOf(flag) {
    const given = new RegExp(`${flag}[= ]["']?([^\\s"']+)`, 'g');
    return Object.entries(scripts).flatMap(([script, command]) =>
      Array.from(command.matchAll(given), (match) => ({
        script,
        value: match[1],
      })),
    );
  }

  it.each(['--cache-location', '--tsBuildInfoFile'])(
    'every %s is under CACHE_DIR, and at least one is given',
    (flag) => {
      const given = valuesOf(flag);

      expect(given.length).toBeGreaterThan(0);
      expect(
        given.filter(({ value }) => !value.startsWith(`${CACHE_DIR}/`)),
      ).toEqual([]);
    },
  );
});

describe('the gate-runs ledger', () => {
  let commonDir = '';

  beforeEach(() => {
    commonDir = makeTempDir('review-gate-ledger-');
  });

  afterEach(() => {
    // Back to the wrapped real function, whatever a test left queued.
    vi.mocked(renameSync).mockReset();
  });

  const current = () => path.join(commonDir, GATE_RUNS_FILE);
  const rotated = () => path.join(commonDir, 'gate-runs.1.jsonl');
  const lineOf = (entry) => `${JSON.stringify(entry)}\n`;

  /** A made-up run, told apart from another by its exit code. */
  const runOf = (code) => ({
    v: 1,
    worktree: `worktree-${code}`,
    queuedAt: '2026-01-02T03:04:05.000Z',
    holds: [
      {
        pipe: 'main',
        kind: 'main',
        lockedAt: '2026-01-02T03:04:06.000Z',
        releasedAt: '2026-01-02T03:05:06.000Z',
      },
    ],
    end: '2026-01-02T03:05:07.000Z',
    full: true,
    areas: ['global'],
    code,
  });

  /** A ledger of two good lines that is `bytes` long (all ASCII). */
  function ledgerOf(bytes) {
    const first = lineOf(runOf(1));
    const bare = lineOf({ ...runOf(2), worktree: '' });
    const worktree = 'w'.repeat(bytes - first.length - bare.length);
    return { worktree, text: first + lineOf({ ...runOf(2), worktree }) };
  }

  it('appends one line per run and reads them back in order', () => {
    appendGateRun(commonDir, runOf(0));
    appendGateRun(commonDir, runOf(3));

    expect(readFileSync(current(), 'utf8')).toBe(
      lineOf(runOf(0)) + lineOf(runOf(3)),
    );
    expect(readGateRuns(commonDir)).toEqual([runOf(0), runOf(3)]);
  });

  it('reads no runs where there is no ledger yet', () => {
    expect(readGateRuns(commonDir)).toEqual([]);
  });

  it('skips a torn line', () => {
    appendGateRun(commonDir, runOf(0));
    appendFileSync(current(), '{"v":1,');

    expect(readGateRuns(commonDir)).toEqual([runOf(0)]);
  });

  it('puts a run added after a torn line on a line of its own', () => {
    appendGateRun(commonDir, runOf(0));
    appendFileSync(current(), '{"v":1,');

    appendGateRun(commonDir, runOf(3));

    expect(readGateRuns(commonDir)).toEqual([runOf(0), runOf(3)]);
  });

  it('moves a ledger at GATE_RUNS_MAX_BYTES to gate-runs.1.jsonl, over the older one, and starts a new one', () => {
    writeFileSync(rotated(), 'an older ledger\n');
    const { worktree, text } = ledgerOf(GATE_RUNS_MAX_BYTES);
    writeFileSync(current(), text);

    appendGateRun(commonDir, runOf(3));

    expect(readFileSync(rotated(), 'utf8')).toBe(text);
    expect(readFileSync(current(), 'utf8')).toBe(lineOf(runOf(3)));
    // Both files, the older one first.
    expect(readGateRuns(commonDir)).toEqual([
      runOf(1),
      { ...runOf(2), worktree },
      runOf(3),
    ]);
  });

  it('leaves a ledger one byte short of GATE_RUNS_MAX_BYTES where it is', () => {
    const { text } = ledgerOf(GATE_RUNS_MAX_BYTES - 1);
    writeFileSync(current(), text);

    appendGateRun(commonDir, runOf(3));

    expect(existsSync(rotated())).toBe(false);
    expect(readFileSync(current(), 'utf8')).toBe(text + lineOf(runOf(3)));
  });

  it('appends all the same when another gate rotated the ledger first', () => {
    writeFileSync(current(), ledgerOf(GATE_RUNS_MAX_BYTES).text);
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOENT: no such file or directory'), {
        code: 'ENOENT',
      });
    });

    appendGateRun(commonDir, runOf(3));

    expect(renameSync).toHaveBeenCalledWith(current(), rotated());
    expect(readGateRuns(commonDir).at(-1)).toEqual(runOf(3));
  });

  it('throws when the ledger cannot be rotated, for the caller to report', () => {
    const { text } = ledgerOf(GATE_RUNS_MAX_BYTES);
    writeFileSync(current(), text);
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('EPERM: operation not permitted'), {
        code: 'EPERM',
      });
    });

    expect(() => appendGateRun(commonDir, runOf(3))).toThrow(
      'EPERM: operation not permitted',
    );
    expect(readFileSync(current(), 'utf8')).toBe(text);
  });
});

describe('the warm stamp', () => {
  let worktree = '';

  const lockFile = () =>
    path.join(worktree, 'node_modules', '.package-lock.json');
  const stampFile = () => path.join(worktree, CACHE_DIR, WARM_STAMP);
  const isWarm = (cwd = 'F:\\x') => cachesWarm({ worktree, cwd });
  const stamp = (cwd = 'F:\\x') => writeWarmStamp({ worktree, cwd });
  /** Set when the install's lock file was last written. */
  const installedAt = (ms) => utimesSync(lockFile(), ms / 1000, ms / 1000);

  beforeEach(() => {
    worktree = makeTempDir('review-gate-warm-');
    // An install: a package (a folder of dot entries alone is none) and npm's
    // lock file, from before anything a test writes.
    write(worktree, 'node_modules/made-up/package.json', '{}\n');
    write(worktree, 'node_modules/.package-lock.json', '{}\n');
    installedAt(Date.now() - 60_000);
  });

  it('writes the folder the chain ran under and the time, making .cache', () => {
    const before = Date.now();
    stamp();

    const written = JSON.parse(readFileSync(stampFile(), 'utf8'));
    expect(written).toEqual({ cwd: 'F:\\x', writtenAt: expect.any(Number) });
    expect(written.writtenAt).toBeGreaterThanOrEqual(before);
    expect(written.writtenAt).toBeLessThanOrEqual(Date.now());
  });

  it('is warm for the folder that wrote it, after the install', () => {
    stamp();

    expect(isWarm()).toBe(true);
  });

  it('is cold with no stamp', () => {
    expect(isWarm()).toBe(false);
  });

  it('is cold under another spelling of the folder', () => {
    stamp('F:\\x');

    expect(isWarm('f:\\x')).toBe(false);
  });

  it('is cold when the install is newer than the stamp', () => {
    stamp();
    installedAt(Date.now() + 60_000);

    expect(isWarm()).toBe(false);
  });

  it('is cold when the install and the stamp are of the same time', () => {
    const at = 1_700_000_000_000;
    write(
      worktree,
      `${CACHE_DIR}/${WARM_STAMP}`,
      JSON.stringify({ cwd: 'F:\\x', writtenAt: at }),
    );
    installedAt(at);

    expect(isWarm()).toBe(false);
  });

  it('is cold with no .package-lock.json', () => {
    stamp();
    rmSync(lockFile());

    expect(isWarm()).toBe(false);
  });

  it('is cold when no folder at or above it holds an install', () => {
    stamp();
    vi.mocked(readdirSync).mockImplementation(() => {
      throw Object.assign(new Error('ENOENT: no such file or directory'), {
        code: 'ENOENT',
      });
    });
    try {
      expect(isWarm()).toBe(false);
    } finally {
      vi.mocked(readdirSync).mockReset();
    }
  });

  // A worktree with no install of its own uses the one above it, as Node does.
  // Both folders are inside the temp folder, since the walk up does not stop
  // there.
  describe('in a worktree that uses the install above it', () => {
    let main = '';

    /** Set when the main checkout's lock file was last written. */
    const mainInstalledAt = (ms) =>
      utimesSync(
        path.join(main, 'node_modules', '.package-lock.json'),
        ms / 1000,
        ms / 1000,
      );

    /** What a worktree with no install of its own may hold. */
    const OWN_FOLDERS = [
      ['no node_modules', () => {}],
      [
        'only a .vite folder in its node_modules',
        () => write(worktree, 'node_modules/.vite/made-up.json', '{}\n'),
      ],
    ];

    beforeEach(() => {
      main = makeTempDir('review-gate-warm-main-');
      write(main, 'node_modules/made-up/package.json', '{}\n');
      write(main, 'node_modules/.package-lock.json', '{}\n');
      mainInstalledAt(Date.now() - 60_000);
      worktree = path.join(main, '.worktrees', 'wt');
      mkdirSync(worktree, { recursive: true });
    });

    it.each(OWN_FOLDERS)(
      'is warm with %s, for an install above older than the stamp',
      (_what, own) => {
        own();
        stamp();

        expect(isWarm()).toBe(true);
      },
    );

    it.each(OWN_FOLDERS)(
      'is cold with %s, for an install above newer than the stamp',
      (_what, own) => {
        own();
        stamp();
        mainInstalledAt(Date.now() + 60_000);

        expect(isWarm()).toBe(false);
      },
    );

    it('is cold when its own node_modules holds a package and no .package-lock.json', () => {
      write(worktree, 'node_modules/made-up/package.json', '{}\n');
      stamp();

      expect(isWarm()).toBe(false);
    });
  });

  it.each([
    ['is torn', '{"cwd":"F:\\\\x",'],
    ['is not an object', 'null'],
    ['has a time that is not a number', '{"cwd":"F:\\\\x","writtenAt":"9e15"}'],
  ])('is cold with a stamp that %s', (_what, body) => {
    write(worktree, `${CACHE_DIR}/${WARM_STAMP}`, body);

    expect(isWarm()).toBe(false);
  });
});

describe.each([
  [
    'the time-limit file',
    TIME_LIMITS_FILE,
    timeLimitsPath,
    readTimeLimits,
    clearTimeLimits,
  ],
  [
    'the failures file',
    FAILURES_FILE,
    failuresPath,
    readFailures,
    clearFailures,
  ],
])('%s', (_what, name, pathOf, read, clearFile) => {
  // The library reads the git dir of the current directory, so each test moves
  // into its own repo.
  let repo = '';

  beforeEach(() => {
    repo = initRepo(makeTempDir('review-gate-limits-'));
    process.chdir(repo);
  });

  afterEach(() => {
    process.chdir(ROOT);
  });

  const file = () => path.join(adminDir(repo), name);

  it("is this worktree's, in its git dir", () => {
    expect(pathOf()).toBe(path.resolve(file()));
  });

  it('holds no entry where there is no file', () => {
    expect(read()).toEqual([]);
  });

  it('gives back what was appended, skipping a torn line', () => {
    const first = { kind: 'test', test: 'one' };
    const second = { kind: 'hook', test: null };
    appendFileSync(file(), `${JSON.stringify(first)}\n`);
    appendFileSync(file(), '{"kind":\n');
    appendFileSync(file(), `${JSON.stringify(second)}\n`);

    expect(read()).toEqual([first, second]);
  });

  it('is emptied by a clear, which is fine with nothing to clear', () => {
    appendFileSync(file(), '{"kind":"rpc"}\n');

    clearFile();
    clearFile();

    expect(existsSync(file())).toBe(false);
    expect(read()).toEqual([]);
  });

  it('throws when the file cannot be read, for the caller to report', () => {
    mkdirSync(file());

    expect(() => read()).toThrow(/EISDIR/);
  });
});

describe('chainReporters', () => {
  const file = 'C:/made-up/review-gate-time-limits.jsonl';
  const failuresFile = 'C:/made-up/review-gate-failures.jsonl';
  const reporter = expect.stringMatching(/gate-time-limits-reporter\.mjs$/);

  it.each([
    [true, false, ['agent']],
    [false, false, ['default']],
    [true, true, ['agent', 'github-actions']],
    [false, true, ['default', 'github-actions']],
  ])(
    'names Vitest own pick for agent %s and githubActions %s, then the recorder',
    (agent, githubActions, own) => {
      expect(
        chainReporters({ agent, githubActions, file, failuresFile }),
      ).toEqual([...own, [reporter, { file, failuresFile }]]);
    },
  );

  it('names the recorder by its absolute path, a file that is there', () => {
    const [name] = chainReporters({
      agent: true,
      githubActions: false,
      file,
      failuresFile,
    }).at(-1);

    expect(path.isAbsolute(name)).toBe(true);
    expect(existsSync(name)).toBe(true);
  });

  it('leaves the outer gate and CI out of a child gate', () => {
    const names = ['REVIEW_GATE_VITEST_REPORTERS', 'GITHUB_ACTIONS'];
    const before = names.map((name) => process.env[name]);
    for (const name of names) vi.stubEnv(name, 'set-by-the-test');

    const env = gateEnv();
    for (const [i, name] of names.entries()) vi.stubEnv(name, before[i]);

    for (const name of names) expect(env).not.toHaveProperty(name);
  });
});

describe('the plan record, seal and readMarker', () => {
  // These call the library in this process, so each test moves into its own
  // repo (changedPaths and the git dir are the current directory's) and sets
  // the event `npm run review` gives the chain's `seal`.
  const eventBefore = process.env.npm_lifecycle_event;
  let repo = '';

  beforeEach(() => {
    repo = initRepo(makeTempDir('review-gate-plan-'));
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    process.chdir(repo);
    vi.stubEnv('npm_lifecycle_event', 'review');
  });

  afterEach(() => {
    process.chdir(ROOT);
    vi.stubEnv('npm_lifecycle_event', eventBefore);
  });

  /** Record the plan `run` would make for these changed paths; return it. */
  function recordFor(paths, { full = false, onBranch = false } = {}) {
    const plan = buildPlan({ paths, full, ci: false, onBranch });
    writePlanRecord({ plan });
    return plan;
  }

  function leftoverTempIndexes() {
    return readdirSync(adminDir(repo)).filter((name) =>
      name.startsWith('review-gate-index'),
    );
  }

  /** A marker body for the commit the repo is at, with `plan` unless undefined. */
  function markerBody(plan) {
    review(repo);
    const { tree, head } = JSON.parse(readFileSync(markerFile(repo), 'utf8'));
    return JSON.stringify({
      tree,
      head,
      sealedAt: '2026-12-04T00:00:00.000Z',
      ...(plan === undefined ? {} : { plan }),
    });
  }

  describe('writePlanRecord and readPlanRecord', () => {
    const plan = buildPlan({
      paths: ['scripts/a.mjs', 'docs/d.md'],
      full: false,
      ci: false,
    });
    // The seal keeps `{ full, areas }` and the record keeps what the run needs
    // to check the plan still holds: the plan's Vitest stages are for the chain
    // and the summary, so the record leaves `vitest` out.
    const recorded = {
      full: plan.full,
      areas: plan.areas,
      extraTests: plan.extraTests,
      paths: plan.paths,
      reason: plan.reason,
    };

    /** What `readPlanRecord` gives for a record with no lane and no start tree. */
    const PLAIN = { plan: recorded, lane: null, startTree: null };

    it('keep the plan in this worktree git dir, and read back what was written', () => {
      writePlanRecord({ plan });

      expect(existsSync(path.join(adminDir(repo), PLAN_FILE))).toBe(true);
      expect(readPlanRecord()).toEqual(PLAIN);
    });

    it('keep the lane of an app chain in the small lane', () => {
      writePlanRecord({ plan, lane: 'app' });

      expect(readPlanRecord()).toEqual({ ...PLAIN, lane: 'app' });
    });

    it.each([
      ['a SHA-1 tree id', 'a'.repeat(40)],
      ['a SHA-256 tree id', 'b'.repeat(64)],
    ])('keep the tree a gate started from: %s', (_label, startTree) => {
      writePlanRecord({ plan, startTree });

      expect(readPlanRecord()).toEqual({ ...PLAIN, startTree });
    });

    it('write no start tree when none is given', () => {
      writePlanRecord({ plan });

      const written = JSON.parse(readFileSync(planFile(repo), 'utf8'));
      expect(written).not.toHaveProperty('startTree');
    });

    it.each([
      ['a ref name', 'HEAD'],
      ['a number', 7],
      ['an option', '--output=x'],
    ])(
      'read a start tree that is no object id (%s) as null: it goes to git',
      (_label, startTree) => {
        writeFileSync(planFile(repo), JSON.stringify({ plan, startTree }));

        expect(readPlanRecord().startTree).toBeNull();
      },
    );

    it.each([
      ['no lane', undefined],
      ['a null lane', null],
      ['a small lane', 'small'],
      ['a main lane', 'main'],
    ])('write no lane for %s, and read it as null', (_label, lane) => {
      writePlanRecord({ plan, lane });

      const written = JSON.parse(readFileSync(planFile(repo), 'utf8'));
      expect(written).not.toHaveProperty('lane');
      expect(readPlanRecord()).toEqual(PLAIN);
    });

    it('read a lane it does not know as null', () => {
      writeFileSync(planFile(repo), JSON.stringify({ plan, lane: 'big' }));

      expect(readPlanRecord().lane).toBeNull();
    });

    it('read back the plan without its Vitest stages, though the plan has them', () => {
      expect(plan.vitest).toEqual(['scripts-vitest']);
      writePlanRecord({ plan });

      const read = readPlanRecord();
      expect(read.plan).not.toHaveProperty('vitest');
      expect(Object.keys(read.plan).sort()).toEqual(
        Object.keys(recorded).sort(),
      );
    });

    it('read null when no run has recorded a plan', () => {
      expect(readPlanRecord()).toBeNull();
    });

    it('write over an earlier plan', () => {
      writePlanRecord({ plan: FULL_PLAN, lane: 'app' });
      writePlanRecord({ plan });

      expect(readPlanRecord()).toEqual(PLAIN);
    });

    it.each([
      ['not JSON', '{not json', 'not valid JSON'],
      ['an empty object', '{}', 'expected { plan'],
      ['an array', '[]', 'expected { plan'],
      ['null', 'null', 'expected { plan'],
      ['a plan that is a string', '{"plan":"full"}', 'expected { plan'],
      [
        'a full flag that is not a boolean',
        JSON.stringify({ plan: { ...plan, full: 'yes' } }),
        'expected { plan',
      ],
      [
        'an area that does not exist',
        JSON.stringify({ plan: { ...plan, areas: ['nonsense'] } }),
        'expected { plan',
      ],
      [
        'areas that are not a list',
        JSON.stringify({ plan: { ...plan, areas: 'scripts' } }),
        'expected { plan',
      ],
      [
        'paths that are not strings',
        JSON.stringify({ plan: { ...plan, paths: [1] } }),
        'expected { plan',
      ],
      [
        'extra tests that are missing',
        JSON.stringify({ plan: { ...plan, extraTests: undefined } }),
        'expected { plan',
      ],
      [
        'a reason that is not a string',
        JSON.stringify({ plan: { ...plan, reason: 7 } }),
        'expected { plan',
      ],
      ...[['yes'], [false], [null]].map(([branch]) => [
        `a branch flag of ${JSON.stringify(branch)}`,
        JSON.stringify({ plan: { ...plan, branch } }),
        'expected { plan',
      ]),
    ])(
      'throw on a corrupt record (%s): fails closed',
      (_label, body, detail) => {
        writeFileSync(planFile(repo), body);

        expect(() => readPlanRecord()).toThrow('corrupt plan record');
        expect(() => readPlanRecord()).toThrow(detail);
      },
    );

    it('name the shape of a plan, its branch flag among it, for a corrupt record', () => {
      writeFileSync(planFile(repo), JSON.stringify({ plan: {} }));

      expect(() => readPlanRecord()).toThrow(
        'expected { plan: { full, areas, extraTests, paths, reason, branch?: true } }.',
      );
    });

    it('keep branch: true of a branch plan, and give no such key to any other', () => {
      const branchPlan = buildPlan({
        paths: ['.gitattributes'],
        full: false,
        ci: false,
        onBranch: true,
      });
      expect(branchPlan.branch).toBe(true);

      writePlanRecord({ plan: branchPlan });
      expect(readPlanRecord().plan.branch).toBe(true);

      writePlanRecord({ plan });
      expect(readPlanRecord().plan).not.toHaveProperty('branch');
    });
  });

  describe('the leave request', () => {
    const request = {
      stage: 'scripts-vitest',
      reason: 'the selection holds the spawn test scripts/_lib/x.test.mjs',
    };
    const leaveFile = () => path.join(adminDir(repo), LEAVE_LANE_FILE);

    it('is kept beside the plan record, and read back as written', () => {
      writeLeaveRequest(request);

      expect(existsSync(leaveFile())).toBe(true);
      expect(readLeaveRequest()).toEqual(request);
    });

    it('reads null when no run asked to leave', () => {
      expect(readLeaveRequest()).toBeNull();
    });

    it.each([
      ['torn', '{"stage":"vitest","rea'],
      ['empty', ''],
      ['an empty object', '{}'],
      ['null', 'null'],
      ['an array', '[]'],
      ['without a reason', '{"stage":"vitest"}'],
      ['with a stage that is not a string', '{"stage":1,"reason":"r"}'],
    ])('reads unreadable for a file that is %s', (_label, body) => {
      writeFileSync(leaveFile(), body);

      expect(readLeaveRequest()).toBe('unreadable');
    });

    it('is gone after clearLeaveRequest, which also takes no request', () => {
      writeLeaveRequest(request);
      clearLeaveRequest();

      expect(existsSync(leaveFile())).toBe(false);
      expect(readLeaveRequest()).toBeNull();
      expect(() => clearLeaveRequest()).not.toThrow();
    });
  });

  describe('workingTree', () => {
    it('is the tree seal seals: every change and untracked file, no ignored one, and no temp index left', () => {
      write(repo, 'a.txt', 'changed\n');
      write(repo, 'untracked.txt', 'u\n');
      write(repo, 'ignored.txt', 'i\n');
      const staged = git(repo, 'diff', '--cached', '--name-only');

      const tree = workingTree();

      expect(
        git(repo, 'ls-tree', '-r', '--name-only', tree).split('\n'),
      ).toEqual(['.gitignore', 'a.txt', 'b.txt', 'untracked.txt']);
      expect(git(repo, 'show', `${tree}:a.txt`)).toBe('changed');
      // The real index is as it was.
      expect(git(repo, 'diff', '--cached', '--name-only')).toBe(staged);
      expect(leftoverTempIndexes()).toEqual([]);
      recordFor(null, { full: true });
      expect(seal().tree).toBe(tree);
    });
  });

  describe('seal', () => {
    it('refuses without a plan on record, and writes no marker', () => {
      expect(() => seal()).toThrow(
        new Error('no plan on record for this run; run npm run review'),
      );

      expect(existsSync(markerFile(repo))).toBe(false);
    });

    it('records the plan in the marker: the full flag and the sealed areas only', () => {
      write(repo, 'scripts/a.mjs', 'a\n');
      write(repo, 'docs/d.md', 'd\n');
      write(repo, 'ml/m.py', 'm\n');
      recordFor(['docs/d.md', 'ml/m.py', 'scripts/a.mjs']);

      seal();

      // Docs and python are not checked by any plan, so no marker claims them.
      const expected = { full: false, areas: ['scripts'] };
      expect(readMarker().plan).toEqual(expected);
      expect(JSON.parse(readFileSync(markerFile(repo), 'utf8')).plan).toEqual(
        expected,
      );
    });

    it('records a full plan as full, whatever its paths', () => {
      write(repo, 'scripts/a.mjs', 'a\n');
      recordFor(['scripts/a.mjs'], { full: true });

      seal();

      expect(readMarker().plan).toEqual({ full: true, areas: ['scripts'] });
    });

    it('refuses a file that joined the changed set during the run, naming it and writing no marker', () => {
      write(repo, 'scripts/a.mjs', 'a\n');
      recordFor(['scripts/a.mjs']);
      write(repo, 'scripts/new.mjs', 'created by another session\n');

      expect(() => seal()).toThrow(
        new Error(
          'files changed during the run: scripts/new.mjs; run npm run review again',
        ),
      );

      expect(existsSync(markerFile(repo))).toBe(false);
      expect(leftoverTempIndexes()).toEqual([]);
    });

    it('names only the new files that are in one of the plan areas', () => {
      write(repo, 'scripts/a.mjs', 'a\n');
      recordFor(['scripts/a.mjs']);
      write(repo, 'scripts/new.mjs', 'in the scripts area\n');
      write(repo, 'scripts/_lib/new.mjs', 'in the scripts area\n');
      write(repo, 'docs/d.md', 'docs need no check\n');
      write(repo, 'src/new.ts', 'an area the plan does not cover\n');
      write(repo, 'LICENSE', 'no area at all\n');

      expect(() => seal()).toThrow(
        new Error(
          'files changed during the run: scripts/_lib/new.mjs, scripts/new.mjs; run npm run review again',
        ),
      );
    });

    it('counts a new file that another session committed (still unpushed), not only an untracked one', () => {
      write(repo, 'scripts/a.mjs', 'a\n');
      recordFor(['scripts/a.mjs']);
      write(repo, 'scripts/new.mjs', 'created\n');
      git(repo, 'add', '--', 'scripts/new.mjs');
      git(
        repo,
        'commit',
        '-q',
        '-m',
        'another session commits scripts/new.mjs',
      );

      expect(() => seal()).toThrow(
        'files changed during the run: scripts/new.mjs;',
      );
    });

    it.each([
      ['a docs file', 'docs/x.md'],
      ['a python file', 'ml/x.py'],
      [
        'a file in an area the plan does not cover (the hook checks it when staged)',
        'src/new.ts',
      ],
      ['a file in no area (the hook wants a full plan for it)', 'LICENSE'],
    ])(
      'seals when %s joined the changed set during the run',
      (_label, file) => {
        write(repo, 'scripts/a.mjs', 'a\n');
        recordFor(['scripts/a.mjs']);
        write(repo, file, 'created by another session\n');

        seal();

        expect(readMarker().plan).toEqual({ full: false, areas: ['scripts'] });
      },
    );

    it('seals a full plan even when a file joined its area during the run', () => {
      write(repo, 'scripts/a.mjs', 'a\n');
      recordFor(['scripts/a.mjs'], { full: true });
      write(repo, 'scripts/new.mjs', 'created by another session\n');

      seal();

      expect(readMarker().plan.full).toBe(true);
    });

    it('records a branch gate as one in the marker', () => {
      write(repo, '.gitattributes', '# made up\n');
      recordFor(['.gitattributes'], { onBranch: true });

      const marker = seal();

      const expected = { full: false, branch: true, areas: ['global'] };
      expect(marker.plan).toStrictEqual(expected);
      expect(readMarker().plan).toStrictEqual(expected);
    });

    // A branch gate's seal covers a `global` or `unknown` file whatever the
    // marker's areas say, so one that joins during the run has to be refused.
    // A plan made by a lone `unknown` path has no area on record at all.
    it.each([
      ['a global path', '.gitattributes', 'package.json'],
      ['a no-area path', '.gitattributes', 'LICENSE'],
      ['a global path, planned with no area', 'notes.txt', 'package.json'],
      ['a no-area path, planned with no area', 'notes.txt', 'LICENSE'],
    ])(
      'refuses a branch gate for %s that joined during the run',
      (_label, planned, joined) => {
        write(repo, planned, '# made up\n');
        const plan = recordFor([planned], { onBranch: true });
        expect(plan.branch).toBe(true);
        write(repo, joined, 'created by another session\n');

        expect(() => seal()).toThrow(
          new Error(
            `files changed during the run: ${joined}; run npm run review again`,
          ),
        );
        expect(existsSync(markerFile(repo))).toBe(false);
      },
    );

    it.each([
      ['a docs file', 'docs/x.md'],
      ['an app file (the hook checks it when staged)', 'src/new.ts'],
    ])(
      'seals a branch gate when %s joined during the run',
      (_label, joined) => {
        write(repo, '.gitattributes', '# made up\n');
        recordFor(['.gitattributes'], { onBranch: true });
        write(repo, joined, 'created by another session\n');

        seal();

        expect(readMarker().plan).toStrictEqual({
          full: false,
          branch: true,
          areas: ['global'],
        });
      },
    );

    it('seals a later edit to a path the plan already had, with its new content', () => {
      write(repo, 'scripts/a.mjs', 'as planned\n');
      recordFor(['scripts/a.mjs']);
      write(repo, 'scripts/a.mjs', 'edited after the plan\n');

      const marker = seal();

      expect(git(repo, 'show', `${marker.tree}:scripts/a.mjs`)).toBe(
        'edited after the plan',
      );
    });

    it('seals when a planned path dropped out of the changed set', () => {
      write(repo, 'scripts/a.mjs', 'a\n');
      recordFor(['scripts/a.mjs']);
      rmSync(path.join(repo, 'scripts', 'a.mjs'));

      seal();

      expect(readMarker().plan).toEqual({ full: false, areas: ['scripts'] });
    });

    it('refuses, saying so, when git cannot list the changed paths to check a non-full plan', () => {
      write(repo, 'scripts/a.mjs', 'a\n');
      recordFor(['scripts/a.mjs']);
      git(repo, 'update-ref', '-d', 'refs/remotes/origin/main');

      expect(() => seal()).toThrow(
        new Error(
          'could not list the changed paths to check the plan; run npm run review again',
        ),
      );

      expect(existsSync(markerFile(repo))).toBe(false);
    });

    it('does not list the changed paths for a full plan, so a failed listing does not stop it', () => {
      recordFor(null, { full: true });
      git(repo, 'update-ref', '-d', 'refs/remotes/origin/main');

      seal();

      expect(readMarker().plan).toEqual({ full: true, areas: [] });
    });
  });

  describe('who may seal', () => {
    it.each([
      ['seal', () => seal()],
      ['sealTree', () => sealTree(workingTree())],
    ])(
      '%s refuses unless npm runs it as part of the review script, and writes no marker',
      (_name, sealing) => {
        recordFor(null, { full: true });

        for (const event of [undefined, 'test']) {
          vi.stubEnv('npm_lifecycle_event', event);

          expect(sealing).toThrow('only `npm run review` may seal');
        }
        expect(existsSync(markerFile(repo))).toBe(false);
      },
    );
  });

  // A full gate that ran on GitHub: the tree handed in is the snapshot it ran
  // on, which the working copy may have left behind since.
  describe('sealTree', () => {
    it('seals the tree handed in, as a full plan, with no plan on record', () => {
      write(repo, 'scripts/a.mjs', 'in the snapshot\n');
      write(repo, 'docs/d.md', 'd\n');
      const tree = workingTree();
      write(repo, 'scripts/a.mjs', 'edited since\n');

      const marker = sealTree(tree);

      expect(marker).toStrictEqual({
        tree,
        head: git(repo, 'rev-parse', 'HEAD'),
        sealedAt: expect.any(String),
        plan: { full: true, areas: ['scripts'] },
      });
      expect(JSON.parse(readFileSync(markerFile(repo), 'utf8'))).toEqual(
        marker,
      );
      expect(existsSync(planFile(repo))).toBe(false);
    });

    it('writes the marker a local full gate writes for the same changes', () => {
      // One path of each area, and one in none.
      for (const file of [
        'package.json',
        '.github/workflows/ci.yml',
        'src/new.ts',
        'scripts/a.mjs',
        'docs/d.md',
        '.claude/hooks/a.mjs',
        'ml/m.py',
        'LICENSE',
      ]) {
        write(repo, file, 'made up\n');
      }
      recordFor(changedPaths().paths, { full: true });
      const local = seal();
      rmSync(markerFile(repo));

      const handed = sealTree(local.tree);

      expect(local.plan.areas).toEqual([
        'global',
        'guarded',
        'app',
        'scripts',
        'tooling',
      ]);
      expect(handed).toStrictEqual({
        ...local,
        sealedAt: expect.any(String),
      });
    });

    it('takes its areas from the sealed tree, not from the working copy as it is now', () => {
      write(repo, 'scripts/a.mjs', 'a\n');
      const tree = workingTree();
      write(repo, 'src/new.ts', 'made during the run\n');

      expect(sealTree(tree).plan).toStrictEqual({
        full: true,
        areas: ['scripts'],
      });
    });

    it('seals a full plan whatever plan a run left on record, without checking that one', () => {
      write(repo, 'scripts/a.mjs', 'a\n');
      recordFor(['scripts/a.mjs']);
      write(repo, 'scripts/new.mjs', 'made during the run\n');
      const tree = workingTree();

      expect(sealTree(tree).plan).toStrictEqual({
        full: true,
        areas: ['scripts'],
      });
    });

    it('seals a full plan with no area when git cannot list the changes, as a local full gate does', () => {
      write(repo, 'scripts/a.mjs', 'a\n');
      git(repo, 'update-ref', '-d', 'refs/remotes/origin/main');

      expect(sealTree(workingTree()).plan).toStrictEqual({
        full: true,
        areas: [],
      });
    });

    it.each([
      ['nothing', undefined],
      ['empty', ''],
      ['a ref name', 'HEAD'],
      ['a short id', 'a'.repeat(12)],
      ['an id with a newline', `${'a'.repeat(40)}\n`],
      ['an option', '--output=x'],
    ])(
      'refuses a value that is not a full object id (%s), and writes no marker',
      (_label, value) => {
        expect(() => sealTree(value)).toThrow('not a full object id');

        expect(existsSync(markerFile(repo))).toBe(false);
      },
    );

    it('throws, and writes no marker, when git does not hold the tree', () => {
      expect(() => sealTree('1'.repeat(40))).toThrow(/git diff .*bad object/);

      expect(existsSync(markerFile(repo))).toBe(false);
    });

    it('leaves the commit check to block an edit made since the snapshot', () => {
      write(repo, 'src/kept.ts', 'in the snapshot\n');
      write(repo, 'src/edited.ts', 'in the snapshot\n');
      const tree = workingTree();
      write(repo, 'src/edited.ts', 'edited during the run\n');
      sealTree(tree);

      // What the hook's `check` asks, in its order (scripts/review-gate.mjs).
      const check = () => {
        const staged = stagedPaths();
        const marker = readMarker();
        return (
          decideCommit({ staged, drifted: driftedPaths(marker.tree) }) ??
          decidePlanCoverage({ staged, plan: marker.plan })
        );
      };

      git(repo, 'add', '--', 'src/kept.ts');
      expect(check()).toBeNull();
      git(repo, 'add', '--', 'src/edited.ts');
      expect(check()).toContain('\n  src/edited.ts\n');
    });
  });

  describe('readMarker and the plan', () => {
    it('reads the plan a marker holds', () => {
      writeFileSync(
        markerFile(repo),
        markerBody({ full: false, areas: ['scripts', 'guarded'] }),
      );

      expect(readMarker().plan).toEqual({
        full: false,
        areas: ['scripts', 'guarded'],
      });
    });

    it('keeps only full and areas of the plan', () => {
      writeFileSync(
        markerFile(repo),
        markerBody({ full: false, areas: ['scripts'], extra: 'dropped' }),
      );

      expect(readMarker().plan).toStrictEqual({
        full: false,
        areas: ['scripts'],
      });
    });

    it('keeps branch: true of a branch gate, and gives no such key without it', () => {
      writeFileSync(
        markerFile(repo),
        markerBody({ full: false, branch: true, areas: ['global'] }),
      );
      expect(readMarker().plan).toStrictEqual({
        full: false,
        branch: true,
        areas: ['global'],
      });

      writeFileSync(
        markerFile(repo),
        markerBody({ full: false, areas: ['global'] }),
      );
      expect(readMarker().plan).toStrictEqual({
        full: false,
        areas: ['global'],
      });
    });

    it('reads an old three-field marker as a full plan', () => {
      writeFileSync(markerFile(repo), markerBody(undefined));

      expect(readMarker().plan).toEqual({ full: true, areas: [] });
    });

    it.each([
      ['a full flag that is not a boolean', { full: 'yes', areas: [] }],
      ['a missing full flag', { areas: [] }],
      ['areas that are missing', { full: true }],
      ['areas that are not a list', { full: true, areas: 'scripts' }],
      ['an area that does not exist', { full: false, areas: ['nonsense'] }],
      ['an area that is not a string', { full: false, areas: [3] }],
      ['a plan that is null', null],
      ['a plan that is a list', []],
      ['a plan that is a string', 'full'],
      [
        'a branch flag that is a string',
        { full: false, branch: 'yes', areas: [] },
      ],
      [
        'a branch flag that is false',
        { full: false, branch: false, areas: [] },
      ],
      ['a branch flag that is null', { full: false, branch: null, areas: [] }],
    ])('throws on a corrupt marker: %s', (_label, plan) => {
      writeFileSync(markerFile(repo), markerBody(plan));

      expect(() => readMarker()).toThrow('corrupt review marker');
      expect(() => readMarker()).toThrow('plan: { full: boolean, areas');
    });
  });
});

describe('pre-commit hook', () => {
  let repo = '';

  beforeEach(() => {
    repo = initRepo(makeTempDir('review-gate-'));
  });

  it('allows a commit whose staged content the last review sealed', () => {
    write(repo, 'a.txt', 'a reviewed\n');
    write(repo, 'c.txt', 'new, untracked when sealed\n');
    review(repo);
    git(repo, 'add', '--', 'a.txt', 'c.txt');

    const result = claudeCommit(repo);

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(headSubject(repo)).toBe('claude');
  });

  it('blocks a staged file edited after the seal and names it', () => {
    // An app file: a docs-only commit needs no seal, so it is never blocked.
    const file = 'src/café notes.ts';
    write(repo, file, 'reviewed\n');
    review(repo);
    write(repo, file, 'edited after the review\n');
    git(repo, 'add', '--', file);

    const result = claudeCommit(repo);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(file);
    expect(result.stderr).toContain('npm run review');
    expect(headSubject(repo)).toBe('base');
  });

  it('checks the index git commits with -a, not the on-disk index', () => {
    review(repo);
    write(repo, 'a.txt', 'edited after the review, never staged\n');

    const result = claudeCommit(repo, '-a');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('a.txt');
    expect(headSubject(repo)).toBe('base');
  });

  it('explains a sealed tree that git gc pruned, instead of a raw bad-object error', () => {
    write(repo, 'a.txt', 'a reviewed\n');
    write(repo, 'b.txt', 'b reviewed, left unstaged\n');
    review(repo);
    const { tree } = JSON.parse(readFileSync(markerFile(repo), 'utf8'));
    git(repo, 'prune', '--expire=now');
    expect(run(repo, 'git', ['cat-file', '-t', tree]).status).not.toBe(0);
    // Only a.txt is staged, so the index tree differs from the sealed one.
    // Staging both would make `git commit` write the identical tree back
    // before the hook runs, and the commit would rightly pass.
    git(repo, 'add', '--', 'a.txt');

    const result = claudeCommit(repo);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `${CHECK_FAILED} the sealed tree ${tree} is no longer in the object ` +
        'store (git gc prunes unreferenced objects after about two weeks). ' +
        `git cat-file -t ${tree}: fatal: git cat-file: could not get object ` +
        'info. Run `npm run review`, then commit again.',
    );
    expect(result.stderr).not.toContain('bad object');
    expect(headSubject(repo)).toBe('base');
  });

  it('says what git found when the sealed id names an object that is not a tree', () => {
    review(repo);
    // A valid object id, so readMarker accepts it, but a blob.
    const blob = git(repo, 'rev-parse', 'HEAD:a.txt');
    const marker = JSON.parse(readFileSync(markerFile(repo), 'utf8'));
    writeFileSync(markerFile(repo), JSON.stringify({ ...marker, tree: blob }));
    write(repo, 'a.txt', 'edited\n');
    git(repo, 'add', '--', 'a.txt');

    const result = claudeCommit(repo);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `${CHECK_FAILED} the sealed tree ${blob} is no longer in the object ` +
        'store (git gc prunes unreferenced objects after about two weeks). ' +
        `git cat-file -t ${blob} printed "blob". ` +
        'Run `npm run review`, then commit again.',
    );
    expect(headSubject(repo)).toBe('base');
  });

  it('blocks when no review has sealed this worktree', () => {
    write(repo, 'a.txt', 'never reviewed\n');
    git(repo, 'add', '--', 'a.txt');

    const result = claudeCommit(repo);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `review-gate: commit blocked. ${NO_MARKER}`,
    );
    expect(headSubject(repo)).toBe('base');
  });

  it('allows a commit when reviewed changes are left unstaged', () => {
    write(repo, 'a.txt', 'a reviewed\n');
    write(repo, 'b.txt', 'b reviewed, left for another session\n');
    review(repo);
    git(repo, 'add', '--', 'a.txt');

    const result = claudeCommit(repo);

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(headSubject(repo)).toBe('claude');
    expect(git(repo, 'status', '--porcelain')).toBe('M b.txt');
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['"0"', '0'],
  ])(
    'lets the commit through without the gate when CLAUDECODE is %s',
    (_label, claudecode) => {
      write(repo, 'a.txt', 'never reviewed\n');
      git(repo, 'add', '--', 'a.txt');

      const result = run(repo, 'git', ['commit', '-q', '-m', 'owner'], {
        CLAUDECODE: claudecode,
      });

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(headSubject(repo)).toBe('owner');
    },
  );

  it.each([
    ['not JSON', '{not json', 'not valid JSON'],
    ['an empty object', '{}', 'expected { tree, head, sealedAt }'],
    ['an array', '[]', 'expected { tree, head, sealedAt }'],
    [
      'an option in place of the tree id',
      JSON.stringify({
        tree: '--output=pwned',
        head: 'a'.repeat(40),
        sealedAt: '2026-10-28T00:00:00.000Z',
      }),
      'expected { tree, head, sealedAt }',
    ],
    [
      'a plan that is not { full, areas }',
      JSON.stringify({
        tree: 'a'.repeat(40),
        head: 'a'.repeat(40),
        sealedAt: '2026-12-04T00:00:00.000Z',
        plan: { full: 'yes' },
      }),
      'plan: { full: boolean, areas',
    ],
  ])(
    'blocks on a corrupt marker (%s): fails closed',
    (_label, body, detail) => {
      review(repo);
      writeFileSync(markerFile(repo), body);
      write(repo, 'a.txt', 'edited\n');
      git(repo, 'add', '--', 'a.txt');

      const result = claudeCommit(repo);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${CHECK_FAILED} corrupt review marker`);
      expect(result.stderr).toContain(detail);
      expect(headSubject(repo)).toBe('base');
      expect(existsSync(path.join(repo, 'pwned'))).toBe(false);
    },
  );
});

describe('.githooks/pre-commit in this repo', () => {
  it('is executable in the index, so git runs it on Linux and macOS', () => {
    // Windows ignores the mode (core.fileMode=false); CI's ubuntu checkout
    // skips a 100644 hook with only a hint.
    const entry = git(
      ROOT,
      'ls-files',
      '--stage',
      '--',
      '.githooks/pre-commit',
    );

    expect(entry).toMatch(/^100755 [0-9a-f]+ 0\t\.githooks\/pre-commit$/);
  });
});
