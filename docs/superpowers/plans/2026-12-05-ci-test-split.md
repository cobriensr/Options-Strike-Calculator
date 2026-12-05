# CI Test Split Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cut push-to-Deploy-Gate time on main from ~28 min to ~10 min. CI's serial App job becomes a static-checks job, four Vitest shards and a merge job, and E2E splits into two shards that no longer wait on the app job.

**Architecture:**

- **Vitest.** Shards run `vitest.shard.config.ts`: the base config minus coverage thresholds and coverage reporters. Each shard writes a blob, and the `app` job merges the blobs under the base `vite.config.ts`, which checks thresholds and writes `lcov.info` for the per-file floor.
- **Shard coverage provider.** The shard config loads `scripts/_lib/vitest-shard-coverage.mjs`, the v8 provider with its untested-file pass marking each entry `all: true`. Without it, a file one shard ran under node and another added as untested (jsdom transform) gains a missed line per runtime import in the merge (spec, "A stock shard's untested entry pads a covered one").
- **Drift test.** `scripts/_lib/ci-split.test.mjs` keeps `ci.yml` in step with `review:steps`. It also checks that ESLint and Prettier skip JS in the folders whose local gate-tiers plan runs no JS checks.
- **No YAML dependency.** The test reads `ci.yml` with its own line reader.
- **Format on commit.** Before CI's Prettier step turns strict, `.githooks/pre-commit` gains a first step that every commit runs, the owner's included. `scripts/format-staged.mjs` formats the staged JS and TS in the index, and in the working copy when the whole file was staged. It never blocks a commit.

**Tech Stack:**

- Vitest 4.1.12: `--shard`, the blob reporter, `--merge-reports`, V8 coverage.
- GitHub Actions: matrix jobs, `actions/upload-artifact@v7`, `actions/download-artifact@v8`.
- ESLint's `ESLint` class and Prettier's `getFileInfo`, called from a test.

**Spec:** `docs/superpowers/specs/2026-12-05-ci-test-split-design.md`, approved by the owner 2026-12-05 00:16 CT.

## Global Constraints

- **Workspace.** Work in worktree `F:\dev\strike-calculator\.worktrees\gate-tiers`, branch `feat/gate-tiers`.
- **Commits and pushes.** One commit per task. Implementers never push. The controller pushes each task's commit with `git push origin HEAD:main` once its review passes.
- **The gate.** Run `npm run review` from PowerShell with the working directory `F:\dev\strike-calculator\.worktrees\gate-tiers`, uppercase drive. A gate started from a lowercase `f:` working directory reads 0% coverage.
- **Dependencies.** No new npm dependency, and no YAML parser.
- **Shard counts.** Vitest **4**, E2E **2**.
- **Timeouts (minutes).** `checks` 20, `vitest` 20, `app` 15, `e2e` 20 with its test step at 15.
- **Heap.** `NODE_OPTIONS: '--max-old-space-size=6144'` on `checks`, `vitest` and `app`.
- **Actions.** `actions/checkout@v6`, `actions/setup-node@v6` (node `'24'`, `cache: 'npm'`), `actions/upload-artifact@v7`, `actions/download-artifact@v8`.
- **Job ids and names.**
  - `checks`: `App Checks`
  - `vitest`: `App Tests (${{ matrix.shard }}/4)`
  - `app`: `App Quality Gate` (unchanged)
  - `e2e`: `E2E Tests (${{ matrix.shard }}/2)`
  - `deploy-gate`: `Deploy Gate` (unchanged)
- **The `if:` value** shared by `checks`, `vitest`, `app` and `audit`: `(github.event_name == 'push' && github.ref == 'refs/heads/main') || needs.changes.outputs.app == 'true'`.
- **The `ci.yml` forms** the test reader depends on, for the jobs it reads:
  - `needs:` is a one-line flow list, and the job-level `if:` is a one-line plain value.
  - The matrix is `shard: [..]` on one line.
  - Every step `run:` is one line (never `|`, `>` or `>-`).
  - Every `with:` value of an artifact step is one line.
- **Test files.** Every new `scripts/_lib/*.test.mjs` starts with `// @vitest-environment node`.
- **Push timing.** No file in this plan is a Railway watch path, so the market-hours push hold doesn't apply.

## Review Focus

1. **CRLF line endings** in `ci.yml` or `package.json`, as a Windows checkout can produce. The reader must return the same result as for LF (Task 4, `reads a CRLF file the same as LF`).
2. **Comment lines inside a job** that contain `run:`, `needs:` or `if:`, which `ci.yml` has many of. The reader must skip them (Task 4, `skips comment lines`).
3. **A step's own `if:`** (8 spaces, such as the E2E upload's `if: always()`). The reader must not read it as the job's `if:` (Task 4, `reads the job-level if:, not a step's`).
4. **A dropped artifact input.** Without `include-hidden-files`, every shard fails at upload. Without `pattern`, the merge throws on a Playwright report. Without `overwrite`, re-runs fail. The `with:` assertions pin each input (Task 4, `the artifact steps carry the spec's inputs`).
5. **A shard config that mutates the base config it imports**, for example with `delete base.test.coverage.thresholds`. The comparison would then pass against a corrupted base (Task 2, `leaves the imported base config intact`).
6. **A staged file whose name has a space or non-ASCII characters.** git quotes such names unless asked for `-z`. The step must still format it (Task 3, `formats a file whose name has a space`).
7. **An executable script** (mode `100755`). `update-index --cacheinfo` must keep its mode (Task 3, `keeps an executable file's mode`).
8. **A Vitest bump that renames the method the shard provider wraps.** The shards would then merge back to padded coverage. The provider must throw instead, and a test must notice the rename before CI does (Task 2, `the installed v8 provider still has the method`).
9. **A shard provider module that drops v8's worker hooks.** Workers call them through optional chaining, so every shard would record nothing and pass, and only the merge would fail, at about 0%. The module must keep v8's own three hooks (Task 2, `passes v8's worker hooks through`).

## Deviation from the spec

- The spec's reader contract covers `needs`, `if`, the matrix and `run:`. This plan also reads the artifact steps' one-line `with:` values, to pin Review Focus 4. The forms list in Global Constraints includes them.

---

### Task 1: Classification and ignore lists (spec Phase 1)

**Files:**
- Modify: `scripts/_lib/gate-plan.mjs:92-155` (`AREA_PATTERNS.none`, and its doc comment if that names `.github` only; the `scripts` area's `scripts/**/*.{ts,mts,mjs,js,cjs}` pattern)
- Modify: `scripts/_lib/gate-plan.test.mjs:134-247` (the `classifyPath` table)
- Modify: `.prettierignore`
- Modify: `eslint.config.ts:137-172` (the global `ignores` list)
- Create: `scripts/_lib/ci-split.test.mjs`

**Interfaces:**
- Consumes: `AREA_PATTERNS` and `classifyPath(filePath: string): string` from `scripts/_lib/gate-plan.mjs`.
- Produces: `scripts/_lib/ci-split.test.mjs`, with module-level `ROOT = process.cwd()` (as `eslint-api-guard.test.mjs:32` does), `SEGMENTS` and `EXTS`. Tasks 2 and 4 add `describe` blocks to this file, and Task 4 uses `SEGMENTS`.

- [ ] **Step 1: Write the failing tests**

In `scripts/_lib/gate-plan.test.mjs`, add `['audit-ci.jsonc', 'none']` to the `classifyPath` table under the `none` comment, and `['scripts/probe.tsx', 'scripts']` and `['scripts/probe.jsx', 'scripts']` beside the other `scripts` rows.

Create `scripts/_lib/ci-split.test.mjs` with a header comment naming the spec, and this block:

```js
const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
// review:steps between its `&&` separators; spec segment k is SEGMENTS[k - 1].
const SEGMENTS = pkg.scripts['review:steps'].split('&&').map((s) => s.trim());
// The extensions in the Prettier segment's glob, "**/*.{ts,tsx,js,jsx,mjs,cjs}".
const EXTS = /\{([^}]+)\}/
  .exec(SEGMENTS.find((s) => s.startsWith('prettier ')))[1]
  .split(',');
// One probe per Prettier extension under each folder the docs and python areas
// name as `<dir>/**`, kept when the probe classifies there. The none area is
// left out on purpose (spec, "Folders the local gate never formats").
const NON_JS_PROBES = [...AREA_PATTERNS.docs, ...AREA_PATTERNS.python]
  .map((p) => /^([^*/]+)\/\*\*$/.exec(p)?.[1])
  .filter(Boolean)
  .flatMap((dir) => EXTS.map((ext) => `${dir}/probe.${ext}`))
  .filter((rel) => ['docs', 'python'].includes(classifyPath(rel)));
const NON_JS_DIRS = ['docs', 'pine', 'ml', 'sidecar', 'uw-stream', 'nightly'];

describe('JS and TS in the folders whose local plan runs no JS checks', () => {
  let eslint;
  // The extensions ESLint lints under src/. isPathIgnored is also true for a
  // file no config block matches (eslint/lib/eslint/eslint.js:1376-1380).
  const linted = [];
  // ESLint loads eslint.config.ts on its first call, not in the constructor:
  // 2.8 s idle and up to 85 s on a loaded box (eslint-api-guard.test.mjs:141-148),
  // past the 15 s test timeout. So the first calls happen here.
  beforeAll(async () => {
    eslint = new ESLint({ cwd: ROOT });
    for (const ext of EXTS) {
      if (!(await eslint.isPathIgnored(`src/probe.${ext}`))) linted.push(ext);
    }
  }, 300_000);
  it('reads the six extensions from the Prettier glob', () => {
    expect([...EXTS].sort()).toEqual(['cjs', 'js', 'jsx', 'mjs', 'ts', 'tsx']);
  });
  // No eslint.config.ts block matches .jsx, so ESLint reads every .jsx as
  // ignored and its half of the check can't fail there. A config that starts
  // linting .jsx fails this pin and brings .jsx into the check.
  it('ESLint lints every Prettier extension but jsx', () => {
    expect([...linted].sort()).toEqual(['cjs', 'js', 'mjs', 'ts', 'tsx']);
  });
  it('keeps all six probes under each non-JS folder and none under scripts/', () => {
    for (const dir of NON_JS_DIRS) {
      expect(NON_JS_PROBES.filter((rel) => rel.startsWith(`${dir}/`))).toHaveLength(EXTS.length);
    }
    expect(NON_JS_PROBES.filter((rel) => rel.startsWith('scripts/'))).toEqual([]);
  });
  it.each(NON_JS_PROBES)('%s is ignored by Prettier, and by ESLint where it lints', async (rel) => {
    expect((await prettier.getFileInfo(rel, { ignorePath: '.prettierignore' })).ignored).toBe(true);
    if (linted.includes(path.extname(rel).slice(1))) {
      expect(await eslint.isPathIgnored(rel)).toBe(true);
    }
  });
  // api/ml/ checks that the `ml` ignores match the top-level folder only.
  it.each(['src/probe.ts', 'scripts/probe.mjs', 'api/ml/probe.ts'])('%s is still linted and formatted', async (rel) => {
    expect(await eslint.isPathIgnored(rel)).toBe(false);
    expect((await prettier.getFileInfo(rel, { ignorePath: '.prettierignore' })).ignored).toBe(false);
  });
  it('leaves Markdown under docs/ to Prettier', async () => {
    expect((await prettier.getFileInfo('docs/README.md', { ignorePath: '.prettierignore' })).ignored).toBe(false);
  });
});
```

- [ ] **Step 2: Run them and watch them fail**

Run: `npx vitest run scripts/_lib/gate-plan.test.mjs scripts/_lib/ci-split.test.mjs`
Expected: these fail:
- `audit-ci.jsonc is none` (it is `unknown`), and the `scripts/probe.tsx` and `scripts/probe.jsx` rows (they classify as `python` through `scripts/**`).
- `keeps all six probes … none under scripts/`, since those two scripts probes are kept today, and their own rows fail on Prettier.
- `docs/probe.*`, `pine/probe.*`, `ml/probe.*` and `nightly/probe.*` on Prettier.
- `ml/probe.*` and `pine/probe.*` on ESLint, for the five extensions it lints.

The `sidecar` and `uw-stream` rows, the extension and `ESLint lints every Prettier extension but jsx` tests and the controls pass. If the lint pin fails, report the set ESLint gave: the spec's reading of `eslint.config.ts` is then wrong.

- [ ] **Step 3: Change the lists**

- `AREA_PATTERNS.none` becomes `['.github/**', 'audit-ci.jsonc']`. If the comment above `AREA_PATTERNS` describes `none`, say why: only the CI Security Audit reads `audit-ci.jsonc`.
- In `AREA_PATTERNS.scripts`, `'scripts/**/*.{ts,mts,mjs,js,cjs}'` becomes `'scripts/**/*.{ts,tsx,mts,mjs,js,jsx,cjs}'`, so every extension CI's Prettier and ESLint check gets the scripts plan rather than the seal-only `python` one.
- `.prettierignore`: append these 12 lines, under a comment that says why. Gate-tiers' docs and python plans never format these folders, so CI's `--check` must skip them too, and the patterns match extensions so editors still format Markdown and JSON there.
  - `docs/**/*.[jt]s`, `docs/**/*.[jt]sx`, `docs/**/*.[cm]js`
  - `pine/**/*.[jt]s`, `pine/**/*.[jt]sx`, `pine/**/*.[cm]js`
  - `ml/**/*.[jt]s`, `ml/**/*.[jt]sx`, `ml/**/*.[cm]js`
  - `nightly/**/*.[jt]s`, `nightly/**/*.[jt]sx`, `nightly/**/*.[cm]js`
- `eslint.config.ts`: replace `'ml/.venv'` with `'ml'`, and add `'pine'`, with a one-line comment that their gate-tiers plans run no JS checks.

- [ ] **Step 4: Run them and watch them pass**

Run: `npx vitest run scripts/_lib/gate-plan.test.mjs scripts/_lib/ci-split.test.mjs`
Expected: PASS.

- [ ] **Step 5: Full gate, then commit**

Run: `npm run review` (full plan, since `eslint.config.ts` and `.prettierignore` are `global`).
Expected: the chain ends with `coverage floor: OK` and the seal line.

Commit `build(gate): Class audit-ci.jsonc as none and keep JS checks out of non-JS folders`, staging the five files by path.

---

### Task 2: The shard config (spec Phase 2)

**Files:**
- Create: `vitest.shard.config.ts` (repo root; never name it `vitest.config.ts`, which Vitest would load by default)
- Create: `scripts/_lib/vitest-shard-coverage.mjs` (the shard coverage provider)
- Create: `scripts/_lib/vitest-shard-coverage.test.mjs`
- Modify: `scripts/_lib/ci-split.test.mjs` (new `describe`)
- Modify: `scripts/_lib/gate-plan.mjs` (`AREA_PATTERNS.global`, after `'vite.config.ts'`)
- Modify: `scripts/_lib/gate-plan.test.mjs` (`classifyPath` table, global block)
- Modify: `.gitignore`

Seven files, over the 5-file guide: the config loads the provider, and the Step 5 probe proves the two only together.

**Interfaces:**
- Consumes: `ci-split.test.mjs` from Task 1. Its default import of `../../vite.config.ts` follows `coverage-thresholds.test.mjs:5`.
- Produces:
  - `vitest.shard.config.ts`, whose default export Task 4's CI shard command loads through `--config vitest.shard.config.ts`.
  - `scripts/_lib/vitest-shard-coverage.mjs`:
    - default export `{ ...v8, getProvider(): Promise<provider> }`, a Vitest custom coverage provider module, with `v8` the default export of `@vitest/coverage-v8` (`dist/index.js`: `startCoverage`, `takeCoverage`, `stopCoverage`, `getProvider`). The spread keeps the first three: Vitest's workers load this same module and call them through optional chaining (`vitest/dist/chunks/setup-common.DYx3LtFI.js:6-19`), so a module without them records no coverage and fails no step;
    - named export `markUntested(map)`, which sets `data.all = true` on every entry of an istanbul `CoverageMap` and returns the map.

- [ ] **Step 1: Write the failing tests**

In `gate-plan.test.mjs`, add `['vitest.shard.config.ts', 'global']`, and `['scripts/_lib/vitest-shard-coverage.mjs', 'scripts']` beside the other `scripts` rows. In `ci-split.test.mjs`:

```js
import base from '../../vite.config.ts';
import shard from '../../vitest.shard.config.ts';

const PROVIDER = './scripts/_lib/vitest-shard-coverage.mjs';

describe('vitest.shard.config.ts', () => {
  it('is vite.config.ts with no thresholds, no reporters and the shard provider', () => {
    const { thresholds, ...coverage } = base.test.coverage;
    expect(thresholds).toBeDefined();
    expect(shard).toEqual({
      ...base,
      test: { ...base.test, coverage: { ...coverage, reporter: [], provider: 'custom', customProviderModule: PROVIDER } },
    });
    expect(shard.test.coverage.thresholds).toBeUndefined();
  });
  it('leaves the imported base config intact', () => {
    expect(base.test.coverage.thresholds).toMatchObject({ statements: expect.any(Number) });
    expect(base.test.coverage.reporter).toContain('lcovonly'); // check-coverage-floor reads lcov.info
    expect(base.test.coverage.provider).toBe('v8');
  });
  it('names a provider module that exists', () => {
    expect(existsSync(path.join(ROOT, PROVIDER))).toBe(true); // ROOT and path from Task 1
  });
});
```

`scripts/_lib/vitest-shard-coverage.test.mjs` starts with `// @vitest-environment node` and imports `v8` from `@vitest/coverage-v8` and `shardModule, { markUntested }` from `./vitest-shard-coverage.mjs`. Stand-ins replace `v8.getProvider` with `vi.spyOn(v8, 'getProvider').mockResolvedValue(fake)`, restored after each test.

- `marks every entry of the map it returns all: true`: `map` is a real map from `(await v8.getProvider()).createCoverageMap()`, made before the spy is set, holding two entries built with `fileCoverage(path, false)` (below). `inner = vi.fn(async () => map)` and `fake = { getCoverageMapForUncoveredFiles: inner }`. Then `provider = await shardModule.getProvider()` is `fake`, and `await provider.getCoverageMapForUncoveredFiles(['/t.ts'])` returns `map`. Both entries' `data.all` are `true`. `inner` was called once with `['/t.ts']`, with `fake` as its `this` (`inner.mock.contexts[0]`). Hold `inner` in its own constant: the wrapper replaces the method on `fake`.
- `rejects when the v8 provider lacks the method`: `fake = {}`, and `shardModule.getProvider()` rejects with `/getCoverageMapForUncoveredFiles/`.
- `the installed v8 provider still has the method` (Review Focus 8), with no stand-in: `typeof (await v8.getProvider()).getCoverageMapForUncoveredFiles` is `'function'`. On `wrapped = await shardModule.getProvider()`, `wrapped.getCoverageMapForUncoveredFiles` is a function and is not the one on `Object.getPrototypeOf(wrapped)`.
- `istanbul keeps a covered entry whole against an all: true one, in either order`, with no stand-in. `fileCoverage(path, all)` builds `{ path, statementMap, fnMap: {}, branchMap: {}, s, f: {}, b: {} }`:
  - covered (`all` false): one statement on line 3, hit once;
  - untested (`all` true): statements on lines 1 and 3, 0 hits each, and `all: true` on the object.
  
  Add covered then untested to one `createCoverageMap()`, and untested then covered to another. In both, `fileCoverageFor(path).s` equals `{ 0: 1 }` and `getLineCoverage()` equals `{ 3: 1 }`.
- `markUntested` on an empty map returns it and throws nothing.
- `passes v8's worker hooks through` (Review Focus 9), with no stand-in: for each of `startCoverage`, `takeCoverage` and `stopCoverage`, `shardModule[name]` is a function and `toBe(v8[name])`.

- [ ] **Step 2: Run them and watch them fail**

Run: `npx vitest run scripts/_lib/gate-plan.test.mjs scripts/_lib/ci-split.test.mjs scripts/_lib/vitest-shard-coverage.test.mjs`
Expected: FAIL. `ci-split.test.mjs` cannot resolve `../../vitest.shard.config.ts`, `vitest-shard-coverage.test.mjs` cannot resolve `./vitest-shard-coverage.mjs`, and `vitest.shard.config.ts is global` reads `unknown`. The provider's `scripts` row already passes, since that is its folder's area today.

- [ ] **Step 3: Write the provider, `vitest.shard.config.ts` and the list entries**

- **`scripts/_lib/vitest-shard-coverage.mjs`.** This shape was proven by the spec's probe, so keep it: wrap the method on the instance `v8.getProvider()` returns. Don't subclass `V8CoverageProvider` from `@vitest/coverage-v8/dist/provider.js`, an internal file reachable only through the package's `./*` catch-all; the wrap uses the package's main entry alone. Read `v8.getProvider` when `getProvider()` runs, not at import, so the tests' spy takes effect.

  ```js
  import v8 from '@vitest/coverage-v8';

  export function markUntested(map) {
    for (const file of map.files()) map.fileCoverageFor(file).data.all = true;
    return map;
  }

  export default {
    ...v8,
    async getProvider() {
      const provider = await v8.getProvider();
      const uncovered = provider.getCoverageMapForUncoveredFiles;
      if (typeof uncovered !== 'function') {
        throw new Error(
          'vitest-shard-coverage: @vitest/coverage-v8 has no getCoverageMapForUncoveredFiles; ' +
            'without the wrap, merged shard coverage counts import lines as missed (see the CI test split spec)',
        );
      }
      provider.getCoverageMapForUncoveredFiles = async (...args) =>
        markUntested(await uncovered.apply(provider, args));
      return provider;
    },
  };
  ```

  - The header comment says only CI's shard jobs load it, through `vitest.shard.config.ts`.
  - It also says why it exists. A shard adds the files it never loaded through the jsdom transform, which keeps `import` lines as statements. istanbul's merge would add those lines to the node-transformed entry another shard covered. An `all: true` entry never displaces a covered one (`istanbul-lib-coverage` `file-coverage.js:296-300`).
  - It cites the spec's "The fix: shards mark their untested entries".
- **`vitest.shard.config.ts`:** default-export `defineConfig` from `vitest/config` over `base` (imported from `./vite.config`), built by spread exactly as the first test's expected value is. No mutation of `base`.
  - The header comment says why it exists: a shard's coverage map holds every included file, so it would fail the thresholds. It also says that only CI's shard jobs load it, cites the spec, and notes that `projects[].extends: true` resolves to this file when Vitest loads it.
  - A second comment, on the provider lines, points to `vitest-shard-coverage.mjs` and says Vitest resolves the path against the root (`coverage.DM_a_rWm.js:327`).
- **`gate-plan.mjs`:** add `'vitest.shard.config.ts'` to `AREA_PATTERNS.global`.
- **`.gitignore`:** add `/.vitest-reports/`, with a comment that Vitest's blob reporter writes there and that `seal` stages untracked files.

- [ ] **Step 4: Run them and watch them pass**

Run: `npx vitest run scripts/_lib/gate-plan.test.mjs scripts/_lib/ci-split.test.mjs scripts/_lib/vitest-shard-coverage.test.mjs`
Expected: PASS.

- [ ] **Step 5: The local probe (spec Acceptance)**

`<scratch>` = a new `ci-split-probe` folder in your own session scratch folder, outside the repo. `F` = `api/__tests__/client-ip.test.ts src/__tests__/utils/auth.test.ts`, one node test and one jsdom test. Run these one after another from the worktree, with the drive letter uppercase (`cd F:/dev/strike-calculator/.worktrees/gate-tiers` in Bash): from a lowercase `f:` folder, V8 coverage reads 0%.

```sh
npx vitest run --coverage --coverage.reportsDirectory=<scratch>/full $F
npx vitest run --config vitest.shard.config.ts --coverage --coverage.reportsDirectory=<scratch>/s1 --shard=1/2 --reporter=blob --outputFile.blob=<scratch>/blobs/blob-1-2.json $F
npx vitest run --config vitest.shard.config.ts --coverage --coverage.reportsDirectory=<scratch>/s2 --shard=2/2 --reporter=blob --outputFile.blob=<scratch>/blobs/blob-2-2.json $F
npx vitest run --coverage --coverage.reportsDirectory=<scratch>/merged --merge-reports <scratch>/blobs
cmp <scratch>/full/lcov.info <scratch>/merged/lcov.info
git check-ignore -q .vitest-reports/blob-1-4.json
```

Expected:
- The unsharded run exits 1 on the thresholds and writes `<scratch>/full/lcov.info`.
- The two shard runs exit 0, with no `ERROR: Coverage for` lines, and write `blob-1-2.json` and `blob-2-2.json`.
- The merge exits 1 with `ERROR: Coverage for … does not meet global threshold` lines and writes `<scratch>/merged/lcov.info`.
- `cmp` exits 0: the merged `lcov.info` is byte-identical to the unsharded one. If it differs, stop and report the first differing `SF:` record, since the provider then doesn't do its job. Don't loosen the check.
- `git check-ignore` exits 0.
- `git status --short` shows no `.vitest-reports/` or `coverage/` entries.

Record the exit codes, the `cmp` result and the first threshold line in the report.

- [ ] **Step 6: Full gate, then commit**

Run: `npm run review` (full plan: `vitest.shard.config.ts` and `.gitignore` are `global`).
Expected: PASS through the seal.

Commit `build(ci): Add the Vitest shard config and coverage provider that CI's test shards will run`, staging the seven files by path.

---

### Task 3: Format on commit (spec Phase 3)

**Files:**
- Create: `scripts/_lib/format-staged.mjs`
- Create: `scripts/_lib/format-staged.test.mjs`
- Create: `scripts/format-staged.mjs`
- Modify: `.githooks/pre-commit` (a new first step above `[ "$CLAUDECODE" = "1" ] || exit 0`, and the header comment)
- Modify: `vite.config.ts:34-68` (`SPAWN_TEST_FILES`)
- Modify: `CLAUDE.md` (the "Commit gate" paragraph)

Six files, over the 5-file guide. The lib, CLI, test, hook line and `SPAWN_TEST_FILES` entry only work together: without the hook line the step never runs, and without the spawn entry its scratch-repo test runs in the wrong pool. The `CLAUDE.md` line documents the hook's new first step in the same commit.

**Interfaces:**
- Consumes:
  - `git(args, env, { input, okStatuses })` from `scripts/_lib/git-run.mjs:159`. It uses Node builtins only, has no `cwd` option (pass `-C <dir>`), and returns git's stdout untrimmed. It throws `GitError` when git exits with a status outside `okStatuses` (default `[0]`), can't start, or times out.
  - For the tests: `makeTempDir` and `setupScratchGit` from `scratch-git.fixtures.mjs`. Also `ROOT`, `initRepo`, `git`, `run` and `write` from `review-gate.fixtures.mjs`. That `initRepo` points `core.hooksPath` at this repo's real `.githooks/`. That `git` drops `CLAUDECODE`, so a commit through it is an owner commit, and `run(cwd, command, args)` returns spawnSync's result with stderr, in the same env.
- Produces:
  - `EXTENSIONS`: `['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx']`, exported from `scripts/_lib/format-staged.mjs`.
  - `formatStaged(cwd: string): Promise<{ formatted: string[], failed: Array<{ path: string, message: string }>, skipped: boolean }>`, from the same file. Paths are repo-relative, as git prints them. `message` is the first line of Prettier's error.
  - `scripts/format-staged.mjs`, the CLI the hook runs.

- [ ] **Step 1: Write the failing tests**

`scripts/_lib/format-staged.test.mjs` starts with `// @vitest-environment node` and calls `setupScratchGit()`.

- Each test makes `repo = initRepo(makeTempDir('format-staged-'))`, writes `.prettierrc.json` as `{ "singleQuote": true }` and commits it. A temp folder has no Prettier config above it, so without one the output would use Prettier's defaults.
- The setup commits pass through the real hook unchanged, because the repo has no `scripts/format-staged.mjs`.
- `UGLY` = `const a = "x"\n` and `PRETTY` = `const a = 'x';\n`. Read the index with `run(repo, 'git', ['cat-file', 'blob', ':<path>']).stdout` (the fixtures' `git` trims, which would drop the final newline), HEAD the same way with `HEAD:<path>`, and the working copy with `readFileSync`.

Direct cases, each calling `await formatStaged(repo)`. `formatStaged` reads `process.env`, so these unset `GIT_INDEX_FILE`, `GIT_DIR` and `GIT_WORK_TREE` with `vi.stubEnv(name, undefined)`: a test run started from a git hook would otherwise inherit them (`scratch-git.fixtures.mjs:79-80`).

- `formats a fully staged file in the index and the working copy`: stage `src/a.ts` = `UGLY`. The result is `{ formatted: ['src/a.ts'], failed: [], skipped: false }`, and both the index and the working copy read `PRETTY`.
- `formats only the staged copy of a partly staged file`: stage `src/a.ts` = `UGLY`, then append `const b = "y"\n` on disk. The index reads `PRETTY`, and the working copy still reads `UGLY` plus the appended line.
- `leaves ignored and non-JS files alone`: `.prettierignore` holds `vendor/`. Stage `vendor/v.js` = `UGLY` and `notes.md` = `#  x\n`. `formatted` is `[]`, and both index entries are unchanged.
- `does not list a deleted file`: commit `src/d.ts`, then `git rm` it. The result is `{ formatted: [], failed: [], skipped: false }`.
- `reports a syntax error and formats the rest`: stage `src/bad.ts` = `const = ;\n` and `src/a.ts` = `UGLY`. `failed` holds one entry, `{ path: 'src/bad.ts', message: expect.any(String) }`, with no newline in the message. `formatted` is `['src/a.ts']`, and `src/bad.ts` is unchanged in the index.
- `formats a file whose name has a space` (Review Focus 6): `src/a b.ts` = `UGLY` comes out `PRETTY`, and `formatted` is `['src/a b.ts']`.
- `keeps an executable file's mode` (Review Focus 7): stage `scripts/x.mjs` = `UGLY` with `git update-index --chmod=+x`. Afterwards `git ls-files -s -- scripts/x.mjs` starts `100755`, and the blob reads `PRETTY`.
- `leaves a symlink with a JS name alone`: make a blob of the text `target.js` with `git hash-object -w --stdin`, then stage it as a link with `git update-index --add --cacheinfo 120000,<blob>,src/link.js`. No link is made on disk, so this works on Windows. `formatted` is `[]`, and `git ls-files -s -- src/link.js` still shows `120000` and that blob.
- `formats a name that reads as a pathspec glob`: stage `src/[a].ts` = `UGLY` and `src/a.ts` = `PRETTY`, then append `// edit\n` to `src/a.ts` on disk, unstaged. `formatted` is `['src/[a].ts']`. `src/[a].ts` reads `PRETTY` in the index and in the working copy; a glob pathspec would match `src/a.ts`'s unstaged edit and skip that working copy. `src/a.ts`'s index entry is unchanged.
- `matches the extensions in review:steps' Prettier glob`: read `review:steps` from `ROOT`'s `package.json`. The set inside `{…}` in its Prettier segment equals `EXTENSIONS` as a set.

Through the real hook, as the owner commits: write an untracked `scripts/format-staged.mjs` into the repo holding one line, `import '<pathToFileURL(ROOT/scripts/format-staged.mjs).href>';`.

- `a plain commit commits the formatted text`: stage `src/a.ts` = `UGLY` and `git(repo, 'commit', '-q', '-m', 'x')`. HEAD's `src/a.ts` is `PRETTY`, and `git status --porcelain -- src/a.ts` is empty.
- `git commit -a commits the formatted text and rewrites the working copy`: commit `src/a.ts` = `PRETTY`, write `const a = "y"\n` over it on disk, and run `git commit -qam x`. HEAD and the working copy both read `const a = 'y';\n`. The edit must still differ from HEAD once formatted: when the formatter undoes the whole change, git makes an empty commit (spec, Tests), and this test would prove nothing.
- `git commit -- <path> commits as staged and prints the skip line`: commit `src/a.ts` = `PRETTY`, write `UGLY` over it on disk, then run `git commit -m x -- src/a.ts` through the fixtures' `run`, so stderr is kept. HEAD holds `UGLY`, and stderr contains `format-staged: skipped for git commit -- <paths>; run npm run format`.
- `commits a file with a syntax error as staged`: stage `src/bad.ts` = `const = ;\n` and commit through `run`. The exit status is 0, HEAD's `src/bad.ts` is `const = ;\n`, and stderr has a line that starts with `format-staged: could not format src/bad.ts:`.

The CLI on its own:

- `exits 0 with one line when git fails`: in a `makeTempDir('format-staged-nogit-')` folder that is not a repo, `run(dir, process.execPath, [<ROOT>/scripts/format-staged.mjs])` has status 0, empty stdout, and stderr of exactly one line, which starts with `format-staged:`.

- [ ] **Step 2: Run them and watch them fail**

Run: `npx vitest run scripts/_lib/format-staged.test.mjs`
Expected: FAIL. The module `./format-staged.mjs` can't be resolved.

- [ ] **Step 3: Write `scripts/_lib/format-staged.mjs`**

`formatStaged(cwd)` runs every git call through `git()` with `-C cwd` and `process.env`. In a hook, that env carries git's `GIT_INDEX_FILE`, so every call reads and writes the index git handed the hook. Every call here exits 0 when it works, so none needs `okStatuses`, and any `GitError` propagates to the CLI.

No call takes a pathspec. The two whole-tree listings in steps 3 and 4 replace the per-file `git diff --quiet -- <path>` and `git ls-files -s -- <path>`. That avoids a name with `[`, `*` or `?` matching other files, the per-file git spawns (50–80 ms each here), and the command-line length limit on a large commit. The per-file commands that remain name a file, not a pathspec: `cat-file blob :<path>`, `update-index --cacheinfo` and `checkout-index -- <path>`.

1. If `process.env.GIT_INDEX_FILE` is set and its basename starts with `next-index-`, return `{ formatted: [], failed: [], skipped: true }`. That is `git commit -- <paths>`, and the spec's "Which index" explains why. When it is unset (a manual run), leave it unset and don't default a path: git then picks its own index, which in a linked worktree is not `.git/index`.
2. Candidates: `git diff --cached --name-only --diff-filter=ACMR -z`, split on `\0`, keeping names whose extension is in `EXTENSIONS`. When none are left, return without loading Prettier: a docs-only commit then pays only for Node and one git call.
3. Modes: one `git ls-files -s -z` over the whole index. Each entry is `<mode> <oid> <stage>\t<path>`. Keep the candidates whose stage-0 entry has mode `100644` or `100755`, and remember each one's mode.
4. Staged whole: one `git diff --name-only -z` over the whole tree lists the files whose working copy differs from the index. A candidate not in that list was staged whole. Read it before touching the index.
5. Load `prettier` with `import()`. For each candidate, with `abs` its absolute path:
   - Skip it when `getFileInfo(abs, { ignorePath: [<cwd>/.gitignore, <cwd>/.prettierignore] })` reports it `ignored`.
   - Read the staged text with `git cat-file blob :<path>`.
   - Format with `prettier.format(text, { ...(await prettier.resolveConfig(abs, { editorconfig: true })), filepath: abs })`; the Prettier CLI reads `.editorconfig` too. If that throws, record `{ path, message: <first line> }` and go on to the next file.
   - If the output differs: `git hash-object -w --stdin` with the output as input gives the blob. Then run `git update-index --cacheinfo <mode>,<blob>,<path>`, and when the whole file was staged, `git checkout-index -f -- <path>`. Add the path to `formatted`.

- [ ] **Step 4: Write `scripts/format-staged.mjs`**

Top-level code with no main-module check, since the hook tests import it through a shim.

- Inside one `try`, `const { formatStaged } = await import('./_lib/format-staged.mjs')`, then `await formatStaged(process.cwd())`.
- Print `format-staged: formatted <path>` to stdout for each formatted file.
- Print `format-staged: could not format <path>: <message>` to stderr for each failure.
- Print the skip line from Step 1 to stderr when `skipped`.
- `catch`: print `format-staged: <first line of the error>` to stderr.
- Always exit 0.

The header comment cites the spec's "Format on commit" section and says why the step never blocks.

- [ ] **Step 5: Hook, spawn list and CLAUDE.md**

- **`.githooks/pre-commit`.** Above `[ "$CLAUDECODE" = "1" ] || exit 0`, add `if [ -f scripts/format-staged.mjs ]; then node scripts/format-staged.mjs; fi`, with a comment covering three points:
  - git runs a hook at the root of the repo being committed, so this is that repo's script.
  - The hook tests' scratch repos have none, so they skip it.
  - It runs for every commit and never blocks.
- **The hook's header comment.** Its opening says "every other commit passes untouched". Rewrite it to list this step as `0.`, the one step every commit runs.
- **`vite.config.ts`.** Add `'scripts/_lib/format-staged.test.mjs'` to `SPAWN_TEST_FILES` after `'scripts/_lib/flow-data-backfill.test.mjs'`.
- **`CLAUDE.md`.** In "Commit gate", add one bullet after the `core.hooksPath` setup line: "Every commit, the owner's included, first formats its staged JS and TS (`scripts/format-staged.mjs`, the hook's first step). It never blocks, and it skips `git commit -- <paths>`; CI's Prettier check is the backstop."

- [ ] **Step 6: Run them and watch them pass**

Run: `npx vitest run scripts/_lib/format-staged.test.mjs scripts/_lib/review-gate.cli.test.mjs scripts/_lib/spec-review-check.cli.test.mjs`
Expected: PASS, including the existing hook tests unchanged.

- [ ] **Step 7: Full gate, then commit**

Run: `npm run review`. The plan is full, since `.githooks/pre-commit` and `vite.config.ts` are `global`.
Expected: PASS through the seal.

Commit `build(hooks): Format staged JS and TS on every commit`, staging the six files by path. This commit runs through the new hook in this worktree, so it is the step's first live run; it should print nothing, since the gate already formatted everything.

---

### Task 4: The split in `ci.yml` (spec Phase 4)

**Files:**
- Modify: `.github/workflows/ci.yml`
  - the `app` filter list (`:45-93`)
  - the `app`, `audit`, `e2e` and `deploy-gate` jobs (`:246-399`)
- Modify: `scripts/_lib/ci-split.test.mjs` (the reader, its tests, the `ci.yml` checks)
- Modify: `scripts/_lib/gate-plan.mjs:221-225` (the `ci.yml` `RULES` row)
- Modify: `scripts/_lib/gate-plan.test.mjs:518, 531-536, 577-582`
- Modify the text that says E2E waits on the App Quality Gate (a mechanical sweep, so the task runs over the 5-file guide):
  - `e2e/README.md:50` ("It runs only after the App Quality Gate job passes")
  - `scripts/README.md:110` (`watch-deploy.mjs`'s example of a `needs:` job, "E2E Tests")
  - `scripts/_lib/watch-deploy.mjs:20-26` (the comment's example: E2E Tests' `created_at` equals App Quality Gate's `completed_at`)
  - `scripts/_lib/deploy-gate.test.mjs:239-240` (the comment naming `app` as the job after `changes`, which becomes `checks`)
  - `docs/DEPLOYMENT.md:241` (the `ci.yml` bullet: an App Quality Gate that runs `npm run audit` and `npm run review`, and E2E Tests that run after it)

**Interfaces:**
- Consumes: `ci-split.test.mjs` with `SEGMENTS` from Task 1 and the Task 2 block, and `vitest.shard.config.ts` from Task 2.
- Produces: a test-local `readCiJob(text: string, id: string): { needs: string[], if: string, shards?: number[], steps: Array<{ uses?: string, run?: string, with: Record<string, string> }> }`.
  - It throws `Error` with the message `ci.yml job <id>: <what>` when the job is missing, when `needs:` or `if:` is missing, or when the job has no steps.
  - It also throws when `needs:` or `shard:` isn't a one-line flow list, or when a job-level `if:`, a `run:` or a `with:` value is a block scalar (`|`, `>`, `>-`).
  - Lines are split on `/\r?\n/`. Lines whose first non-space character is `#`, and blank lines, are skipped.
  - The job runs from its two-space `<id>:` line to the next non-blank, non-comment line indented two spaces or less.
  - 4-space lines are job keys, read wherever they sit in the job, before or after `steps:`. `needs:` and `if:` are kept, and `steps:` opens the step list. Any other key (`env:`, `permissions:`, `timeout-minutes:`) closes the step list, and it is skipped with its deeper lines, apart from the 8-space `shard:` under `strategy:` → `matrix:`.
  - Inside the step list, a line starting `      - ` opens a step. The text after the dash reads as that step's first 8-space key (`- uses: …`, `- name: …`).
  - 8-space lines are step keys (`uses`, `run`; others such as `name`, `if`, `timeout-minutes` are skipped). 10-space lines are entries of the step key above them, and are kept only under `with:`; entries under `env:` are skipped.
  - One pair of surrounding quotes is stripped from a value.

- [ ] **Step 1: Write the reader's failing tests**

Use inline YAML snippets:

- `reads needs, if, shards and steps`: a job with `needs: [changes, app]`, `if: a == 'b'`, `shard: [1, 2]`, a `- uses:` step with a `with:` block, and two `run:` steps. The result is `toEqual` the expected object.
- `reads a CRLF file the same as LF`: the same snippet joined with `\r\n`, with an equal result.
- `skips comment lines`: `        # run: npm test` and `    # needs: [x]` inside the job don't appear in the result.
- `reads past a blank line inside a job`: a blank line between two steps, and another between the step list and a later job-level `if:`, end nothing. Every step and the `if:` are read (`ci.yml:266` and `:268` sit inside `app` today).
- `reads the job-level if:, not a step's`: a step with `        if: always()` placed before the job's `    if:`. The result's `if` is the job's.
- `reads a job key placed after steps:`: `    needs:` and `    if:` written after the step list are read, and the steps before them are all kept.
- `throws on a block-scalar run:`: `run: |` throws `/ci.yml job x: .*run/`.
- `throws on a block-list needs:`: `needs:` followed by `      - changes` throws `/ci.yml job x: .*needs/`.
- `throws on a missing job`: throws `/ci.yml job nope/`.

- [ ] **Step 2: Write the `ci.yml` checks**

With `SEGMENTS` from Task 1 (spec segment *k* = `SEGMENTS[k-1]`), define `STEP_RUNS(job)` = the job's `run` values in order, and `npx(s) = s.replace(/^npx /, '')`. Then:

The first four checks, with their exact expected values (N = `vitest.shards.length`; note the `\${{` escape inside the template literal):

```js
it('review:steps is nine segments, from clear to seal', () => {
  expect(SEGMENTS).toHaveLength(9);
  expect(SEGMENTS[0]).toBe('node scripts/review-gate.mjs clear');
  expect(SEGMENTS[8]).toBe('node scripts/review-gate.mjs seal');
});
// 'checks runs segments 2-6'
expect(STEP_RUNS(checks).map(npx)).toEqual([
  'npm ci',
  ...SEGMENTS.slice(1, 6).map((s) => s.replace('prettier --write', 'prettier --check')),
]);
// 'each vitest shard runs segment 7 with the shard flags'
expect(STEP_RUNS(vitest)).toEqual([
  'npm ci',
  `npx ${SEGMENTS[6]} --config vitest.shard.config.ts --shard=\${{ matrix.shard }}/${N} --reporter=default --reporter=blob --reporter=github-actions`,
]);
// 'app counts the blobs, merges them, then runs segment 8'
expect(STEP_RUNS(app)).toEqual([
  'npm ci',
  `test "$(ls .vitest-reports | wc -l)" -eq ${N}`,
  `npx ${SEGMENTS[6]} --merge-reports`,
  SEGMENTS[7],
]);
```

The rest:

- `the shard lists run 1..N`:
  - `vitest.shards` equals `[1..N]`, and N ≥ 2.
  - `e2e.shards` equals `[1..M]`, with M from the `--shard=${{ matrix.shard }}/M` in e2e's `npx playwright test` line.
- `checks, vitest, app and audit share one if:`: all four equal the Global Constraints value.
- `the needs lists are exact`: `app.needs` is `['changes', 'checks', 'vitest']`, `e2e.needs` is `['changes']` and `deploy-gate`'s is `['changes', 'app', 'e2e']`.
- `the artifact steps carry the spec's inputs`:
  - The vitest step that `uses` `actions/upload-artifact@v7` has `with` `{ name: 'vitest-blob-${{ matrix.shard }}', path: '.vitest-reports/', 'include-hidden-files': 'true', 'if-no-files-found': 'error', 'retention-days': '7', overwrite: 'true' }`.
  - App's `actions/download-artifact@v8` step has `{ pattern: 'vitest-blob-*', 'merge-multiple': 'true', path: '.vitest-reports/' }`.
  - E2E's upload step has `{ name: 'playwright-report-${{ matrix.shard }}', path: 'playwright-report/', 'retention-days': '14', overwrite: 'true' }`.

- [ ] **Step 3: Run them and watch them fail**

Run: `npx vitest run scripts/_lib/ci-split.test.mjs`
Expected:
- The reader tests and `review:steps is nine segments` pass.
- The `ci.yml` checks fail: `readCiJob` throws `ci.yml job checks` and `ci.yml job vitest`, and app's runs are today's `npm run review`.

- [ ] **Step 4: Rewrite the jobs in `ci.yml`**

Replace the `app` job with the three jobs below, and change `e2e` as shown. `audit` and `deploy-gate` keep their YAML.

- **Comments.** Write a comment for each new job saying why it exists. Bring every stale comment up to date:
  - the app job's timing comment
  - the `app` filter's "The e2e job also needs this job, so if app is skipped, e2e is skipped too"
  - the Deploy Gate's "It passes when the app job passed …", which must still read true
- **The `app` filter** gains `'vitest.shard.config.ts'`, `'.prettierrc'`, `'.prettierignore'` and `'.gitignore'`, with a comment that the last three are Prettier's inputs (it honors `.gitignore`), so a pull request that changes only one of them still runs App Checks.
- **The five stale texts** in the Files list. Each now says that E2E runs alongside the app jobs. Where `watch-deploy` gives an example of a job GitHub creates only when the job it needs completes, the example becomes App Quality Gate after the last Vitest shard. The behavior it describes is unchanged. `docs/DEPLOYMENT.md`'s `ci.yml` bullet names the jobs as they now stand: App Checks, the four App Tests shards, App Quality Gate (the merge and the floor check), the two E2E Tests shards, Security Audit and Deploy Gate. It keeps the bullet's path-filter facts.

```yaml
  checks:
    name: App Checks
    needs: [changes]
    if: <the shared if:>
    runs-on: ubuntu-latest
    timeout-minutes: 20
    env:
      FORCE_JAVASCRIPT_ACTIONS_TO_NODE24: true
      NODE_OPTIONS: '--max-old-space-size=6144'
    steps:
      # checkout@v6 (fetch-depth: 1), setup-node@v6 (node '24', cache 'npm'), as today
      - name: Install dependencies
        run: npm ci
      - name: Type-check
        run: npm run type-check
      - name: ESLint
        run: npx eslint . --cache --cache-strategy content --cache-location .cache/eslint/
      - name: Prettier
        run: npx prettier --check --cache --cache-location .cache/prettier/.prettier-cache "**/*.{ts,tsx,js,jsx,mjs,cjs}"
      - name: Build
        run: npx vite build
      - name: Build output
        run: node scripts/check-build-output.mjs

  vitest:
    name: App Tests (${{ matrix.shard }}/4)
    needs: [changes]
    if: <the shared if:>
    runs-on: ubuntu-latest
    timeout-minutes: 20
    strategy:
      fail-fast: false
      matrix:
        shard: [1, 2, 3, 4]
    env: <as checks>
    steps:
      # checkout, setup-node
      - name: Install dependencies
        run: npm ci
      - name: Vitest shard
        run: npx vitest run --coverage --config vitest.shard.config.ts --shard=${{ matrix.shard }}/4 --reporter=default --reporter=blob --reporter=github-actions
      - name: Upload blob
        uses: actions/upload-artifact@v7
        with:
          name: vitest-blob-${{ matrix.shard }}
          path: .vitest-reports/
          include-hidden-files: true
          if-no-files-found: error
          retention-days: 7
          overwrite: true

  app:
    name: App Quality Gate
    needs: [changes, checks, vitest]
    if: <the shared if:>
    runs-on: ubuntu-latest
    timeout-minutes: 15
    env: <as checks>
    steps:
      # checkout, setup-node
      - name: Install dependencies
        run: npm ci
      - name: Download shard blobs
        uses: actions/download-artifact@v8
        with:
          pattern: vitest-blob-*
          merge-multiple: true
          path: .vitest-reports/
      - name: Every shard's blob arrived
        run: test "$(ls .vitest-reports | wc -l)" -eq 4
      - name: Merge shards (thresholds, lcov)
        run: npx vitest run --coverage --merge-reports
      - name: Coverage floor
        run: node scripts/check-coverage-floor.mjs

  e2e:
    name: E2E Tests (${{ matrix.shard }}/2)
    needs: [changes]
    # if:, runs-on (the ubuntu-24.04 pin) and env as today
    timeout-minutes: 20
    strategy:
      fail-fast: false
      matrix:
        shard: [1, 2]
    steps:
      # checkout, setup-node, npm ci, Playwright install as today
      - name: Run E2E tests
        timeout-minutes: 15
        run: npx playwright test --project=chromium --shard=${{ matrix.shard }}/2
      - name: Upload report
        uses: actions/upload-artifact@v7
        if: always()
        with:
          name: playwright-report-${{ matrix.shard }}
          path: playwright-report/
          retention-days: 14
          overwrite: true
```

- [ ] **Step 5: Route `ci.yml` to the new test**

- **`gate-plan.mjs`:** the `ci.yml` `RULES` row's `tests` become `['scripts/_lib/ci-split.test.mjs', 'scripts/_lib/deploy-gate.test.mjs']`. Its `why` names both, for example: "deploy-gate.test.mjs pins the Deploy Gate's name and if:; ci-split.test.mjs pins the split jobs against review:steps".
- **`gate-plan.test.mjs`:**
  - Add `const CI_SPLIT_TEST = 'scripts/_lib/ci-split.test.mjs'`.
  - Lines 518 and 531-536 (`rulesFor`) and 577-582 (`plans ci.yml as guarded…`, renamed to say both tests) expect `[CI_SPLIT_TEST, DEPLOY_GATE_TEST]` where they expected `[DEPLOY_GATE_TEST]`. Results are sorted, and `ci-` sorts before `deploy-`.

- [ ] **Step 6: Run the tests, then parse the YAML**

Run: `npx vitest run scripts/_lib/ci-split.test.mjs scripts/_lib/gate-plan.test.mjs scripts/_lib/deploy-gate.test.mjs`
Expected: PASS.

Run: `F:/dev/strike-calculator/ml/.venv/Scripts/python -c "import yaml; d = yaml.safe_load(open('.github/workflows/ci.yml', encoding='utf-8')); print(sorted(d['jobs']))"`
Expected: a list that includes `app`, `audit`, `checks`, `deploy-gate`, `e2e` and `vitest`, and no error.

- [ ] **Step 7: Gate, then commit**

Run: `npm run review`. The plan is full, since `gate-plan.mjs` is gate tooling (`global`).
Expected: PASS through the seal.

Commit `ci: Split the app job into checks, four Vitest shards and a merge, and E2E into two shards`, staging the nine files by path.

The task reviewer also applies the `gha-security-review` skill to the `ci.yml` diff.

---

### Task 5: Push, measure and record (controller; spec Phase 5)

**Files:**
- Modify: `docs/superpowers/specs/2026-12-05-ci-test-split-design.md`: an "As built" section, written with Edit
- Modify: memory `project_ci_gate_duration.md` and `project_gate_tiers.md`

- [ ] **Step 1: Push Task 4 and watch the first sharded run**

Before the push, with HEAD on top of `origin/main` (fetch and rebase first if main moved), run the `checks` job's Prettier line from the worktree: `npx prettier --check --cache --cache-location .cache/prettier/.prettier-cache "**/*.{ts,tsx,js,jsx,mjs,cjs}"`. It must exit 0. The first sharded run is also the first strict `--check`, so a file that reached main unformatted would turn it red for a reason unrelated to the split. If it names files, format them in a commit of their own, through an implementer, a review and the gate, and push that first.

Push with `git push origin HEAD:main`, then follow the run with `gh run watch` (the `github` skill). Acceptance:
- Every job passes, and so does the Deploy Gate.
- The `app` job prints `coverage floor: OK, <n> files checked`.
- The baseline is the App Quality Gate of the last unsharded run on main, the parent push's CI run.
  - If no file under `src/` or `api/` changed between the two runs, `<n>` equals the baseline's, and the `All files` row is within 0.1 point of it on all four columns.
  - Otherwise, use the next pair of runs that cover the same code.
- If a job fails, first `git revert --no-edit <Task 4 commit>`, then `git push origin HEAD:main`. That brings back the old app job, so main is green again while the cause is found. Then debug with the `systematic-debugging` skill. The fix goes back through an implementer and a review, and lands as a fresh commit of the split.
- If the `app` job fails only on coverage (thresholds or floors) while every shard passed, compare its `All files` row and the floor check's list with the baseline before anything else. A gap that follows runtime `import` lines in node-tested `api/` files means the shard provider didn't take effect.

- [ ] **Step 2: Time two sharded runs**

For each run, take:
- push → the last of `app` and the E2E legs finished, which must be ≤ 12 min
- each shard's Vitest step time
- the merge time
- each E2E leg's time
- the Deploy Gate's wait, recorded separately
- whether the run overlapped another CI run, which shares the account's 20-job cap (spec, Constants)

If the heaviest shard is more than 2 min slower than the median shard, list its five slowest files from that shard's log, for the test-speed work.

If push to finish misses 12 min on both runs, the note says where the time went (install, the heaviest shard, the merge, an E2E leg, queueing), and the owner gets the 6-shard option with its estimate. Don't change the shard count without the owner's go-ahead.

- [ ] **Step 3: Record**

- **The spec.** Add an "As built" section, with Edit, covering the numbers, any deviation, and the commit range.
- **Memory.**
  - `project_ci_gate_duration.md`: the new push→gate time.
  - `project_gate_tiers.md`: the CI split is done, and the next step is the owner's Vercel Deployment Check setting, then gate-tiers Phase 3.
- **The owner.** Tell them it's time to turn on the Vercel Deployment Check.
