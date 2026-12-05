# CI test split: run the app checks, the Vitest suite and E2E side by side

**Status:** design approved by the owner 2026-12-05 00:16 CT ("approved, go ahead with the split"). Proposed in the conversation 00:05 CT.

## Goal

Cut the time from a push to main until CI's Deploy Gate passes from about 28 min to about 10 min. The App job's serial chain becomes parallel jobs, and E2E stops waiting for it. CI runs every check it runs today, coverage floors included. One check gets stricter: Prettier now fails on unformatted files. JS and TS files under `docs/`, `pine/`, `ml/` and `nightly/` leave both Prettier's and ESLint's reach, since gate-tiers' local plans for those folders run neither ("Folders the local gate never formats"). Every commit, the owner's own included, first formats its staged JS and TS files ("Format on commit"). So the stricter check fails only on a commit that skipped the hook, or on one that changes how Prettier formats without staging the files it would reformat ("What the hook can't cover").

## Why now

- The owner wants Vercel to wait for CI ("yeah we need vercel to wait for CI to pass first", 2026-12-04). With today's 28 min CI, every deploy would wait about 28 min, so the Vercel Deployment Check setting is held until CI is faster.
- Gate-tiers Phase 3 (`docs/superpowers/specs/2026-12-04-gate-tiers-design.md`) lets the local gate skip tests a change can't reach, and relies on CI plus the Vercel wait as the backstop. It waits on that setting.
- Owner, 2026-12-04 23:48 CT: "we need to split the ci tests, thats the most pressing issue".

## Today (CI run #2746, commit `8496d614c`, 2026-12-05 05:00–05:28 UTC)

| Job | Needs | Time | What it does |
| --- | --- | --- | --- |
| App Quality Gate (`app`) | `changes` | 19.0 min | `npm ci` (63 s), then `npm run review` with `CI=true`: plan `full`, so the whole `review:steps` chain. Type-check, ESLint, Prettier, vite build and the build-output check took ~4 min (05:01:46–05:05:47). Vitest with V8 coverage took 813 s over 968 test files, then the per-file coverage floor. |
| E2E Tests (`e2e`) | `changes`, `app` | 9.0 min | `npm ci`, the Chromium install (22 s), `playwright test --project=chromium` (7.5 min, 1 worker in CI) |
| Deploy Gate | `changes`, `app`, `e2e` | 12 s | `scripts/deploy-gate.mjs` |

The push-to-gate time was 28.6 min: App and E2E run one after the other. Other facts the design rests on:

- `review:steps` runs `prettier --write`, which exits 0 even when it rewrites a file, so CI has never failed on formatting. On #2746 Prettier logged 2,207 files `(unchanged)` and none rewritten: main is formatted today.
- `playwright.config.ts` has `workers: isCI ? 1 : undefined` since the first E2E commit (`24202cb89`, 2026-03-15), Playwright's template line, not a measured choice.
- `decideVerdict` (`scripts/_lib/deploy-gate.mjs:85-103`) fails the gate unless `app` is `success`, and passes E2E on `success` or on `skipped` with the e2e filter `false`.
- A matrix job's `needs.<id>.result` is `failure` when any leg fails. GitHub's docs don't say so, so it was checked on GitHub's runtime (2026-12-05). In aio-libs/aiohttp run 46847060572, the `test` matrix had 1 failed leg, 0 cancelled and 21 passed, and the `check` job that needs it (`re-actors/alls-green`, job 143347847271) logged `"test": { "result": "failure" }`. Run 47438598248 shows the same for a matrix with 1 failed and 3 cancelled legs.

### Vitest 4.1.12, read in `node_modules` (2026-12-05)

- **How a shard is chosen.** `BaseSequencer.shard` (`vitest/dist/chunks/coverage.DM_a_rWm.js:35-46`, range `:79-88`) hashes each file's root-relative path with sha1, sorts by hash and slices by file count. The pool applies it to every spec of both projects together (`cli-api.B0Pz1_R7.js:3687-3690`), then sorts each shard by `sequence.groupOrder`, so a shard still runs its `spawn` files before its `main` files.
- **The split is even by file count, not by time.** Replaying it over #2746's per-file test times (968 files, 1,540 s of test time): the heaviest of 4 shards gets 39.1% of the test time (even: 25%), and of 6 shards 30.0%. One file, `api/__tests__/futures-bars-pglite.test.ts`, is 160 s on its own.
- **A shard would fail the coverage thresholds.** A plain `vitest run` calls `runFiles(specs, true)` (`cli-api…js:13546`), so `allTestsRun` is true in a shard. The v8 provider then adds every untested file at 0% (`@vitest/coverage-v8/dist/provider.js:52-58`) and checks the thresholds on that map (`:91-93`, reached from `cli-api…js:13983-13989`). No blob-mode check skips this.
- **CLI flags can't turn them off.** The CLI has only `--coverage.thresholds.{lines,functions,branches,statements,100,perFile,autoUpdate}` (`cac.DzDtg8hz.js:750-781`). The six folder keys in `vite.config.ts` (`'api/cron/**'` and others) can't be named that way.
- **A merge does check them.** `vitest --merge-reports` reads the blobs' coverage maps (`cli-api…js:13400-13424`), and the provider's `mergeReports` merges them and calls `generateReports(map, true)` (`coverage.DM_a_rWm.js:953-957`). That writes the configured reporters (`lcovonly` included) and checks the thresholds. Each shard's map already holds every untested file, so the merged map covers every included file. The merge refuses to run with the blob reporter active.
- **A stock shard's untested entry pads a covered one.** A shard adds each file it never loaded through its untested-file pass, transformed for the root project's environment, jsdom (`createUncoveredFileTransformer`, `coverage.DM_a_rWm.js:999-1013`). That transform keeps each `import` as a statement. The node (SSR) transform, which ran the same file in another shard, has none there. istanbul-lib-coverage 3.2.2 merges two entries by location (`file-coverage.js:295-300`), so each runtime import turns into a missed line.
  - Probe (2026-12-05): `api/__tests__/client-ip.test.ts` (node) and `src/__tests__/utils/auth.test.ts` (jsdom), run once unsharded and once as 2 shards plus a merge. `api/_lib/client-ip.ts` went from 28 lines found to 29, the extra one `import { isIP } from 'node:net'` at 0 hits.
  - Across all of `api/`, where nearly every test runs under `@vitest-environment node`, the plan review estimated a loss of about 4 points of lines in `api/_lib/**`, 8 in `api/cron/**` and 11 in the other endpoints. Each is below its floor, so the first sharded run would fail.
- **The fix: shards mark their untested entries.** When either entry has `all: true`, istanbul's merge keeps the other one whole (`file-coverage.js:296-300`). The v8 provider never sets the flag. So the shards run a custom coverage provider, `scripts/_lib/vitest-shard-coverage.mjs`: the v8 provider with its `getCoverageMapForUncoveredFiles` wrapped to mark each entry it returns `all: true`. A file then counts as untested only when no shard loaded it, which is the unsharded run's rule.
  - `all` is one of istanbul's data properties (`data-properties.js`, listed at `file-coverage.js:435`), so it survives the blob's JSON.
  - The same probe with the fix: the merged `lcov.info` is byte-identical to the unsharded one. With the stock provider (the control), `client-ip.ts` differs as above. The probe ran the provider from inside the repo, with a bare `@vitest/coverage-v8` import and a root-relative `customProviderModule`.
  - **The module is v8's module with one method swapped.** Its default export spreads `@vitest/coverage-v8`'s default export (`dist/index.js`: `startCoverage`, `takeCoverage`, `stopCoverage` and `getProvider`) and replaces only `getProvider`. Vitest's workers load the same custom module and call the first three through optional chaining (`vitest/dist/chunks/setup-common.DYx3LtFI.js:6-19`). A module that exported `getProvider` alone would record no coverage in any shard and fail no step; the merge would then fail its thresholds at about 0%.
  - Only the shards use it. The merge job and the local gate keep the stock provider.
  - When a Vitest upgrade drops the wrapped method, the provider throws as the shard starts. It never falls back to the stock behavior, which would only show up as a coverage miss.
- **Where a blob goes.** Without an output file it is written to `.vitest-reports/blob-<i>-<n>.json` (`index.UpGiHP7g.js:2030-2034`), a dot folder.

## Design

| Job (id: name) | Needs | Runs | Estimate |
| --- | --- | --- | --- |
| `changes`: Detect Changes | | unchanged | 15 s |
| `checks`: App Checks | `changes` | `npm ci`, then one step each: `npm run type-check`, ESLint, Prettier with `--check` in place of `--write`, `vite build`, `node scripts/check-build-output.mjs`. Each command is `review:steps`' own text (a bare tool name gets `npx`). | ~5 min |
| `vitest`: App Tests (*i*/4), a matrix over shards 1–4 | `changes` | `npm ci`, then `npx vitest run --coverage --config vitest.shard.config.ts --shard=${{ matrix.shard }}/4 --reporter=default --reporter=blob --reporter=github-actions`, then upload `.vitest-reports/` as artifact `vitest-blob-<i>` | ~6.5–7 min for the heaviest |
| `app`: App Quality Gate (id and name kept) | `changes`, `checks`, `vitest` | `npm ci`, download the `vitest-blob-*` artifacts into `.vitest-reports/`, check the blob count (Artifacts, below), `npx vitest run --coverage --merge-reports` (the base `vite.config.ts`: thresholds and reporters), then `node scripts/check-coverage-floor.mjs` | ~2.5 min |
| `e2e`: E2E Tests (*i*/2), a matrix over shards 1–2 | `changes` | as today, plus `--shard=${{ matrix.shard }}/2`; report artifact `playwright-report-<i>` | ~5.5 min |
| `audit`: Security Audit | `changes` | unchanged | |
| `deploy-gate`: Deploy Gate | `changes`, `app`, `e2e` | unchanged | |

The estimate is about 0.3 + 7 + 2.5 + 0.3 ≈ 10 min from push to gate, with the shard and merge path as the long pole and E2E (~5.5 min) beside it.

- **What the per-file replay leaves out.** Each shard repeats some fixed work: a cold transform cache for the modules every test shares, and an untested-file pass over each included file it didn't load (about 935 source files per shard, against about 31 in the unsharded run). That is likely tens of seconds per shard, inside the 12 min acceptance. Phase 5 measures it.

- **`deploy-gate.mjs` doesn't change.** `app` keeps its id and its name, and its implicit `success()` skips it when `checks` or any shard fails, since one failed leg makes the matrix `failure` (Today). A skipped `app` fails `decideVerdict`. If `app` did run after a failed shard, its blob count check would still fail it, because a failed shard uploads no blob. A failed E2E leg makes `needs.e2e.result` `failure` the same way. `deploy-gate.test.mjs`'s pins (the Deploy Gate job's `name:` and `if:`) still hold.
- **`checks`, `vitest` and `app` share the old app job's `if:`** (every push to main, or the app filter on a pull request). `vitest.shard.config.ts` joins the `app` path filter, and so do Prettier's inputs that are missing from it today: `.prettierrc`, `.prettierignore` and `.gitignore` (Prettier honors it). Without them, a pull request that changes only one of those skips App Checks. Every push to main runs the job anyway.
- **`vitest.shard.config.ts`** (new, repo root, next to `vite.config.ts`) is the base config with `test.coverage.thresholds` removed, `test.coverage.reporter` set to `[]`, and `test.coverage.provider` set to `'custom'` with `customProviderModule: './scripts/_lib/vitest-shard-coverage.mjs'`. Vitest resolves that path against the root (`coverage.DM_a_rWm.js:327`). The config is built from the imported base config, so nothing else can drift. The base keeps `coverage.include` and `exclude`, so each shard still records every included file, and the merge job alone checks thresholds and writes reports. The projects' `extends: true` inherits from the config Vitest loaded, so both projects run under it.
- **Artifacts.**
  - Blob upload, with `actions/upload-artifact@v7` (the version `ci.yml` uses today): `name: vitest-blob-${{ matrix.shard }}`, `path: .vitest-reports/`, and the default `if:`, so only a passing shard uploads.
    - `include-hidden-files: true`: the blob folder starts with a dot, and the action leaves such files out by default ("hidden files are ignored by this action", its README).
    - `if-no-files-found: error`: a shard that passed but wrote no blob fails, instead of letting the merge run on three.
    - `retention-days: 7`: long enough to re-run a failed job, short for blobs that each carry the whole coverage map (about 11 MB of it locally).
    - `overwrite: true`: a re-run uploads under a name the first attempt may already hold, and without it the action fails when that name exists.
  - Download, with `actions/download-artifact@v8` (the current major, 2026-12-05): `pattern: vitest-blob-*`, `merge-multiple: true`, `path: .vitest-reports/`. Without the pattern, `merge-multiple` would also pull a `playwright-report-<i>` that E2E uploaded first. Vitest's `readBlobs` throws on any entry that isn't a blob file (`index.UpGiHP7g.js:2072`).
  - Blob count: the step after the download runs `test "$(ls .vitest-reports | wc -l)" -eq 4`. `readBlobs` merges whatever it finds and never checks that every shard is there (`index.UpGiHP7g.js:2067-2089`), so without this check a lost blob would show up only as a coverage miss.
  - E2E report upload: `name: playwright-report-${{ matrix.shard }}`, with today's `if: always()` and `retention-days: 14`, plus `overwrite: true`.
- **The shards keep GitHub's failure annotations.** The shard command names `github-actions` among its reporters. Vitest adds that reporter only when none is set (`coverage.DM_a_rWm.js:454-457`), and the merge, which sets none, never runs after a failed shard.
- **A failed test fails the merge too.** `mergeReports` replays the blobs through `TestRun.end`, which sets `process.exitCode = 1` when any module failed (`cli-api…js:12668-12673`).
- **Both matrices set `fail-fast: false`.** One failing shard doesn't cancel the others, so the run lists every failure. `app` is skipped anyway.
- **E2E keeps 1 worker per shard.** Two shards, each with its own dev server, change the load each test sees less than more workers on one server would.

### Kept in step by a test

New `scripts/_lib/ci-split.test.mjs` reads `package.json`, `ci.yml`, both Vitest configs and the two tools' ignore settings. Segments below are the pieces of `review:steps` between its `&&` separators, trimmed and counted from 1. The test fails when any of these breaks:

- **Every local stage has a place in CI.** `review:steps` has exactly nine segments: 1 is `node scripts/review-gate.mjs clear` and 9 is `node scripts/review-gate.mjs seal`. A stage added anywhere changes the count, and the test fails until CI runs the stage and the test names its place.
- **`checks`** runs, after `npm ci`, exactly segments 2–6 in order, compared with a leading `npx` dropped and `prettier --write` read as `prettier --check`.
- **`vitest`** runs, after `npm ci`, exactly `npx` + segment 7 + `--config vitest.shard.config.ts --shard=${{ matrix.shard }}/N --reporter=default --reporter=blob --reporter=github-actions`. A flag added to segment 7 fails until the shard line carries it.
- **`app`** runs, after `npm ci`, exactly the blob count (`test "$(ls .vitest-reports | wc -l)" -eq N`), then `npx` + segment 7 + `--merge-reports`, then segment 8.
- **The shard counts agree.** The `vitest` matrix's list is `[1, …, N]`, with N the same in its `--shard=` and the blob count. The `e2e` matrix's list is `[1, …, M]`, with M from its `--shard=`.
- **The `if:` values match.** `checks`, `vitest`, `app` and `audit` have the same `if:`.
- **The `needs` lists are exact.** `app` needs `[changes, checks, vitest]`, `e2e` needs `[changes]` and `deploy-gate` needs `[changes, app, e2e]`.
- **The shard config is the base config.** `vitest.shard.config.ts`'s resolved config equals `vite.config.ts`'s with `test.coverage.thresholds` deleted, `test.coverage.reporter` set to `[]` and the custom provider set. The base's provider stays `'v8'`.
- **The shard provider marks what it adds.** `scripts/_lib/vitest-shard-coverage.mjs` has its own test, `vitest-shard-coverage.test.mjs`:
  - With a stand-in provider, the wrapped method returns its map with `all: true` on every entry.
  - With a stand-in that lacks the method, `getProvider()` rejects, naming it.
  - The installed `@vitest/coverage-v8`'s provider still has the method, so a Vitest bump that renames it fails here first.
  - The module's `startCoverage`, `takeCoverage` and `stopCoverage` are v8's own functions.
  - istanbul's merge keeps a covered entry whole against an `all: true` one, in either order, using the map the real provider's `createCoverageMap()` returns.
- **JS and TS stay out of the non-JS folders' tools.**
  - Which files: for each folder that gate-tiers' `docs` and `python` areas name as `<dir>/**`, and each of the six extensions in Prettier's glob, the probe path `<dir>/probe.<ext>`. A probe is kept when gate-tiers' own classifier (`classifyPath`, `gate-plan.mjs:341`) puts it in `docs` or `python`. Today that keeps every extension under `docs`, `pine`, `ml`, `sidecar`, `uw-stream` and `nightly`. `scripts/**` is in the `python` list too, but after this work every JS and TS extension there classifies as `scripts` (Gate-tiers classification fixes), so none of its probes is kept.
  - The check: Prettier's `getFileInfo` (with `.prettierignore`) reports every kept probe as ignored, and so does ESLint's `isPathIgnored` for the extensions ESLint lints.
  - Which extensions ESLint lints is measured, not assumed. `isPathIgnored` is true for a file no config block matches (`eslint/lib/eslint/eslint.js:1376-1380`), and no block matches `.jsx`, so ESLint reads `src/probe.jsx` as ignored too. The test pins the set ESLint lints under `src/` (`cjs`, `js`, `mjs`, `ts`, `tsx`) and checks ESLint's half only for those. A config that starts linting `.jsx` changes the set, fails the pin, and brings `.jsx` into the check.
  - `docs/README.md` is not Prettier-ignored, so the patterns stay limited to those extensions.
  - A folder added to those areas fails the test until both tools skip its JS.

**How the test reads `ci.yml`.** No YAML parser is installed (`yaml` and `js-yaml` are absent), and adding one means two `global` files and new audit surface. So the test carries a small line reader, in the style of `ciJobField` (`scripts/_lib/deploy-gate.test.mjs:179-205`). Its contract, which `ci.yml` keeps for the six jobs it reads (`checks`, `vitest`, `app`, `audit`, `e2e`, `deploy-gate`):

- A job is the lines from its `<id>:` line, indented two spaces, up to the next non-blank line indented two spaces or less. Blank lines and comment lines inside a job are skipped.
- `needs:` is a one-line flow list (`needs: [changes, app]`). `if:` is a one-line plain value. The matrix is one line, `shard: [1, 2, 3, 4]`, under `strategy:` → `matrix:`.
- Every step's `run:` is one line, with no `|`, `>` or `>-`, and the shard count is a literal inside it.
- The reader throws, naming the job and the key, when a job or key is missing or uses another form. Reformatting `ci.yml` then fails the test loudly instead of letting it pass.

`ci.yml` is in the gate-tiers `guarded` area, so its `RULES` row (`scripts/_lib/gate-plan.mjs:221-225`) gains this test.

### Folders the local gate never formats

- **The gap.**
  - Gate-tiers' `docs` plan (`docs/**`, `pine/**`) and `python` plan (`ml/**`, `nightly/**`, …) run only the seal.
  - Prettier's glob `**/*.{ts,tsx,js,jsx,mjs,cjs}` still reaches those folders.
  - ESLint's ignores (`eslint.config.ts:137-172`) have `docs` and `nightly` but not `ml` or `pine`.
  - So a docs-only commit that adds an unformatted `pine/foo.js` passes locally, then turns main red at CI's `--check`, and every later push stays red until someone formats the file.
- **The fixes.**
  - `.prettierignore` gains three patterns for each of `docs`, `pine`, `ml` and `nightly`: `<dir>/**/*.[jt]s`, `<dir>/**/*.[jt]sx` and `<dir>/**/*.[cm]js`. These match by extension, not whole folders, so editors still format Markdown and JSON there. Probed with Prettier's `getFileInfo` (2026-12-05): under `docs/`, all six JS and TS extensions came back ignored, and `.md`, `.json` and a `src/` file came back formatted. `sidecar` and `uw-stream` are already ignored as whole folders.
  - `eslint.config.ts`'s ignores gain `ml` and `pine`. `ml/.venv` goes, since `ml` covers it.
- **Nothing formatted or linted today stops being.** No tracked JS or TS file sits in those four folders outside `docs/tmp/` (checked 2026-12-05). `docs/tmp/` is gitignored, which Prettier honors, and ESLint already ignores `docs`.
- **The `none` area is left out on purpose.** Its plan also runs only the seal, and it covers `.github/**` and `audit-ci.jsonc`. But no JS or TS sits under `.github/`, and a JS file there would be a CI script that should be linted. Format on commit already formats any staged JS there, so only an ESLint error could slip through, in a folder with no JS today.

### Format on commit

Owner, 2026-12-05 01:09 CT: "lets just have an auto format step somewhere that formats the code automatically". It closes a gap that the stricter check opens. The owner's own commits skip the gate, so one unformatted file from them would fail CI's App Checks job. Once Vercel waits for CI, that failure would also hold the deploy.

- **Where it runs.** It is the first step of `.githooks/pre-commit`, ahead of the hook's `CLAUDECODE` exit, so it runs on every commit, from the owner's terminal and from VS Code alike.
  - The main folder has `core.hooksPath .githooks`, and linked worktrees share that setting.
  - GitHub's web editor and `--no-verify` skip the hook. CI's `--check` stays as the backstop for those.
  - The hook runs `scripts/format-staged.mjs` from its own working directory, which git sets to the root of the repo being committed (probed on git 2.55). It does not use `$(dirname "$0")/..` as the hook's other steps do. The hook tests reach the real hook from scratch repos through an absolute `core.hooksPath` (`review-gate.fixtures.mjs` `initRepo`), and those repos have no `scripts/format-staged.mjs`, so the step skips there. Otherwise it would rewrite their unformatted fixture files, such as `scripts/a.mjs` holding `a`, and the gate check would block their commits.
- **Why not CI.** A CI job that formatted the code and pushed the result would add commits to main, which the owner would have to pull before the next push. And a push made with `GITHUB_TOKEN` starts no workflow, so that commit would never get a Deploy Gate.
- **What it does.** `scripts/format-staged.mjs` runs `formatStaged(cwd)` from `scripts/_lib/format-staged.mjs`.
  - **Candidates.** The staged files that were added, copied, modified or renamed (`git diff --cached --name-only --diff-filter=ACMR -z`). A file is kept when:
    - its extension is one of the six in Prettier's glob in `review:steps`;
    - its index mode is `100644` or `100755`, since a symlink (`120000`) holds its target's name, not code;
    - `prettier.getFileInfo` with `ignorePath: ['.gitignore', '.prettierignore']` doesn't report it ignored. Prettier 3.8.3 accepts a list there (`index.d.ts:814`).
  - **Git calls.** One call answers each question for every candidate at once, over the whole tree: one `git ls-files -s -z` for the modes, and one `git diff --name-only -z` for the files with unstaged edits. Neither takes a pathspec, so a name holding `[`, `*` or `?` can't match other files. The per-file commands that remain (`cat-file blob :<path>`, `update-index --cacheinfo`, `checkout-index`) take a file name, not a pathspec. A git call costs 50–80 ms on this box, so per-file listings would add tens of seconds to a large commit.
  - **The staged copy.** The step formats the staged copy (`git cat-file blob :<path>`, the raw blob whatever textconv the clone sets) with `prettier.format` and the file's `resolveConfig(<path>, { editorconfig: true })`. The Prettier CLI reads `.editorconfig` too, so the two agree if one is ever added. When the text changes, it writes the new text as a blob (`git hash-object -w --stdin`). It then points the index at that blob, with `git update-index --cacheinfo <mode>,<blob>,<path>` and the file's mode kept.
  - **The working copy** changes only when it matched the staged copy, that is, when the whole file was staged. Then `git checkout-index -f -- <path>` writes the formatted copy out, through the repo's line-ending rules. `.gitattributes` pins `.ts`, `.tsx`, `.js` and `.jsx` to LF. `.mjs` and `.cjs` fall under `text=auto`, which with this clone's `core.autocrlf=input` writes the blob's LF as is.
    - A partly staged file keeps its unstaged edits.
    - Its working copy then shows the formatting as an unstaged change, which the next commit picks up.
  - It prints one line per file it changed: `format-staged: formatted <path>`.
  - Prettier resolves the plugin names in a config file (`prettier-plugin-tailwindcss`) against the process's working directory, not the config's folder (probed on 3.8.3). In the hook that is the repo root, so they resolve.
- **Which index.** The step works on the index git hands the hook in `GIT_INDEX_FILE`. git sets it for every pre-commit run. Only a manual run of the CLI finds it unset, and then the step leaves it unset, so git picks its own index; in a linked worktree that is not `.git/index`, since `.git` is a file there. Probed on git 2.55:
  - A plain `git commit` hands over the real index.
  - `git commit -a` hands over `.git/index.lock`, which becomes the index after the commit, so formatting it is safe.
  - `git commit -- <paths>` hands over a temporary `.git/next-index-<pid>.lock` and updates the real index separately. Formatting only the temporary one would leave the real index holding the unformatted copy, and the next commit would put it back. So when the index file's name starts with `next-index-`, the step formats nothing and prints `format-staged: skipped for git commit -- <paths>; run npm run format`. CI's check is the backstop there.
- **It never blocks a commit.**
  - A file Prettier can't parse stays as staged, and the step prints `format-staged: could not format <path>: <message>` to stderr. Any other error prints one line, and the step still exits 0.
  - That includes a checkout where `prettier` can't be loaded: `scripts/format-staged.mjs` imports the module with `import()` inside its `try`.
  - The hook skips the step without a word when the repo has no `scripts/format-staged.mjs`.
- **Claude's commits.** The gate has already formatted their files, so the step changes nothing in them. If it ever did change one, the review-gate check that runs after it would block the commit as unsealed. That is the right result, since the change wasn't reviewed.
- **What the hook can't cover: a change in how Prettier formats.** The step formats only the staged JS and TS. A commit that changes Prettier's output stages none of the files that output would rewrite: a new version of `prettier`, `prettier-plugin-tailwindcss` or `tailwindcss` in the lock file (the gate-tiers `shouldClearCaches` comment already says a Tailwind bump changes Prettier's output), or an edit to `.prettierrc` or `.prettierignore`. Such a commit passes the hook and fails CI's `--check`.
  - Dependabot opened each of those three packages as its own weekly PR (`.github/dependabot.yml`, no groups), and its PRs never run the hook. The owner's own `npm update` goes through the hook but stages no JS.
  - Before Phase 4, CI's `--write` quietly rewrote those files on the runner and passed. After it, the bump's PR goes red, and merging it red turns main red.
  - **Owner decision (2026-12-05, option 1): accept the red PR and fix it.** The red PR lists exactly the files the bump reformats. Run `npm run format` and commit those files with the bump, before it reaches main. A bump applied on main through the full gate gets the same result: the gate's `prettier --write` reformats the files, and the seal check names any that are left unstaged.
  - Dependabot's npm entry now has a `prettier-output` group holding `prettier`, `prettier-plugin-tailwindcss`, `tailwindcss` and `@tailwindcss/*`. A change in Prettier's output arrives as one PR, and the repo is reformatted once. `@tailwindcss/vite` is in the group because it moves with `tailwindcss`.
  - Not chosen: the hook reformatting the whole repo whenever a commit stages a Prettier package or config file.
- **Gate area.** Both new files fall in the `scripts` area (`format-staged` is not a gate-tooling prefix), so their test runs on any change to them. `.githooks/pre-commit` stays `global`.
- **Tests.** `scripts/_lib/format-staged.test.mjs` works in a scratch git repo, so it joins `SPAWN_TEST_FILES`. It covers:
  - A fully staged file comes out formatted in the index and in the working copy.
  - A partly staged file is formatted in the index only, and its unstaged edit is kept.
  - An ignored path and a non-JS file are left alone.
  - A deleted file is not a candidate.
  - A syntax error leaves the file as staged, prints its line and doesn't throw.
  - A symlink with a JS name is not a candidate.
  - Through the real hook, without `CLAUDECODE`, as the owner commits. The scratch repo holds an untracked `scripts/format-staged.mjs` that imports the real one by its file URL.
    - A plain `git commit` commits the formatted text.
    - `git commit -a` commits the formatted text and rewrites the working copy. The test's edit must still differ from HEAD once formatted: when the formatter undoes the whole change, git makes an empty commit, since it decided there was something to commit before the hook ran (probed on git 2.55).
    - `git commit -- <path>` commits the file as staged and prints the skip line.
    - A file with a syntax error is committed as staged, the commit succeeds, and stderr has its `could not format` line.
  - The CLI, run in a folder that is not a git repo, prints one `format-staged:` line and exits 0. That pins "never blocks" for an error the step didn't expect.

  Each scratch repo carries its own `.prettierrc.json` with no plugins, since a temp folder has no config above it. The hook tests that already run the hook in scratch repos (`review-gate.cli.test.mjs` and others) stay green, because their repos have no `scripts/format-staged.mjs`.

### Gate-tiers classification fixes in the same work

- `audit-ci.jsonc` → the `none` area. Nothing local reads it (grep 2026-12-05). Only the CI Security Audit does. Today it is `unknown`, so a one-line allowlist edit runs the full gate (796 s on 2026-12-05).
- `vitest.shard.config.ts` → `global`, like `vite.config.ts`.
- The `scripts` area's JS pattern, `scripts/**/*.{ts,mts,mjs,js,cjs}`, gains `tsx` and `jsx`. Today a `scripts/foo.tsx` falls through to the `python` area's `scripts/**`, so its plan runs only the seal, while CI's Prettier and ESLint still check it. No such file exists today; the ignore check above would fail on the first one.
- `scripts/_lib/vitest-shard-coverage.mjs` stays in `scripts`, its folder's area. No local run loads it except its own test, which that area runs. CI's `app` filter already has `scripts/**`.
  - The `guarded` area would cost less, since no local run reads the file except `ci-split.test.mjs`.
  - But a guarded plan runs only Vitest and the seal, and ESLint is this file's only static check (no tsconfig includes the root configs). A lint error in it would then pass locally and fail CI's `checks` job.
  - The file will change rarely, so the full gate's cost will be rare too.

## Phases

Each phase is pushed once its review passes. None touches a Railway watch path, and the Vercel setting is off, so a broken Deploy Gate holds nothing. Phases 1 to 3 leave CI's jobs as they are. CI picks up only the new test, and from Phase 1 the new ignore lists.

1. **Classification and ignores** (1 commit, 5 files): `audit-ci.jsonc` → `none` and `tsx`/`jsx` in the `scripts` pattern, in `AREA_PATTERNS`, with their `gate-plan.test.mjs` rows; `.prettierignore` and `eslint.config.ts` ("Folders the local gate never formats"); new `scripts/_lib/ci-split.test.mjs` with its ignore checks. `eslint.config.ts` is `global`, so this commit runs the full local gate.
2. **Shard config** (1 commit, 7 files): `vitest.shard.config.ts`; the shard provider `scripts/_lib/vitest-shard-coverage.mjs` and its test; the config's check in `ci-split.test.mjs`; `vitest.shard.config.ts` → `global` with its `gate-plan.test.mjs` row; `/.vitest-reports/` in `.gitignore`. The config loads the provider and the probe proves the two together, so they ship in one commit over the 5-file guide. The local probe runs before the commit (Acceptance).
3. **Format on commit** (1 commit, 6 files): `scripts/format-staged.mjs`, `scripts/_lib/format-staged.mjs` and its test, `.githooks/pre-commit`, `vite.config.ts` (`SPAWN_TEST_FILES`), and one line in `CLAUDE.md`'s "Commit gate" saying that every commit formats its staged JS and TS first. It lands before the split, so the hook is live before CI's check turns strict. It runs one file over the 5-file guide: the module, the CLI, its test, the hook line and the `SPAWN_TEST_FILES` entry only work together (without the hook line the step never runs; without the entry its scratch-repo test runs in the wrong pool), and the `CLAUDE.md` line describes the hook step the same commit turns on.
4. **The split** (1 commit, 9 files): `ci.yml`, the rest of `ci-split.test.mjs`, and the `ci.yml` `RULES` row with its `gate-plan.test.mjs` rows. Also the text that still describes the old CI: `e2e/README.md:50`, `scripts/README.md:110`, the comment at `scripts/_lib/watch-deploy.mjs:24`, `deploy-gate.test.mjs`'s comment naming `app` as the next job, and `docs/DEPLOYMENT.md:241` (an App Quality Gate that runs `npm run audit` and `npm run review`, and E2E after it). Those five are a mechanical sweep, so the phase runs over the 5-file guide.
   - **Before the push**, the controller runs the `checks` job's exact Prettier command (`npx prettier --check …`) on the tree being pushed. The first sharded run is also the first strict `--check`, so an unformatted file that reached main before it (an owner commit from before Phase 3, a Dependabot merge) would turn it red for a reason unrelated to the split and set off the revert. Any file it names is formatted in its own commit first.
   - **If the first sharded run on main fails**, the controller reverts the Phase 4 commit and pushes the revert, which brings back the old app job, then finds the cause. The Vercel setting is off, so a red run holds no deploy meanwhile.
5. **Measure and record** (docs only): the timings of the first two or three sharded runs, written as an "As built" note here and in the `ci-gate-duration` memory.
   - The note says whether a timed run overlapped another run.
   - If the heaviest shard is more than 2 min slower than the median one, the note names its files for the test-speed work.
   - If push to finish misses the 12 min target, the note says where the time went and puts the 6-shard option to the owner.

## Files

| Phase | File | Change |
| --- | --- | --- |
| 1 | `scripts/_lib/gate-plan.mjs` | `'audit-ci.jsonc'` in `none`; `tsx` and `jsx` in the `scripts` pattern |
| 1 | `scripts/_lib/gate-plan.test.mjs` | classification rows |
| 1 | `.prettierignore` | JS/TS patterns for `docs`, `pine`, `ml`, `nightly` |
| 1 | `eslint.config.ts` | `ml` and `pine` ignored; `ml/.venv` dropped |
| 1 | `scripts/_lib/ci-split.test.mjs` | new: the ignore checks |
| 2 | `vitest.shard.config.ts` | new |
| 2 | `scripts/_lib/vitest-shard-coverage.mjs`, `vitest-shard-coverage.test.mjs` | new: the shard provider and its test |
| 2 | `scripts/_lib/ci-split.test.mjs` | the shard-config check |
| 2 | `scripts/_lib/gate-plan.mjs`, `gate-plan.test.mjs` | `'vitest.shard.config.ts'` in `global`, its row |
| 2 | `.gitignore` | `/.vitest-reports/` |
| 3 | `scripts/format-staged.mjs` | new: the CLI the hook runs |
| 3 | `scripts/_lib/format-staged.mjs`, `format-staged.test.mjs` | new: `formatStaged(cwd)` and its scratch-repo tests |
| 3 | `.githooks/pre-commit` | the format step first, skipped when its script is missing |
| 3 | `vite.config.ts` | `format-staged.test.mjs` in `SPAWN_TEST_FILES` |
| 3 | `CLAUDE.md` | one line in "Commit gate" |
| 4 | `.github/workflows/ci.yml` | the jobs above; `vitest.shard.config.ts`, `.prettierrc`, `.prettierignore` and `.gitignore` in the `app` filter; comments brought up to date |
| 4 | `scripts/_lib/ci-split.test.mjs` | the `ci.yml` checks |
| 4 | `scripts/_lib/gate-plan.mjs`, `gate-plan.test.mjs` | `ci.yml` `RULES` row lists `ci-split.test.mjs` |
| 4 | `e2e/README.md`, `scripts/README.md`, `scripts/_lib/watch-deploy.mjs`, `scripts/_lib/deploy-gate.test.mjs`, `docs/DEPLOYMENT.md` | text describing the old CI |
| 5 | this spec, the memory | As built |

## Acceptance

- **Local probe, before Phase 2's commit.** Every output goes to the session's scratch folder (`<scratch>`), not the worktree. The two test files are `api/__tests__/client-ip.test.ts` (node) and `src/__tests__/utils/auth.test.ts` (jsdom), the pair that showed the merge bug. Vitest refuses a shard count above the file count (`cli-api…js:3688`), so two files allow two shards.
  - Unsharded: `npx vitest run --coverage --coverage.reportsDirectory=<scratch>/full <the two files>`, under the base config. It exits 1 on the thresholds and writes `<scratch>/full/lcov.info`.
  - Shard 1: `npx vitest run --config vitest.shard.config.ts --coverage --coverage.reportsDirectory=<scratch>/s1 --shard=1/2 --reporter=blob --outputFile.blob=<scratch>/blobs/blob-1-2.json <the two files>`. Shard 2 is the same with `--shard=2/2`, `<scratch>/s2` and `blob-2-2.json`. Both exit 0 with no `ERROR: Coverage for` line and write their blob.
  - Merge: `npx vitest run --coverage --coverage.reportsDirectory=<scratch>/merged --merge-reports <scratch>/blobs` exits 1 on the global thresholds and writes `<scratch>/merged/lcov.info`. That shows a shard skips the thresholds and the merge checks them.
  - `<scratch>/merged/lcov.info` is byte-identical to `<scratch>/full/lcov.info` (`cmp`). That shows the shard provider's fix holds.
  - From this phase on, `/.vitest-reports/` is gitignored, so a stray local blob never reaches the seal (`seal` stages untracked files).
- **First sharded CI run on main.**
  - Every job passes, and the Deploy Gate passes.
  - The baseline is the App Quality Gate of the last unsharded run on main, the parent of the Phase 4 push. On #2746 it printed `All files | 96.52 | 90.75 | 97.65 | 97.87` and `coverage floor: OK, 904 files checked`. A local gate is no baseline: the main folder holds the untracked `ml/data/takeit/` bundle, so it runs `api/__tests__/takeit-score.parity.test.ts`, which CI skips.
  - Phase 4 changes no file under `src/` or `api/`. When nothing else under them landed between the two runs, the merge's floor check reports the baseline's file count, and the merged totals are within 0.1 point of the baseline's on all four columns. The local probe found them equal, so any gap needs a cause. A wider gap means the merge lost or padded data; the first suspect is the shard provider (Vitest, "The fix"). Totals near 0% mean the shards recorded nothing, so the module lost v8's worker hooks. Lines missed only on runtime `import` lines of node-tested `api/` files mean the `all` mark didn't take. If `src/` or `api/` did change in between, the check moves to the next pair of runs that cover the same code.
- **Time**: from the push to the moment `app` and every E2E leg have finished, 12 min or less on the first two sharded runs. The Deploy Gate's wait for an earlier push's run is left out, since it measures that run, and is recorded separately.

## Constants

- Vitest shards: **4**.
  - Six would trim the heaviest shard by about 1 min, but a run's peak would rise from 8 jobs to 10. At 4 shards the peak is checks, 4 shards, audit and 2 E2E legs; `changes` has finished by then.
  - GitHub Free allows 20 concurrent jobs across the whole account, not per repo. The plan tier wasn't readable with the CLI's token, so this assumes Free.
  - A previous push's Deploy Gate also holds a runner while it waits.
  - The Python jobs run on the same push. The ML Quality Gate ran on 20 of the last 25 main pushes, since its filter includes `scripts/**`, so a typical push peaks at 9 jobs with 4 shards and at 11 with 6.
  - Two typical pushes in a row fit at 4 shards (9 + 9 + 1 = 19) and would queue at 6 (11 + 11 + 1 = 23).
  - A push that edits `ci.yml` also starts the sidecar, uw-stream and nightly jobs (12 at 4 shards), so two of those in a row queue either way. That only costs time, but it can skew a timing, so the Phase 5 note says whether a timed run overlapped another.
- E2E shards: **2**. Already shorter than the shard and merge path.
- Timeouts (minutes): `checks` 20, `vitest` 20, `app` 15, `e2e` 20 with the test step at 15. Each is at least 3× the job's estimate, and none above today's 30.
- `NODE_OPTIONS: --max-old-space-size=6144` on `checks`, `vitest` and `app`, as on today's app job.

## My calls (owner may overrule)

- A config file for the shards, not a Node API runner. The spread is exact, while `createVitest`'s overrides merge in a way gate-tiers' plan left unproven (`thresholds: undefined` through `deepMerge`).
- Shards print no coverage table (`reporter: []`). The merge job prints the one table.
- The `checks` job runs one step per stage, so the run page names the stage that failed.
- The shard number goes into `run:` as `${{ matrix.shard }}`, not through `env:`. It is a literal list in the same file, so nothing can be injected through it. The Deploy Gate's env-only rule guards a script that reads event data.
- Blobs are kept 7 days, the E2E reports 14 as today.
- The merge fix lives in a custom coverage provider that the shards alone load. The other routes were worse. Leaving `coverage.include` out of the shards would lose the files no test loads, since the merge adds none. Rewriting the blobs before the merge would mean parsing Vitest's internal blob format.
- A red first sharded run is reverted on main, not caught first by a `workflow_dispatch` run on a pushed branch. The owner pushes straight to main, the probe has already proven the coverage merge, and while the Vercel setting is off a red run costs no deploy.
- `review-gate.mjs` keeps its `CI=true` → full plan rule. CI no longer calls `npm run review`, but a local `CI=true` run still means "everything".

## Out of scope

- Balancing shards by time (a custom `sequence.sequencer`). The queued test-speed work makes the slow files faster instead.
- More Playwright workers.
- Caching `node_modules` across jobs (each job's `npm ci` is about 1 min).
- The Vercel Deployment Check setting itself. The owner turns it on after Phase 5's timings, then gate-tiers Phase 3 runs.

## As built (2026-12-05)

**Commits on main:**

| Commit | What |
| --- | --- |
| `6e1d3e14f` | Phase 1: `.prettierignore`, the ESLint ignores, `audit-ci.jsonc` → `none`, scripts area gains tsx/jsx |
| `e450c0758` | This spec and its plan |
| `febe032dc` | Phase 2: `vitest.shard.config.ts` and the shard coverage provider |
| `5e2357cdc` | Phase 3: format on commit |
| `2ef431e12` | Phase 4: the split |
| `e93a362a2` | A follow-up from Phase 4's review: pins for the timeouts, heap, `fail-fast` and job names, and stale job wording |
| `f339f7bfa` | The final review's fixes. The format step records one file's git failure and goes on to the next file. It re-reads the working copy just before rewriting it, and leaves a copy edited during the hook alone. The test now uses a non-ASCII file name, and comment and README wording is updated |
| `69c60ac9f` | Follow-ups from that fix's re-review: the comments on LF and on `failed` now match the code, and a test covers a failure in the second whole-tree listing |

**Deviations.**

- The shard config drops `thresholds` with `delete` on a copy of the base's coverage block, because `@typescript-eslint/no-unused-vars` rejects an unused destructured name. The result is the same, and `base` isn't mutated.
- `readCiJob` also reads `name`, `timeout-minutes`, `env`, `fail-fast` and a step's `if` and `timeout-minutes` (`e93a362a2`). `fail-fast` sits beside `matrix:` at 6 spaces, not under it.
- The format-on-commit tests gained one case the plan didn't list: a force-added file that `.gitignore` matches is left alone.
- Commit subjects use `ci(ci):`, since the commit skill requires a scope.

**Coverage.** The first sharded run (47513663645, `2ef431e12`) matches the baseline (47511114064, `5e2357cdc`, the last unsharded run) exactly, and so does the second:

- 970 test files passed, 1 skipped;
- `All files` 96.52 / 90.75 / 97.65 / 97.87;
- `coverage floor: OK, 904 files checked`, with the same lowest three files.

**Timings.**

| | Baseline | Run 1 (`2ef431e12`) | Run 2 (`e93a362a2`) |
| --- | --- | --- | --- |
| Push → `app` and every E2E leg done | 27.0 min | **6.6 min** | **7.8 min** |
| Push → Deploy Gate done | 27.4 min | 6.9 min | 8.1 min |
| Vitest shard steps (1–4) | one 19.0 min job | 3:44, 2:40, 2:45, 3:32 | 4:49, 2:03, 2:05, 3:11 |
| `app` job (merge step) | — | 1:23 (8 s) | 1:06 (5 s) |
| E2E test steps (1–2) | 7.7 min job, after `app` | 4:00, 3:36 | 3:27, 3:11 |
| App Checks (ESLint) | — | 3:55 (1:42) | 5:08 (2:19) |
| Deploy Gate | 0:20 | 0:17 | 0:13 |
| Overlap with another run | — | none; 16 jobs, all started at once | none; 16 jobs |

- Both runs are under the 12 min target. Both pushes edited `ci.yml`, so they also started the sidecar, uw-stream and nightly gates (16 jobs), and nothing queued.
- `npm ci` is about 1 min in every job, so the `app` job's own install is the largest fixed cost left after the slowest shard.
- App Checks finished before the slowest shard in both runs, so its uncached ESLint step (no `actions/cache`, so `.cache/eslint/` starts empty) costs nothing today.

**Heaviest shard, run 2.** Shard 1's Vitest step (4:49) was 2:11 over the median (2:38). Its five slowest files:

| File | Time |
| --- | --- |
| `api/__tests__/futures-bars-pglite.test.ts` | 162.3 s |
| `src/__tests__/LotteryFinderSection.test.tsx` | 75.0 s |
| `api/__tests__/net-flow-index-autovac-pglite.test.ts` | 73.1 s |
| `scripts/_lib/tag-periscope-source.test.ts` | 32.1 s |
| `api/__tests__/gex-numeric-widen-pglite.test.ts` | 24.4 s |

Vitest assigns files to shards without regard to their time, so the shard that draws `futures-bars-pglite.test.ts` is the slow one. Run 1's heaviest shard was 36 s over its median. These files go to the test-speed work. The same shard held 34 `scripts/_lib` files, 107 s of its 612 s of summed file time, which the scripts split will move out.

**Log format seen.** In a piped CI log the default reporter prints each file's project as a bare badge, with no pipes, between the check mark and the path: `✓  spawn  scripts/_lib/deps-sync.test.mjs (81 tests) 1980ms`.

**Next.** The owner turns on the Vercel Deployment Check for "Deploy Gate"; then gate-tiers Phase 3.
