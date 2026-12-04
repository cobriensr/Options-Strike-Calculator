# Test suite speed and reliable coverage (2026-12-02)

## Goal

Make `npm run test:coverage` write a coverage report every time it is run on
this workstation, whatever else is running, and cut the full vitest run's wall
time roughly in half, without changing what any test checks.

## Why

On 2026-12-02 the owner ran `npm run test:coverage` in the main checkout at
20:17 CT. It took 1150 s and reported 1554 failed tests in 88 files, and no
coverage report was written. Three separate causes:

1. **It ran beside other sessions' gates.** `npm run review` takes the
   machine-wide gate lock (`docs/superpowers/specs/gate-lock-2026-11-21.md`);
   `npm run test:coverage` (`vitest run --coverage`) takes nothing. Gates ran
   in other worktrees during that window (commits d4f476329 at 20:29:58 and
   a5faa2530 at 20:32:51, each behind a passing gate), so two full suites
   shared 16 cores and tests ran past their timeouts. About 18 failed tests
   per failed file is the shape of `beforeAll` timeouts failing whole files.
2. **Any failure suppresses the report.** Vitest 4.1.12's
   `coverage.reportOnFailure` defaults to `false`, and `reportCoverage` returns
   early when a test failed. A re-run under the lock (below) failed 4 tests and
   wrote no coverage at all after 19 minutes of collecting it.
3. **The main checkout's `node_modules` was stale.** It held
   `@anthropic-ai/sdk` 0.102.0 while the lockfile wanted 1.12.0 (bumped in
   293135307 at 17:06; `node_modules` last installed 01:28), which failed 4
   tests in `anthropic-sdk-contract.test.ts` and `anthropic-call.test.ts`.
   Fixed the same evening with `npm ci` in the main checkout; the two files
   then passed (43/43). Not part of this spec's work.

**Owner decision (2026-12-02): `test:coverage` stays unqueued.** The owner
wants to run it whenever they like to check coverage, not wait behind gates.
So this spec does not put it under the gate lock. Instead the report is written
even when tests fail, into a folder of its own that a gate in the same
checkout can't delete (Phase 1), and the suite gets faster (Phases 2–3), which
shortens and softens any collision. Accepted consequences: a run beside a gate
can still time some tests out, and then the lines those tests didn't reach
count as uncovered, so the numbers read a little low; and a run beside a gate
can slow that gate or make it fail, and that session then re-runs it.

## Baseline measurement (2026-12-02, 20:52 CT)

One full `vitest run --coverage` in the main checkout, holding the gate lock
(so no gate ran beside it), with a reporter that records vitest 4's per-file
`TestModule.diagnostic()`. Just before it, at about 20:50 CT, a separate 5 s
per-process sample found 11.1 of 16 cores (about 69%) already busy: other
Claude sessions, VS Code TypeScript servers and a game. That is normal for
this workstation.

| Measure | Value |
| --- | --- |
| Wall time | 1139 s |
| Files / tests | 958 / 31153 (`spawn` project 27 files, `main` 931) |
| Summed environment setup | 1809 s (424 jsdom files, median 3.2 s each; node files ≈ 0) |
| Summed setup-file time | 1004 s (jsdom median 1.5 s, node median 0.5 s) |
| Summed collect (import of each test module graph) | 1020 s |
| Summed test + hook time | 3817 s |
| Total CPU during the run (15 s samples) | 85–97% for the first 2 min (the `spawn` project), 100% for the next 8 min, then 69–88% for the last 9 min |

**The critical path is one file.**
`scripts/_lib/futures-derived-recompute-pglite.test.ts` took 994 s on its own
(96 tests, 10.4 s each). The rest of the run was CPU-bound for about 10
minutes; this file then ran alone for about 9 more, which is the low-CPU tail.
Vitest starts the slowest files first (its results cache), so a file shorter
than the `main` project's CPU-bound span doesn't set the wall time; one longer
than it does. The slow PGlite files, by the reporter's `duration` (tests plus
hooks):

| File | `duration` | Tests | Per test |
| --- | --- | --- | --- |
| `scripts/_lib/futures-derived-recompute-pglite.test.ts` | 994 s | 96 | 10.4 s |
| `scripts/_lib/futures-derived-thin-roots-pglite.test.ts` | 275 s | 52 | 5.3 s |
| `api/__tests__/futures-bars-pglite.test.ts` | 151 s | 53 | 2.8 s |
| `scripts/_lib/futures-derived-front-month-pglite.test.ts` | 122 s | 11 | 11.1 s |
| `scripts/_lib/futures-derived-front-month-july-pglite.test.ts` | 71 s | 7 | 10.2 s |
| `api/__tests__/net-flow-index-autovac-pglite.test.ts` | 67 s | 22 | 3.1 s |
| `scripts/_lib/futures-derived-front-month-blank-pglite.test.ts` | 47 s | 3 | 15.6 s |

All 88 PGlite files together: 2352 s of test time. The slowest non-PGlite file
is `src/__tests__/LotteryFinderSection.test.tsx`, 112 s `duration`.

**History (2026-12-03).** The futures derived-data recompute tool was retired
on main in `975b8042f` (2026-12-03 10:02 CT), and every
`scripts/_lib/futures-derived-*` test file went with it. That is the recompute
test (by then split into six parts and two shared modules, Phase 2.1) and the
front-month, front-month-july, front-month-blank, frozen and thin-roots files,
so five of the seven rows in the table above are gone (`futures-bars-pglite`
and `net-flow-index-autovac-pglite` remain). The numbers in this spec for those
files, here, in the critical-path paragraph and in Phase 2, stay as they were
measured: they describe a suite that has since lost those files. The 1139 s
baseline therefore includes work that is no longer in the suite, and a later
wall time is not like for like with it.

**Per-file fixed costs.** Vitest 4 starts each test file in a fresh worker
(isolated tasks don't share runners), so these are paid 958 times:

| Cost | Summed | Where |
| --- | --- | --- |
| jsdom environment | 1809 s | 424 files run under jsdom: 394 in `src/`, plus 26 in `api/` and 4 in `scripts/_lib/` that have no `@vitest-environment` line (the default is jsdom). About 110 show no sign of using the DOM. |
| `@testing-library/jest-dom/vitest` import | 644 s | `src/__tests__/setup.ts` imports it for every file, the 534 node-environment files included |
| `@testing-library/react` import | 311 s | the same, for `cleanup()` |
| `@sentry/node` import | 416 s | 110 files load it, about 3.8 s each |

**Measuring tools.** `docs/tmp/test-speed/` in the main checkout (gitignored,
kept on disk):

- `measure-under-lock.mjs` takes the gate lock and samples the box's CPU for
  30 s before starting vitest. It then runs one full coverage pass in the
  working directory's checkout with the reporter, logs total CPU every 15 s,
  and writes `timing-<tag>.json` and coverage beside itself. Its last line
  gives `cpuBefore`, wall time and the CPU samples.
- `timing-reporter.mjs` records per-file diagnostics and per-test durations,
  slowest first. A test's `duration` includes its own `beforeEach` and
  `afterEach` hooks (vitest's `runTest` starts the clock before
  `beforeEach`), so it can't separate fixture time from test-body time; Phase
  2 times fixtures in the file itself. `timing-baseline.json` predates the
  per-test field.
- `analyze-timing.mjs` produces the tables above.
- `timing-baseline.json` and `baseline-console.txt` hold this run. The
  baseline predates the 30 s pre-sample; its pre-run load is the separate
  sample above.
- `dom-free-candidates.txt` lists the `src/` files from Phase 3.2's grep.

Every phase measures once before and once after with these tools. Two runs are
compared only when their `cpuBefore` figures are within about 10 points of
each other.

**The results cache decides the order.** Vitest runs the files with the
longest cached time first. Files it has never seen go by size, and files that
failed last time go first of all (`coverage.DM_a_rWm.js:48-76`). The cache
(`node_modules/.vite/vitest/<hash>/results.json`) has these properties:

- it is shared by every checkout using the main checkout's `node_modules`,
  through the junction;
- every `npm ci` wipes it;
- after a run beside a gate, the files that timed out go first in every
  checkout's next run.

So a measured run follows a full, passing suite run in a checkout that uses the
same `node_modules`. The phase's own gate run counts. Write down whether that
was true. A new or renamed test file (Phase 2.1's parts) is only placed
correctly from its second run on.

## Phases

Each phase is shippable on its own and is committed and pushed after its gate
and review pass.

### Phase 1: the coverage report is always written (small)

1. `package.json`: `test:coverage` becomes
   `vitest run --coverage --coverage.reportOnFailure --coverage.reportsDirectory=coverage-manual`.
   - `--coverage.reportOnFailure` (a vitest CLI flag) writes the report even
     when a test fails. A failing test still fails the run, and the exit code
     doesn't change.
   - `coverage-manual/` keeps the run out of `coverage/`, which the gate
     writes and `check-coverage-floor.mjs` reads. When a coverage run starts,
     coverage-v8 deletes its reports folder and that folder's `.tmp`
     (`coverage.DM_a_rWm.js:654`, `:713-724`). So two runs in one checkout
     sharing a folder wipe each other's data, and the run that started first
     then fails to report. Sessions do run gates in the main checkout.
   - Both flags are on the script, not in `vite.config.ts`, so the gate and CI
     don't change at all. Put in the config, `reportOnFailure` would make a
     failing gate print threshold misses caused by its failed tests, and
     `scripts/_lib/review-summary.mjs` would list them beside the real
     failures.
   - `npm run test:coverage -- src/utils` still works: npm appends the
     arguments.
2. `.gitignore`: add `coverage-manual/`. The existing `coverage/` line doesn't
   match it.
3. Docs:
   - CLAUDE.md's "Testing → Coverage" line and `docs/DEPLOYMENT.md`'s script
     table: `npm run test:coverage` runs whenever it's started (no queue). It
     writes its report to `coverage-manual/` (the terminal table as before,
     plus `lcov.info` and `coverage-final.json`), even when a test fails.
   - In that case the numbers can read low, and the per-folder threshold
     lines it prints may name misses the failed tests caused.

No test: a script and ignore-file change. `test`, `test:run`, the gate and CI
are unchanged.

### Phase 2: the futures PGlite critical path (medium)

**History (2026-12-03): what 2.1 and 2.2 measured is retired.** The recompute
test and the front-month, thin-roots and related `futures-derived-*` files
were removed in `975b8042f` (see "History" under the baseline table). Everything
below about them is kept as it was measured and nothing in it is open: 2.1's
measured full-suite "after" run, still owed then, will not be taken, and 2.2's
results for thin-roots and front-month (no change) no longer apply. Only
`api/__tests__/futures-bars-pglite.test.ts` of 2.2's three files remains. Its
open item (the owner's choice about giving three schema-changing tests an
instance of their own) is not part of Phase 3 and the file is unchanged.

Goal: no `main`-project file has a `duration` over 300 s in a measured run, so
none outlasts the CPU-bound span and sets the wall time. Where a per-test
fixture dominates a file, also cut its CPU.

**2.1 Split `futures-derived-recompute-pglite.test.ts` into parts.**

- **Where its time goes.** The test bodies dominate, not the fixture.
  - The 1,296 control rows are computed through `computeSnapshot` once: the
    first `beforeEach` fills `controlRows` (the guard at about line 682), and
    later `reset()` calls reinsert them. The vite config's 8.4 s "slowest
    hook" is that first `beforeEach`.
  - Each test body calls `runRecompute` (`scripts/_lib/futures-derived-recompute.ts`),
    which recomputes the control rows through `computeSnapshot` itself
    (about line 1116). Some tests run it three times (the comment at about
    line 194, `testTimeout` 90 s).
  - Cloning the database per test would not help this file.
- **Measure it alone first.** Run the file by itself once with the timing
  reporter to get each test's `duration`.
  - The baseline's 994 s isn't usable for sizing. The file ran about 7.5
    minutes inside the saturated window and about 9 minutes alone on one core.
  - The same bias skews per-test times by position: the late `describe`
    blocks (`--rewrite-stale-at-write`, about lines 2457–3573, and the two
    after it) ran in the uncontended tail and look cheaper than they will
    inside a part.
- **The split.** N parts, where N = ceil(solo `duration` / 200 s), and at
  least 4.
  - Each part holds whole `describe` blocks, balanced by the solo per-test
    durations. 200 s solo leaves room for about a 1.5× slowdown inside the
    saturated window before the 300 s ceiling.
  - A part that goes over 300 s in the "after" run is split once more, and
    the numbers are recorded here.
  - Names: `futures-derived-recompute-pglite.part1.test.ts` to `partN`. The
    original file is removed.
  - Every test and assertion is kept, and the parts' test counts sum to 96.
- **What each part keeps.** Vitest hoists `vi.mock` and `vi.hoisted` per
  file, so each part has:
  - its own `vi.hoisted` `hooks` object;
  - all six of today's `vi.mock` calls (`db.js`, `node:fs`,
    `futures-derived-batch.js`, `api-helpers.js`, `axiom.js`, `logger.js`);
  - `vi.setConfig({ testTimeout: 90_000 })`, or its tests hit the 15 s
    default;
  - its own `beforeAll`, `beforeEach` and `afterEach`.
- **Shared code goes in two new modules, kept apart to avoid an import
  cycle.**
  - `scripts/_lib/futures-derived-recompute.mocks.ts` holds the mock bodies
    (the `getDb` emulation over `hooks.pg`, and the `node:fs`, batch,
    api-helpers, axiom and logger bodies) as functions taking `hooks`. It
    imports nothing that a part mocks, only types and
    `@neondatabase/serverless`. A `vi.mock` factory may `await import()` it.
  - `scripts/_lib/futures-derived-recompute.fixtures.ts` holds the fixture
    builders (`reset`, `bar`, `snapshotRow`, `controlBars` and their helpers)
    as functions taking `pg` and `hooks`. Each part imports it statically at
    the top, never from a factory.
  - Why two: `reset()` reaches `computeSnapshot`, which imports `db.js`
    (`api/_lib/futures-derive.ts:27`). A `db.js` factory that imported the
    fixtures module would re-enter its own pending mock. Vitest caches a
    manual mock only once its factory resolves, so the factory would run
    again, and the part would hang or get a half-loaded module.
  - The existing front-month family copies its hooks into each file instead.
    This file shares, because the copied fixture would be about 800 lines per
    part.
- **Type-checking.** `tsconfig.scripts.json` names the test file by its exact
  path (about line 84). Replace that entry with the parts and the two
  modules. A literal entry that matches nothing is silently ignored, so
  otherwise tsc never checks them, and ESLint here isn't type-aware.
- **Comments.** Update the old file name in
  `futures-derived-front-month-pglite.test.ts:17` and
  `futures-derived-frozen-pglite.test.ts:12`.
- **Cost.** Each part pays its own collect (about 11 s) and computes the
  control once (about 8 s): about 20 s more CPU per part, in exchange for
  taking the file off the critical path.
- **As measured (2026-12-02, 23:15 CT).** The file ran alone with coverage:
  - 1004 s `duration`, 96/96 passed, `cpuBefore` 89%
  - so N = ceil(1004 / 200) = 6
  - the timings are in `docs/tmp/test-speed/timing-recompute-solo.json`

  Time per part. "Solo" is the planned split's share of the solo run;
  "together" is each part's `duration` when the six ran as one Vitest run
  after the split (203 s wall, `docs/tmp/test-speed/timing-recompute-parts.json`;
  `cpuBefore` not recorded, so not comparable to a measured run):

  | Part | `describe` blocks (titles unchanged) | Solo | Together |
  | --- | --- | --- | --- |
  | 1 | `dry run on real SQL (pglite)`; `the pre-market recompute is the cron's own method`; `the snapshot recompute is the cron's own method in daylight time` | 173 s | 200 s |
  | 2 | `--apply on real SQL (pglite)` | 159 s | 159 s |
  | 3 | `the check before each step writes, on every step (pglite)`; `--delete-junk-stale on real SQL (pglite)` | 163 s | 153 s |
  | 4 | `--apply refuses before any write`; `--rewrite-stale-at-write on real SQL (pglite)` › `the frozen-run clause` | 153 s | 180 s |
  | 5 | `--rewrite-stale-at-write on real SQL (pglite)`: its direct tests and `a step that dies after some of its batches committed` | 186 s | 182 s |
  | 6 | `--rewrite-stale-at-write on real SQL (pglite)` › `after a partial apply` | 168 s | 155 s |

  Still owed: the measured full-suite "after" run, the one the 300 s
  ceiling and the re-split rule apply to.

  The `--rewrite-stale-at-write` block (433 s) is the one that must be split.
  - It has no hooks of its own, only helpers at its own level (`frozenDay`,
    `at`, `seedStale`, `detector`, `run20`, `applyDetector`, `staleRun`,
    `price`, about lines 2459–2582). These move to the fixtures module.
  - Parts 4–6 each wrap their tests in a `describe` with the same title, so
    every test's full name stays the same.

**2.2 The next three files: cut CPU only where the fixture dominates.**

These files are under the 300 s ceiling, so they are not split. The work here
saves CPU, which shortens the saturated window.

- **Measure the fixture in the file.**
  - The reporter can't do it: a test's `duration` includes its `beforeEach`.
  - Time each file's `beforeEach` body with a temporary timer, summed and
    logged in `afterAll`, and not committed.
  - A file qualifies when its `beforeEach` total is 50% or more of its
    `duration`.
- **`futures-bars-pglite` (151 s): one instance, truncated per test.**
  - Its `beforeEach` (about lines 147–153) builds a new PGlite and applies
    migrations 42, 193 and 204 for every test.
  - If it qualifies, build the instance once in `beforeAll` and run
    `TRUNCATE … RESTART IDENTITY` on its tables in `beforeEach`.
  - First check that no test changes the schema, adds a trigger, changes a
    session setting, or relies on anything else a truncate doesn't reset.
- **`thin-roots` (275 s) and `front-month` (122 s): likely no change.**
  - Both already share one instance and `reset()` it per test (about lines
    472–486 and 920–938).
  - A per-test `clone()` (`@electric-sql/pglite` 0.5.1) is a whole new backend
    (`dumpDataDir()` then `PGlite.create({ loadDataDir })`). It costs about as
    much as starting a fresh instance, so it's unlikely to beat a `reset()`.
  - Try it only if a measured `reset()` is well above one instance's startup,
    and adopt it only if one clone costs under 25% of a `reset()`.
  - If adopted, for each clone: re-apply session settings such as
    `SET TIME ZONE 'UTC'`, re-set `hooks.pg` and any captured ids, and close
    the clone in `afterEach`.
- **Out of scope:** the files under 100 s (`front-month-july`, `autovac`,
  `front-month-blank`).
- **As measured (2026-12-03, 08:53–09:03 CT).** Each file ran alone with
  coverage, under the gate lock, in a copy of the file with a `performance.now()`
  timer around its `beforeEach` body, summed and written out in `afterAll`
  (the copies were deleted, nothing of them is committed). `cpuBefore` was
  66% (futures-bars), 72% (thin-roots) and 76% (front-month), so the three are
  comparable. Test counts were unchanged: 53, 52 and 11, all passed.

  | File | `duration` alone | `beforeEach` total | Share | Qualifies (50%) |
  | --- | --- | --- | --- | --- |
  | `futures-bars-pglite` | 71.7 s | 70.0 s | 97.6% | yes |
  | `futures-derived-thin-roots-pglite` | 151.1 s | 45.7 s | 30.3% | no |
  | `futures-derived-front-month-pglite` | 64.9 s | 3.0 s | 4.6% | no |

  The baseline durations (151, 275 and 122 s) came from the saturated full run;
  alone, the files take about half as long. All three are far under the 300 s
  ceiling either way.

  - **`futures-bars-pglite`: the fixture dominates, but the change is not
    made.**
    - Of its 70.0 s `beforeEach`, `new PGlite()` becoming ready is 69.5 s (1.31 s
      per test) and migrations 42, 193 and 204 are 0.5 s (10 ms per test).
      `afterEach`'s `close()` is another 0.08 s. The test bodies are the other
      1.6 s.
    - The precondition check fails. Three tests change the schema, so a shared
      instance that `TRUNCATE` resets would break them or the tests after them:
      - `migration #204 › re-runs cleanly…` closes `pg.db` and builds its own
        `PGlite` at the pre-#204 state (migrations 42 and 193, one row), then
        applies #204 twice;
      - `fetchFuturesBars › a rejected SELECT propagates` runs
        `DROP TABLE futures_bars`;
      - `deleteFuturesBars › a rejected DELETE propagates` runs
        `DROP TABLE futures_bars`.
    - No test adds a trigger or changes a session setting, and nothing else
      depends on state a `TRUNCATE … RESTART IDENTITY` leaves behind.
    - So the file is unchanged, per the rule that a failed check stops the
      change rather than being worked around. **Open (owner):** if the saving is
      wanted, those three tests would need an instance of their own (the
      remaining 50 share one), which is a change to the file's structure. By
      the per-start figures it would cut the file to about 7–8 s alone (4 or 5
      instance starts at 1.31 s, plus 1.6 s of test bodies), a saving of about
      64 s of CPU. That figure is an estimate, not a measurement.
  - **`thin-roots`: no change.**
    - The 45.7 s is all `reset()`: 52 calls from `beforeEach`, 0.88 s each. 15
      more calls come from inside tests (13 call sites, mostly
      `reset({ leftBar: true })`), so 67 calls cost 57.2 s in all. A per-test
      clone of the default world removes none of those 15.
    - One `reset()` is below one fresh instance's startup, not well above it
      (probe, first test only, `cpuBefore` 70%): startup 1178, 1411, 1350 ms
      (mean 1313 ms); `reset()` 1112, 619, 1447 ms (mean 1059 ms; 879 ms over
      the whole suite).
    - A clone, for completeness: 455, 330, 638 ms (mean 474 ms), which is 54%
      of the suite-mean `reset()` against the 25% bar. Not adopted.
  - **`front-month`: no change.**
    - `reset()` is 2.97 s over 11 calls (0.27 s each; the first call alone is
      about 2 s in the probe run, and the other ten about 0.1 s each). The test
      bodies take the rest of the 64.9 s: 5.8 s per test on average (that
      figure includes each test's `beforeEach`), 9.5 s for the slowest.
    - Probe (first test only, `cpuBefore` 74%): startup 1111, 1793, 1443 ms
      (mean 1449 ms); `reset()` after the first call 77, 154, 70 ms (mean
      100 ms); clone 334, 738, 346 ms (mean 473 ms), about 4.7 times a
      `reset()` against the 25% bar. Not adopted.
    - The probe run's own test failed on an `hooks.calls` assertion, because the
      probe's extra `reset()` calls recorded reads there. A clean run of the
      same file passed 11 of 11, and its numbers are the ones above.

### Phase 3: per-file fixed costs (medium, mechanical)

1. **`src/__tests__/setup.ts` loads the DOM tooling only under jsdom.**
   - What moves: `@testing-library/jest-dom/vitest` and
     `@testing-library/react`'s `cleanup()` are imported with `await import()`
     inside `if (typeof window !== 'undefined')`. The `afterEach` calls
     `cleanup()` only there.
   - What doesn't: the database, store and network guards stay unconditional
     and unchanged.
   - Precondition: today no node-environment test file uses a jest-dom
     matcher, React or Testing Library (checked 2026-12-02). Re-check it
     before the change.
   - Types: `npm run type-check` must still see jest-dom's matcher types on
     `expect` in the jsdom files. If the dynamic import loses the type
     augmentation, add a type-only import (`import type {} from
     '@testing-library/jest-dom/vitest'`, or the package's types entry).
   - Tests: one node-environment file asserting a jest-dom matcher is absent
     from `expect`, and one jsdom file asserting it's present.
2. **The `node` environment for test files that don't use the DOM.**
   - Add `// @vitest-environment node` as the first line of:
     - the 26 `api/` and 4 `scripts/_lib/` test files that lack it (none uses
       the DOM; the project's test-master skill, `.claude/skills/test-master/`,
       already tells `api/` tests to carry it, and CLAUDE.md does not);
     - the `src/` files in `docs/tmp/test-speed/dom-free-candidates.txt` (80
       files with no `render`, `screen`, `document`, `window`, Testing
       Library, storage, `navigator`, `Blob`, observers or similar names).
       Keep the line only if the file passes under node; a file that fails
       keeps jsdom.
   - Passing isn't enough on its own. jsdom resolves packages with browser
     export conditions and node with server ones, so a dependency can load a
     different build. Node 24 also has globals jsdom lacks, such as
     `navigator.locks`. For each batch, the file's test count and the
     coverage of the modules it tests must match before and after the change.
   - Two of the four `scripts/_lib/` files are in the `spawn` project. The
     line applies there too.
   - **Guard:** a new `scripts/_lib/test-environment-lines.test.mjs` lists
     every test file under `api/` and `scripts/_lib/` and fails on one with no
     `@vitest-environment` comment before its first import. A new backend
     test then can't fall back to jsdom by omission.
     - The guard's own `// @vitest-environment node` goes on line 1.
     - None of its comments may contain the string `@vitest-environment`
       followed by a word: vitest takes the first match anywhere in a file as
       the environment name.
   - Commit in three batches, each run on its own files first:
     1. `api/` and `scripts/` (with the guard);
     2. `src/__tests__/utils`;
     3. the rest of `src/`.
3. Measure. Expected: summed environment time down by about 300 s (the 80
   candidates' baseline jsdom time was 299 s), plus the 30 backend files'
   103 s. Summed setup time down by most of the node files' 324 s.

### Phase 4: experiments, adopted only on measured gains (each small)

Each is tried, measured with the tools above, and either adopted with
before/after numbers in the commit message or dropped with the numbers
recorded here.

**Where experiments run.** An experiment that installs a package or writes a
cache under `node_modules` runs in a worktree with its own `npm ci`, not one
whose `node_modules` is a junction to the main checkout's. Through the
junction it would change the dependencies every junction worktree's gate runs
on. A fresh `npm ci` also starts with an empty results cache, so such a
worktree's first full run is a warm-up that isn't measured.

1. **`@sentry/node` in tests (416 s, 110 files).**
   - First find why those files load it.
   - Options: `vi.mock('../_lib/sentry.js')` in those files, or a light stub
     of `@sentry/node` in `setup.ts`.
   - Watch the five files that mock `@sentry/node` themselves, such as
     `api/__tests__/sentry.test.ts`, `sentry-envelope.test.ts` (wraps the real
     module with `importOriginal`), `gexbot-rate-limit.test.ts` and
     `uw-rate-limit-reporting.test.ts`. They must keep the module they get
     today. A file's own `vi.mock` overrides `setup.ts`'s, as `setup.ts`
     already relies on for Neon; check what `importOriginal` returns beside a
     setup-level stub.
2. **happy-dom instead of jsdom** for the jsdom files (1809 s of environment
   setup).
   - Adopt it per file or globally only if those files pass unchanged.
   - If adopted, `happy-dom` becomes a devDependency.
3. **`experimental.fsModuleCache`** (vitest 4.1: caches transformed modules on
   disk between runs).
   - Point `experimental.fsModuleCachePath` inside the worktree. Its default,
     `node_modules/.experimental-vitest-cache`, is shared through the
     junction.
   - Measure two consecutive runs. Adopt only if import time drops and nothing
     goes stale after a source edit.
4. **`main` project `maxWorkers`** on a busy box.
   - Compare the default (cores − 1 = 15) with 8 under similar `cpuBefore`.
   - Today's default doesn't look at load, so on a box already 69% busy it
     starts 15 workers on about 5 free cores.

## Files

| Phase | Files |
| --- | --- |
| 1 | `package.json`, `.gitignore`, `CLAUDE.md`, `docs/DEPLOYMENT.md` |
| 2.1 (history: all of its files were retired in `975b8042f`) | `scripts/_lib/futures-derived-recompute-pglite.test.ts` (removed); `scripts/_lib/futures-derived-recompute-pglite.part1.test.ts` to `partN` (new, N ≥ 4); `scripts/_lib/futures-derived-recompute.mocks.ts` and `scripts/_lib/futures-derived-recompute.fixtures.ts` (new); `tsconfig.scripts.json`; comment fixes in `scripts/_lib/futures-derived-front-month-pglite.test.ts` and `scripts/_lib/futures-derived-frozen-pglite.test.ts` |
| 2.2 (history: the two `futures-derived-*` files were retired in `975b8042f`) | `api/__tests__/futures-bars-pglite.test.ts` if it qualifies; `scripts/_lib/futures-derived-thin-roots-pglite.test.ts` and `scripts/_lib/futures-derived-front-month-pglite.test.ts` only if a clone qualifies; one per commit |
| 3 | `src/__tests__/setup.ts`, two new small setup tests, `scripts/_lib/test-environment-lines.test.mjs` (new), about 110 test files (one added line each) |
| 4 | per experiment; recorded here |

## Data dependencies

No tables, migrations, env vars or outside services. `happy-dom` becomes a
devDependency only if Phase 4.2 adopts it.

## Thresholds and constants

- **Per-file ceiling:** a `duration` (the reporter's tests plus hooks) of 300 s
  per `main`-project file in a measured run. Re-check after Phase 3: if
  the `main` project's CPU-bound span drops below 300 s, the ceiling follows it
  down.
- **Part sizing (Phase 2.1):** about 200 s of solo `duration` per part. A
  part over 300 s in the "after" run is split once more.
- **Wall-time target after Phases 2 and 3:** 600 s or less, measured against a
  `cpuBefore` near the baseline's 69%.
  - The tail work that moves into the saturated window may leave it at
    650–700 s. That would be a miss, not a blocker.
  - On a miss, record the numbers here and go on to Phase 4, starting with
    4.4 (workers).
- **`clone()`:** adopted only if one clone costs under 25% of the per-test
  fixture it replaces.
- **A fixture "dominates"** at 50% or more of its file's `duration`.
- **Unchanged:** `testTimeout` 15 s and `hookTimeout` 60 s (`vite.config.ts`).
  This spec makes tests faster rather than giving them more time.

## Open questions (defaults in bold)

1. The `spawn` project (27 files, run before `main`) takes about 2 minutes at
   the front of every run; its slowest files are
   `spec-review-check.cli.test.mjs` (116 s), `prune-worktrees.ledger.test.mjs`
   (85 s) and `review-gate.cli.test.mjs` (80 s). **Out of scope here; revisit
   after Phase 4.**

Resolved (owner, 2026-12-02):

- `test:coverage` (and `test:run`) stay outside the gate lock ("Why" above).
- The five-files-per-phase rule in the owner's global instructions is soft.
  Phase 2.1 (about 9 files, all needed for the split to work) ships as one
  commit; Phase 3.2 (about 110 files, one identical line each) ships in the
  three batches listed.

## Review status

Two adversarial reviews (2026-12-02), both settled in this text. Left
unverified, because each needs a test run:

- the recompute file's solo per-test times;
- the cost of `clone()` against `reset()` (measured 2026-12-03 for the two
  files in 2.2: a clone costs 54% of a `reset()` in thin-roots and 4.7 times
  one in front-month);
- whether the 80 `src/` candidates pass under node;
- the exact failure mode of the mock import cycle that Phase 2.1's
  two-module layout avoids;
- whether a dynamic jest-dom import keeps its matcher types;
- why the 110 files load `@sentry/node`, and whether happy-dom works with the
  suite.

Each is measured or checked in its phase before anything depends on it.
