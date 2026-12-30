# Scripts Tests by Reach (Part 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A gate over a `scripts/` change runs the `scripts/` tests that change can reach, instead of all 173 test files.

**Architecture:** `gate-select` already picks tests by Vitest's import graph plus the plan's rule tests. Task 1 adds the missing link: which spawn tests run a script that reaches a changed file. Task 2 adds a row for every test that reads `scripts/` files without importing them, and proves the links against one recorded run. Task 3 switches the `scripts` plans over to `gate-select`.

**Tech Stack:** Node 24 ESM (`.mjs`), Vitest 4.1, no new dependency.

**Spec:** `docs/superpowers/specs/2026-12-30-gate-reach-and-branch-gates-design.md`, Part 1 (sections 1.1 to 1.5, Phases 1 and 2). Part 2 gets its own plan.

## Before Task 1

- **Wait for app-lane's Task 2c to be on `main`.** It edits `gate-plan.mjs`. The app-lane session sends its commit id. Then rebase this branch (`docs/gate-scripts-reach`, worktree `.worktrees/gate-scripts-reach`) onto `origin/main`.
- **Give the worktree a `node_modules`.** It has none today. Link the main checkout's, as `.worktrees/app-lane` does. Never delete that link with a recursive remove: it would empty the main checkout's folder.
- Every line about current code below was read at `d3924391b` or later on 2026-12-30. Re-read a symbol before editing it.

## Global Constraints

- `scripts/_lib/gate-plan.mjs`, `import-closure.mjs` and the new `spawn-reach.mjs` import only Node builtins and each other. `gate-plan.mjs` runs in worktrees with no `node_modules`.
- `gate-select.mjs` must import nothing that reaches `node:child_process` (its header says why).
- Type-check, ESLint and Prettier stages stay as they are for every plan.
- A `guarded` or `tooling` plan without a `scripts` path keeps its direct test list.
- `gate-select`'s output keeps the form `gate-select: N of M test files selected (…); …`. `GATE_SELECT_FAILURE` in `review-summary.mjs` reads any other line that starts `gate-select:` as a failure.
- No RULES pattern may match a Python, shell or Markdown file under `scripts/`: those plans must run no Vitest stage.
- Every task changes gate files, so each commit needs a full gate. Run focused tests with `npm run test:scripts -- <file>` first, and the gate once per task.
- Test data is made up. No home path, session id or real log text in a fixture.

## Where this plan differs from the spec

| Spec                                                                                      | Plan                                                                                 | Why                                                                                                                                |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| 1.2: a test that runs a hook has a row for the hook and one for each script the hook runs | The test declares the hook. The scripts come from the hook's own text                | A row per script goes stale when a hook starts running another one, and a row doesn't follow the script's imports                  |
| 1.2: 15 spawn tests need a row or a reason                                                | 16. The extra one is `nightly-push-window`, which has a RULES row for its hook today | The exact rule was run over all 41                                                                                                 |
| 1.1: a `scripts` plan is exempt from `STAGE_MISMATCH`                                     | It keeps the check, with `scripts-vitest` counted as a stage it always needs         | A `scripts` plus `guarded` plan could otherwise drop an app test and still seal                                                    |
| 1.5: the proof run covers the spawn tests                                                 | It covers all the `scripts/` tests                                                   | The tests in 1.3 that read files are mostly not spawn tests, and nothing else checks that list                                     |
| 1.5: fix a gap in the `global` area with a row now                                        | Record it for Phase 4a                                                               | A `global` path still means a full plan until Phase 4b, and rows added now would clash with `READS_ONLY_COVERED`, which 4a empties |

## File Structure

| File                                                                                                                | Change                                                                                |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `scripts/_lib/spawn-reach.mjs` (new)                                                                                | Which scripts each spawn test runs, and which spawn tests a changed path reaches      |
| `scripts/_lib/spawn-reach.test.mjs` (new)                                                                           | Its tests, with the `spawnedScriptsOf` and `scriptFilesOf` tests moved from the guard |
| `scripts/_lib/spawn-closure-guard.test.mjs`                                                                         | Imports the two functions; gains the guard on spawn tests nobody can follow           |
| `scripts/_lib/tree-kill-name.test.mjs` (new)                                                                        | The tree-kill-name check, moved out of `gate-runner.test.mjs`                         |
| `scripts/_lib/gate-runner.test.mjs`                                                                                 | Loses its `the scripts folder` block, and nothing else                                |
| `scripts/_lib/gate-plan.mjs` and `gate-plan.test.mjs`                                                               | Prefixes, rows, `READS_ONLY_COVERED`; then the plan and the chains                    |
| `scripts/_lib/gate-select.mjs`, `gate-select.test.mjs`, `gate-select.cli.test.mjs`, `gate-select-fixtures/project/` | The spawned-script selection, the half rule, the run-all cases                        |
| `scripts/_lib/review-summary.test.mjs`                                                                              | A `scripts` plan's log with `gate-select` in it                                       |
| `scripts/README.md`, `.claude/agents/build-error-resolver.md`, the 2026-12-04 spec                                  | What a `scripts` plan runs                                                            |

## Review Focus

Inputs the spec implies that are most likely to bite, with the task that pins each:

1. A renamed script: git lists the old path, which is gone, and the new one. Every `scripts/` test runs (Task 3).
2. A change to only `.githooks/pre-push`: the tests that push through the real hook run (Task 1).
3. A change to a script that no test reaches: the gate runs the few tests that read every script, and passes (Task 3).
4. `vitest.scripts.config.ts` changed beside `api/` files: the scripts stage runs everything, the app stage only its selection (Task 3).
5. A failing selected test in a `scripts` plan: the review summary shows `scripts tests` as failed, not skipped (Task 3).

---

### Task 1: The scripts a spawn test runs

**Files:**

- Create: `scripts/_lib/spawn-reach.mjs`, `scripts/_lib/spawn-reach.test.mjs`
- Modify: `scripts/_lib/spawn-closure-guard.test.mjs`, `scripts/_lib/gate-plan.mjs` (`GATE_LIB_PREFIXES`, `READS_ONLY_TEMP`), `scripts/_lib/gate-plan.test.mjs` (`classifyPath` table)

**Interfaces:**

- Consumes: `walkImports(root, entries)` and `withoutCommentLines(source)` from `import-closure.mjs`; `rulesFor(paths)` from `gate-plan.mjs` (guard test only).
- Produces, from `spawn-reach.mjs`:
  - `scriptFilesOf(root: string): string[]` and `spawnedScriptsOf(source: string, scriptFiles: string[]): string[]`, moved from the guard test with their comments, bodies unchanged.
  - `fixtureModulesOf(root: string, test: string): string[]`: the files named `*.fixtures.<ext>` that the test's own imports reach.
  - `hookScriptsOf(text: string): string[]`: the scripts a hook runs from the folder beside its own.
  - `DECLARED_SPAWNS: Readonly<Record<string, readonly string[]>>`: test file to the hooks and scripts it runs that no quoted name shows.
  - `spawnTestsReaching(root: string, spawnTests: string[], changed: string[]): string[]`: sorted, unique.

- [ ] **Step 1: Write the failing tests** in `spawn-reach.test.mjs`. Move the `describe('spawnedScriptsOf')` and `describe('scriptFilesOf')` blocks there as they are, with a copy of the `treeOf` helper. Add:

```js
describe('hookScriptsOf', () => {
  it('finds a script run from beside the hook, and skips comments and paths relative to the repo it runs in', () => {
    const hook = [
      '# node "$(dirname "$0")/../scripts/commented.mjs"',
      'if [ -f scripts/in-cwd.mjs ]; then node scripts/in-cwd.mjs; fi',
      'node "$(dirname "$0")/../scripts/first.mjs" $ADDED || exit 1',
      'exec node "$(dirname "$0")/../scripts/_lib/second.mjs"',
    ].join('\n');
    expect(hookScriptsOf(hook)).toEqual([
      'scripts/_lib/second.mjs',
      'scripts/first.mjs',
    ]);
  });
});

describe('spawnTestsReaching', () => {
  const TEST = 'scripts/_lib/demo.cli.test.mjs';
  const tree = () =>
    treeOf({
      [TEST]:
        "import { go } from './demo.fixtures.mjs';\nconst RUN = 'run-demo.mjs';\n",
      'scripts/_lib/demo.fixtures.mjs':
        "export const CHILD = 'child-demo.mjs';\n",
      'scripts/run-demo.mjs': "import './_lib/deep-demo.mjs';\n",
      'scripts/_lib/deep-demo.mjs': '',
      'scripts/child-demo.mjs': '',
      'scripts/other-demo.mjs': '',
    });

  it.each([
    ['a script it names', 'scripts/run-demo.mjs', [TEST]],
    ["that script's import", 'scripts/_lib/deep-demo.mjs', [TEST]],
    ['a script its fixture module names', 'scripts/child-demo.mjs', [TEST]],
    ['a script nothing names', 'scripts/other-demo.mjs', []],
    ['a file that is gone', 'scripts/gone-demo.mjs', []],
  ])('for %s', (_what, changed, expected) => {
    expect(spawnTestsReaching(tree(), [TEST], [changed])).toEqual(expected);
  });

  it('selects nothing for no changed paths, and each test once for several', () => {
    const root = tree();
    expect(spawnTestsReaching(root, [TEST], [])).toEqual([]);
    expect(
      spawnTestsReaching(
        root,
        [TEST],
        ['scripts/run-demo.mjs', 'scripts/child-demo.mjs'],
      ),
    ).toEqual([TEST]);
  });
});
```

This file uses made-up trees only. The one case over the real repo goes in the guard (Step 5), which already reads every spawn test and gets the rows for it in Task 2.

- [ ] **Step 2: Run it and see it fail.** `npm run test:scripts -- scripts/_lib/spawn-reach.test.mjs`. Expected: FAIL, `spawn-reach.mjs` can't be found.

- [ ] **Step 3: Write `spawn-reach.mjs`.**
  - `hookScriptsOf` drops lines that start with `#`, then takes every `scripts/….mjs` that follows `$(dirname "$0")/../`. Sorted, unique.
  - What a test runs is the union of: `spawnedScriptsOf` over its own source and over each of `fixtureModulesOf`; its `DECLARED_SPAWNS` entries; and, for each entry under `.githooks/`, the hook file itself plus `hookScriptsOf` of its text.
  - `spawnTestsReaching` walks each of those with `walkImports` and selects the test when the reached set holds a changed path. Keep one walk per script within a call: the 41 tests share many scripts, and the whole scan takes under half a second that way.
  - `DECLARED_SPAWNS`, frozen, with a comment on each entry:

| Test (in `scripts/_lib/`)                                                                                                                       | Runs                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `format-staged.test.mjs`, `review-gate.test.mjs`, `review-gate.cli.test.mjs`, `review-gate.plan.cli.test.mjs`, `spec-review-check.cli.test.mjs` | `.githooks/pre-commit`, through `initRepo` in `review-gate.fixtures.mjs`          |
| `nightly-push-window.test.mjs`, `pre-push.test.mjs`                                                                                             | `.githooks/pre-push`, through `push-repo.fixtures.mjs`                            |
| `private-content.hook.test.mjs`                                                                                                                 | `.githooks/pre-commit`, `.githooks/pre-push`, `.githooks/private-content-push.sh` |
| `gate-time-limits-reporter.spawn.test.mjs`                                                                                                      | `scripts/_lib/gate-time-limits-reporter.mjs`, loaded by URL                       |

- [ ] **Step 4: Run it and see it pass.** Same command. Expected: PASS.

- [ ] **Step 5: Write the failing guard** in `spawn-closure-guard.test.mjs`. Import `scriptFilesOf` and `spawnedScriptsOf` from `spawn-reach.mjs` and delete the local copies. Add a local `scriptsNamedOutright(source, scriptFiles)`, which is stricter than `spawnedScriptsOf`:
  - remove import specifiers (`from`, `import`, `import(`, `require(`) and the first argument of `vi.mock`, `vi.doMock`, `vi.unmock`, `vi.doUnmock`, `vi.importActual` and `vi.importMock`;
  - then a quoted string counts only when all of it, less a leading `${…}/`, `./` or `../`, is a script's path or the end of one;
  - a script whose path matches `/fixtures[./]/` never counts.

```js
it.each([
  ['a file name', "const RUN = 'run-demo.mjs';", ['scripts/run-demo.mjs']],
  [
    'a path from a variable',
    '`${ROOT}/scripts/run-demo.mjs`',
    ['scripts/run-demo.mjs'],
  ],
  ['an import', "import { a } from './run-demo.mjs';", []],
  ['a mocked module', "vi.mock('./run-demo.mjs', () => ({}));", []],
  [
    'the real module behind a mock',
    "await vi.importActual('./run-demo.mjs');",
    [],
  ],
  ['a name inside a longer string', "'node.exe run-demo.mjs'", []],
  ['a fixture module', "'demo.fixtures.mjs'", []],
])('counts %s as the plan says', (_what, source, expected) => {
  expect(
    scriptsNamedOutright(source, [
      'scripts/_lib/demo.fixtures.mjs',
      'scripts/run-demo.mjs',
    ]),
  ).toEqual(expected);
});
```

Then two checks over `SCRIPTS_SPAWN_TEST_FILES`, each reading the test's source and its fixture modules, and each tested on a made-up tree as well (one test that only imports a helper must be reported, and one that reaches `.githooks` only through a fixture module):

- `every spawn test names a script, declares one, or says why not`: the failures must equal `[]`. A RULES row doesn't count: a row for one file a test reads says nothing about the script it runs.
- `every spawn test that mentions .githooks declares a hook or says why not`: the same, for a source whose non-comment lines hold `.githooks`.
- The failure message names the test and says to add it to `DECLARED_SPAWNS`, or to the reasons list with why.

And one case over the real repo, which passes as soon as it is written, since Step 3 declared the hooks:

```js
it("follows a declared hook: the hook file, the script it runs and that script's imports", () => {
  const pushTests = [
    'scripts/_lib/nightly-push-window.test.mjs',
    'scripts/_lib/pre-push.test.mjs',
  ];
  for (const changed of [
    '.githooks/pre-push',
    'scripts/pre-push.mjs',
    'scripts/_lib/pre-push.mjs',
  ]) {
    expect(
      spawnTestsReaching(REPO_ROOT, SCRIPTS_SPAWN_TEST_FILES, [changed]),
      changed,
    ).toEqual(expect.arrayContaining(pushTests));
  }
});
```

- [ ] **Step 6: Run it and see it fail.** `npm run test:scripts -- scripts/_lib/spawn-closure-guard.test.mjs`. Expected: FAIL, listing exactly the 13 tests in the first row of Step 7's table for the first check, and the 2 in its second row for the second.

- [ ] **Step 7: Add the reasons** as two frozen maps in the guard test, test file to reason. Open each test before writing its reason. If one does run a repo script, declare it instead.

| Map                | Entries (in `scripts/_lib/`)                                                                                                                                                                                                                                                                                                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STARTS_NO_SCRIPT` | `backup-dir-from-git`, `deps-sync`, `gate-changes.git`, `git-run`, `ignored-adds`, `ignored-adds.cleanup`, `prune-worktrees.ledger`, `prune-worktrees.races`, `scratch-git`, `uw-stream-push-window` (only git, or git and `node -e`); `deps-sync-global-setup` (starts nothing: it mocks the module that would); `gate-runner`, `spawn-timeout` (inline `node -e` children) |
| `MENTIONS_NO_HOOK` | `sync-deps` (imports only the two preload helpers from the fixture module that holds the hooks path); `uw-stream-push-window` (calls the guard's `main` itself and imports only the commit helpers from `push-repo.fixtures.mjs`, not `hookedPush`)                                                                                                                          |

Add a check that every entry of both maps, and every `DECLARED_SPAWNS` key, is in `SCRIPTS_SPAWN_TEST_FILES`, and that every declared file exists.

- [ ] **Step 8: Make both walk modules gate files.** Add `'spawn-reach'` and `'import-closure'` to `GATE_LIB_PREFIXES`, and add `scripts/_lib/spawn-reach.mjs` and `scripts/_lib/import-closure.mjs`, both `global`, to the `classifyPath` table in `gate-plan.test.mjs`. Update the list in the constant's comment. Add `scripts/_lib/spawn-reach.test.mjs` to `READS_ONLY_TEMP`: the reader check flags it, because a moved case holds the text `import.meta.url` and `treeOf` imports `node:fs`, but it reads only its made-up trees.

- [ ] **Step 9: Run** `npm run test:scripts -- scripts/_lib/spawn-reach.test.mjs scripts/_lib/spawn-closure-guard.test.mjs scripts/_lib/gate-plan.test.mjs scripts/_lib/spawn-test-group.test.mjs`. Expected: PASS. Then `npm run review`. Expected: a full plan that passes.

- [ ] **Step 10: Commit** the five files: `feat(gate): Find the spawn tests a changed script reaches`.

---

### Task 2: Rows for the tests that read scripts files, and the proof run

**Files:**

- Create: `scripts/_lib/tree-kill-name.test.mjs`
- Modify: `scripts/_lib/gate-runner.test.mjs`, `scripts/_lib/gate-plan.mjs` (`RULES`, `READS_ONLY_COVERED`), `scripts/_lib/gate-plan.test.mjs`
- One-off, not committed: `docs/tmp/gate-scripts-reach-2026-12-30/proof/` in the main checkout

**Interfaces:**

- Consumes: `spawnTestsReaching` (Task 1), `rulesFor`, `classifyPath`, `acquireGateLock` and `gatePipeName` (`gate-lock.mjs`).
- Produces: `rulesFor([path])` names every `scripts/` test that reads that `scripts`-area path and is not a spawn test Task 1 finds.

- [ ] **Step 1: Write the failing rows test** in `gate-plan.test.mjs`. Replace the test `adds no spawn-test-group row for a scripts/_lib/ change, whose area runs every scripts test` with a table over `rulesFor([path])`. `EVERY_SCRIPT` is the sorted list `spawn-closure-guard`, `spawn-test-group`, `tree-kill-name`, `unchecked-writers`:

```js
it.each([
  ['a module', 'scripts/_lib/x.mjs', EVERY_SCRIPT],
  ['a TypeScript script', 'scripts/_lib/x.ts', EVERY_SCRIPT],
  [
    'a top-level script',
    'scripts/x.mjs',
    sorted([...EVERY_SCRIPT, SIDECAR_HEADERS_TEST]),
  ],
  [
    'a test file',
    'scripts/_lib/x.test.mjs',
    sorted([...EVERY_SCRIPT, GUARD_TEST]),
  ],
  [
    'the waivers file',
    'scripts/_lib/unchecked-writers-waivers.json',
    sorted([TREE_KILL_TEST, UNCHECKED_WRITERS_TEST]),
  ],
  [
    'a watch-deploy fixture',
    'scripts/_lib/watch-deploy-fixtures/a.json',
    sorted([SESSION_STATUS_TEST, TREE_KILL_TEST, WATCH_DEPLOY_TEST]),
  ],
  [
    'the private-content hook',
    '.githooks/private-content-push.sh',
    [SPAWN_CLOSURE_TEST],
  ],
  ['a Python script', 'scripts/x.py', []],
  ['a shell script', 'scripts/x.sh', []],
  ['a Markdown file', 'scripts/x.md', []],
])('names the scripts tests that read %s', (_what, file, expected) => {
  expect(rulesFor([file])).toEqual(expected);
});
```

- [ ] **Step 2: Run it and see it fail.** `npm run test:scripts -- scripts/_lib/gate-plan.test.mjs`. Expected: FAIL, the rows are missing.

- [ ] **Step 3: Move the tree-kill check.** `tree-kill-name.test.mjs` takes the whole `describe('the scripts folder')` block from `gate-runner.test.mjs`, starts with `// @vitest-environment node`, and never writes the tool's name in one piece. In `gate-runner.test.mjs` remove only that block and the imports it leaves unused. App-lane's Task 2c reads this file's `soon` copy and `waitFor` messages, so leave their wording alone.

- [ ] **Step 4: Add the rows** to `RULES`, each with a `why`:

| Pattern                                                                            | Tests (in `scripts/_lib/`)                                                                                        |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `scripts/**/*.{ts,tsx,mts,mjs,js,jsx,cjs}`                                         | `spawn-closure-guard`, `spawn-test-group`, `tree-kill-name`, `unchecked-writers`                                  |
| `scripts/*.{ts,mts,mjs,js}`                                                        | `sidecar-headers-wiring`                                                                                          |
| `scripts/_lib/**/*.{test,spec}.{ts,mjs}`                                           | `gate-plan`                                                                                                       |
| `scripts/_lib/unchecked-writers-waivers.json`                                      | `tree-kill-name`, `unchecked-writers`                                                                             |
| `scripts/_lib/watch-deploy-fixtures/**`                                            | `session-status`, `tree-kill-name`, `watch-deploy`                                                                |
| `.githooks/**`                                                                     | `spawn-closure-guard`                                                                                             |
| `scripts/_lib/spawn-timeout.fixtures.mjs`, `scripts/_lib/scratch-git.fixtures.mjs` | `gate-time-limits-reporter` (its thrower contract, from app-lane's Task 2c; confirm the list against that commit) |

`tree-kill-name` reads every file under `scripts/`, so it is on each row above that matches a non-script file too. Its first row's `why` carries the owner decision now recorded at `READS_ONLY_COVERED`: the Python, shell and Markdown files it also reads are checked only by CI's full run.

- [ ] **Step 5: Narrow `READS_ONLY_COVERED`.** Remove `gate-runner`, `session-status`, `sidecar-headers-wiring`, `unchecked-writers` and `watch-deploy`, and the "One entry is an exception" paragraph. If the guard still finds `gate-runner.test.mjs` a reader once the block is gone, open what it reads and list it with that reason. The list's comment now says: an entry reads only `global` paths (a full plan), or runs a script that `spawn-reach.mjs` follows. Say which for each entry. Fix the guard's failure message in `gate-plan.test.mjs`, and the comment on the `TEST_INCLUDE` rows that says a scripts test needs no row.

- [ ] **Step 6: Run** `npm run test:scripts -- scripts/_lib/gate-plan.test.mjs scripts/_lib/tree-kill-name.test.mjs scripts/_lib/gate-runner.test.mjs`. Expected: PASS, once these existing expectations are updated. If another one fails, find out why before changing it:
  - `buildPlan` and chain expectations that list a `scripts` plan's tests now also hold the row tests, ahead of `scripts/_lib/`;
  - the `rulesFor` table's `['.githooks/pre-push']` case now also names `spawn-closure-guard`;
  - `copies TEST_INCLUDE into the guard rows, so a new test glob fails here` now expects `[...TEST_INCLUDE, ...SCRIPTS_TEST_INCLUDE]`, which pins the new row's glob to the config's;
  - the `isSmallPlan` row for `['scripts/foo.mjs']` goes from 1 extra test to 6: the five row tests and the folder.

- [ ] **Step 7: Build the proof run** in the one-off folder. Three files:
  - `preload.mjs`, loaded with `NODE_OPTIONS=--import <file URL>` on the Vitest command. It logs one JSON line per repo file, to a file per process: the path, `module` or `read`, the pid, and `REACH_PROOF_TEST` from the environment. Modules come from `module.registerHooks`' `load`. Reads come from wrapping `readFileSync`, `readFile`, `openSync`, `open`, `createReadStream`, `copyFileSync`, `cpSync` (a folder copy logs each file under it) and `fs.promises.readFile` and `open`, followed by `module.syncBuiltinESMExports()`. `readdirSync` logs the folder as `list`.
  - `vitest.proof.config.ts`, which takes the default export of `vitest.scripts.config.ts` and appends a setup file that sets `process.env.REACH_PROOF_TEST` to the test file's repo path. Both paths in it are absolute, with `root` set to the worktree.
  - `run.mjs`, which takes the gate's main lock (`acquireGateLock` with `gatePipeName`), runs all the scripts tests under that config once, and releases the lock in a `finally`.
  - Check the preload first on two fast tests, one of them a spawn test, before the full run.

- [ ] **Step 8: Run it once, outside 08:30 to 15:00 CT.** It takes about as long as the scripts stage of a full gate (8 to 32 min in the logs). A test that fails only because of the preload is noted and read by hand.

- [ ] **Step 9: Compare.** `compare.mjs` in the same folder. For every line whose path is in the `scripts` or `global` area (`classifyPath`), the test must be selected for that path by one of: being the file, `walkImports` from the test, `spawnTestsReaching`, or `rulesFor`. `vitest.scripts.config.ts` is exempt, because a change to it runs everything. A `list` line has no file to look up, so check it with two made-up names in that folder, `zz-new.mjs` and `zz-new.test.mjs`: a test that lists a folder must be selected when a file is added to it. Where the test filters the listing to other names, say so in the report instead of adding a row. Print five lists:
  1. gaps in the `scripts` area: fix each now with a row or a `DECLARED_SPAWNS` entry, with a case in the matching table test, and run the comparison again until this list is empty;
  2. gaps in the `global` area: leave them, for Phase 4a;
  3. lines with no test on them, except from Vitest's main process: give each a reason, such as a read before the setup file set the variable;
  4. tests whose children lose the preload, found by searching for `NODE_OPTIONS` and `env:` in the spawn tests and their fixture modules. `gate-select.cli.test.mjs` (`nestedEnv`) and the tests that push through `clock-preload.fixtures.mjs` are two. Read each one's child for what it loads;
  5. `read` lines that only `walkImports` links to the test. It counts an import inside a fixture string, which Vitest's graph doesn't, so open each test and check that the import is real. One that isn't is a gap for list 1 or 2.

- [ ] **Step 10: Write `proof/report.md`** with the five lists, the command and the commit it ran on. It also states what the run can't see: the modules a test loads inside its own worker, which Vitest hands over itself, past both the hooks and `fs`. Vitest's own graph picks tests by those, so the run proves the child processes and the file reads, not the imports. The task report quotes the counts.

- [ ] **Step 11: Gate and commit.** `npm run review`, then commit the four repo files (plus `spawn-reach.mjs` and its test if Step 9 changed them): `feat(gate): Name every test that reads scripts files`.

---

### Task 3: Run only the scripts tests a change reaches

**Files:**

- Modify: `scripts/_lib/gate-plan.mjs` (`buildPlan`, `chainFor`, `appChainFor`, `isSmallPlan`, `TESTED_AREAS` comment), `scripts/_lib/gate-select.mjs`, `scripts/gate-select.mjs` (header comment), `scripts/_lib/gate-select-fixtures/project/`
- Test: `scripts/_lib/gate-plan.test.mjs`, `gate-select.test.mjs`, `gate-select.cli.test.mjs`, `review-summary.test.mjs`
- Docs: `scripts/README.md`, `.claude/agents/build-error-resolver.md`, `docs/superpowers/specs/2026-12-04-gate-tiers-design.md`, comments in `review-summary.mjs` and `spawn-closure-guard.test.mjs`

**Interfaces:**

- Consumes: `spawnTestsReaching` (Task 1), `classifyPath`.
- Produces:
  - `decideSelection({ selected, total, coverage, coverageSet })`: `run-all` only when `coverage` is true and more than half are selected.
  - `scriptsRunAllReason(changed: string[], root: string): string | null` in `gate-select.mjs`.
  - A `scripts` plan whose `vitest` field always holds `scripts-vitest` and whose `extraTests` holds no folder.

- [ ] **Step 1: Write the failing plan and chain tests** in `gate-plan.test.mjs`:
  - `buildPlan` for `['scripts/a.mjs']`: `extraTests` equals `rulesFor(['scripts/a.mjs'])`, `vitest` equals `['scripts-vitest']`, `full` is false.
  - `buildPlan` for `['scripts/_lib/data.json']`, a path no row names: `extraTests` is `[]` and `vitest` is still `['scripts-vitest']`.
  - `chainFor` for that second plan ends `MARKER_STEP && node scripts/gate-select.mjs scripts-vitest && SEAL` and does not throw.
  - `chainFor` for a `scripts` plan contains no `scripts/_lib/` filter and no `vitest run`.
  - `chainFor` for `['scripts/a.mjs', 'ml/src/options_features/calendar.py']` runs `vitest run api/__tests__/fomc-schedule.test.ts`, then the marker, then `gate-select scripts-vitest`.
  - The same paths with a `vitest` field of only `['scripts-vitest']`, or only `['vitest']`, still throw `STAGE_MISMATCH`.
  - `chainFor` for an `app` plus `scripts` plan equals the `app` chain, with both `gate-select` steps.
  - A `guarded` plan keeps `${SCRIPTS_RUN} <tests>`, and still throws `EMPTY_VITEST` with no tests.

  Delete the tests that describe the folder filter: `is not small with a folder filter…`, `gives an app+scripts plan the scripts segment as review:steps has it…` and `still refuses an app+scripts plan with no scripts tests…`.

- [ ] **Step 2: Run and see them fail.** `npm run test:scripts -- scripts/_lib/gate-plan.test.mjs`.

- [ ] **Step 3: Change `gate-plan.mjs`.**
  - Delete `SCRIPTS_TESTS` and its use in `buildPlan`.
  - Add `vitestStagesFor(areas: string[], extraTests: string[]): string[]`, not exported: every stage for `app`; otherwise the stages of `extraTests`, plus `scripts-vitest` when the areas include `scripts`; in stage order. `buildPlan` sets `vitest` from it, and `chainFor` compares `plan.vitest` with it for `STAGE_MISMATCH`.
  - In `chainFor`, the `scripts-vitest` stage of a plan with a `scripts` path is the marker and `node scripts/gate-select.mjs scripts-vitest`, with no `EMPTY_VITEST` check on that stage. Any other plan keeps its direct run.
  - `appChainFor` always uses `gate-select scripts-vitest`.
  - `isSmallPlan` loses its folder-filter condition: no plan has one any more.
  - Correct the comments that say a `scripts` change runs every scripts test (`TESTED_AREAS`, `RULES`, `appChainFor`, `chainFor`, `isSmallPlan`). Search the file for `every scripts test` and `scripts/_lib/`. The same claim is in the `readsRepoFiles` comment in `gate-plan.test.mjs`, the comment "The guard: the scripts a spawn test runs" in `spawn-closure-guard.test.mjs` and the `isSmallPlan` part of `scripts/README.md` ("no folder filter").
  - The `isSmallPlan` row for `['scripts/foo.mjs']` goes from 6 extra tests to 5, and its name loses the folder filter.

- [ ] **Step 4: Run and see them pass.** Same command.

- [ ] **Step 5: Write the failing selection tests.** In `gate-select.test.mjs`:

```js
// decideSelection, new rows: the app stage keeps the half rule, the scripts stage has none
['app: more than half selected', { selected: 3, total: 4, coverage: true, coverageSet: ['a.ts'] }, 'run-all'],
['scripts: more than half selected', { selected: 3, total: 4, coverage: false, coverageSet: [] }, 'run'],
['scripts: everything selected', { selected: 4, total: 4, coverage: false, coverageSet: [] }, 'run'],
['scripts: none selected', { selected: 0, total: 4, coverage: false, coverageSet: [] }, 'none'],
```

```js
// scriptsRunAllReason, over a scratch tree that holds scripts/here.mjs
[['scripts/here.mjs'], null],
[['vitest.scripts.config.ts', 'api/x.ts'], 'vitest.scripts.config.ts changed'],
[['scripts/here.mjs', 'scripts/gone.mjs'], 'scripts/gone.mjs is gone'],
[['scripts/_lib/gone.test.mjs'], 'scripts/_lib/gone.test.mjs is gone'],
[['.githooks/gone'], '.githooks/gone is gone'],
[['api/gone.ts', 'docs/gone.md', 'scripts/gone.py'], null],
```

In `gate-select.cli.test.mjs`, after giving the fixture project a second Vitest project named `scripts-spawn` with one test, `scripts/s.fixture-test.mjs`, which names `run-s.mjs` in a string, and a `scripts/run-s.mjs` that imports `scripts/deep-s.mjs`:

- a change to `scripts/deep-s.mjs` prints `1 of 3 test files selected (0 by import graph, 1 by spawned script, 0 by rule); no coverage` and runs only that test;
- a changed path that is gone, `scripts/gone.mjs`, prints `3 of 3 test files selected (scripts/gone.mjs is gone, so all of them); no coverage` and runs all three;
- a change to `src/a.mjs` and `scripts/deep-s.mjs` prints `2 of 3 test files selected (1 by import graph, 1 by spawned script, 0 by rule); no coverage` and runs those two, though they are more than half;
- the app stage's line still reads `(N by import graph, N by rule)`, with no spawned-script count.

Cases `(o)`, `(p)` and `(q)` change only in their totals and their count text.

- [ ] **Step 6: Run and see them fail.** `npm run test:scripts -- scripts/_lib/gate-select.test.mjs scripts/_lib/gate-select.cli.test.mjs`.

- [ ] **Step 7: Change `gate-select.mjs`.**
  - `scriptsRunAllReason` returns the first match, config first, then the first `scripts`-area path (by `classifyPath`) that is not on disk.
  - In `selectAndRun`, when `coverage` is false: with a reason, select every spec and put the reason in the count line. Otherwise add `spawnTestsReaching(root, <repo paths of the specs whose project.name is 'scripts-spawn'>, repoChanged)`. Count a test once, in the order graph, spawned script, rule.
  - Pass `coverage` to `decideSelection`, and delete the `if (!coverage)` branch under run-all, which nothing reaches now.
  - A rule test that matches no file still fails first, before any reason is looked at.
  - Update the header: the third part of the union, the half rule being the app stage's, and the new imports.

- [ ] **Step 8: Run and see them pass.** Same command.

- [ ] **Step 9: Pin the summary.** In `review-summary.test.mjs`, build three logs from the `scripts [scripts-vitest]` fixture the file already uses, with a `gate-select` count line after the marker. A passing run gives `scripts tests` `pass` with the count line as its note. A failing selected test gives `fail`. A count of `0 of 173` with no Vitest banner, followed by the seal, gives `pass`. Expected: PASS with no change to `review-summary.mjs` but its comments, which say an `app` plan is the only one that runs `gate-select`. If one fails, fix `review-summary.mjs` in this task.

- [ ] **Step 10: Update the docs.** `scripts/README.md` (the `review-gate.mjs` entry) and `build-error-resolver.md`: a `scripts` plan runs its type-check, ESLint, Prettier and the scripts tests the change reaches; all of them when `vitest.scripts.config.ts` changed or a `scripts` path is gone. In the 2026-12-04 spec, add a dated note at the `scripts/` row of "Owner decisions" and at the bullet "`scripts` runs every `scripts/_lib` test", pointing to the new spec.

- [ ] **Step 11: Time a real one.** Commit nothing yet. With only this task's files changed the plan is full, so check the selection directly: for `scripts/_lib/trading-days.mjs`, `scripts/_lib/repair-files.ts` and `.githooks/pre-push`, print what `rulesFor` and `spawnTestsReaching` select, and put the lists in the report. The first `scripts`-only gate after the push gives the real time.

- [ ] **Step 12: Gate and commit.** `npm run review`, then commit: `feat(gate): Run only the scripts tests a change reaches`.

---

## After the last task

1. A final whole-branch review, then push to `main` in one push. Tasks 1 and 2 change nothing a gate selects until Task 3, so they may also go out earlier.
2. Tell the app-lane session that Part 1 is on `main`, with the commit id. Its `laneKind` must check for the `scripts` area by name.
3. Record in the project memory: the date Part 1 went live, and the rule for undoing it. Two misses in 14 days bring the folder run back. A miss is a `scripts/` test that fails in CI on `main`, that the local gate didn't select, and whose failure the pushed change caused.
4. Phase 4a's plan starts from list 2 of the proof report.
