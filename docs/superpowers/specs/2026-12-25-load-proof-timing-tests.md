# Three tests that a busy machine fails

**Status:** approved 2026-12-25 ~17:00 CT (owner: these three tests only). Owner decision 2026-12-25 16:35 CT: fix these three tests before the small-lane plan's Task 2 (`docs/superpowers/plans/2026-12-25-gate-small-lane.md`).

**Goal:** three scripts tests stop failing because the machine is busy, and each still fails on the bug it was written to catch.

## Why

On 2026-12-25, two full `npm run review` runs in `.worktrees/gate-small-lane` failed on tests that the diff under review didn't touch. The machine was busy at the time: a game took about 2.6 cores, and five VS Code TypeScript servers took about one core each. Every full gate is red until these tests pass, and each red run costs about 30 minutes.

| Test                                                                           | Limit                     | Idle        | Busy, 12-25                                    | With the bug it catches |
| ------------------------------------------------------------------------------ | ------------------------- | ----------- | ---------------------------------------------- | ----------------------- |
| `scripts/_lib/index-candle-h2.test.ts`, `h2Days` scale test                    | `SCALE_LIMIT_MS` 1 000 ms | ~70 ms      | 1 063 ms, 1 481 ms                             | 18.7 s (`f148d330a`)    |
| `scripts/_lib/index-candle-classify.test.ts`, the real-size dry run            | `SCALE_LIMIT_MS` 8 000 ms | ~1.4 s      | 10 454 ms                                      | ~12 s (its doc comment) |
| `scripts/_lib/flow-sign-repair-cli.test.ts`, 'is a dry run with only --until…' | `testTimeout` 15 s        | (not timed) | timed out; the next test then read `undefined` | n/a                     |

When load slows a test as much as its bug does, no limit can separate the two. The classify test is in that position: busy, the code takes 10.5 s, and with the bug it takes about 12 s. Two of the fixes below therefore assert on something load can't change. The third moves a one-time cost out of the test's own timeout.

## Approaches considered

1. **Raise each limit.** This is one line per test. It fails for classify, where there's no gap between load and the bug, and it leaves the other two depending on how busy the machine is.
2. **Assert on what the code does, not how long it takes** (the pick). The planner's plan, the rows it reads, and the number of queries sent don't change with load. This costs a few more test lines.
3. **Time the run against a baseline measured in the same test.** A burst of load between the two measurements still breaks it. Rejected.

## Design

### 1. `index-candle-h2`: check the type the ids are compared as

**What it guards.** `h2Days` (`scripts/_lib/index-candle-h2.ts`) filters with `NOT (id = ANY(${ids}::int[]))`. Postgres hashes an `= ANY(array)` test only when both sides share a hash function. When the int4 `id` was compared with a `bigint[]`, every row was checked against every one of the 137,330 manifest ids (`f148d330a`). The planner input is the thing to pin. `EXPLAIN` has no "hashed" marker for array tests (investigator's reading of the Postgres source, unverified), so the check is the array type.

- **New test.** Beside the scale test, put a recorder around the test's `sql`. It records the text and params of each query `h2Days` sends and passes it through. The precedent is `intercept` in `api/__tests__/fire-flow-repair-pglite.test.ts`.
  - Run `h2Days` over a manifest of about 20 ids. That is enough to make the array eligible for hashing, while keeping the plan short: at full size, `EXPLAIN` prints all 137k ids.
  - `EXPLAIN (COSTS OFF)` the recorded query with its params.
  - Assert that the filter compares `id` with an array of `id`'s own type. Read that type from the catalog (`format_type` of `index_candles_1m.id`, as `pg_attribute` holds it), so a later move to bigint doesn't turn the check upside down.
  - Assert that the plan has no `bigint[]` against an `integer` `id`.
  - Before pinning the assertion's pattern, print one plan and read the real spelling: `<> ALL ('{…}'::integer[])` is expected, but nobody has seen it yet.
- **The scale test stays as a backstop, with a new limit:** `SCALE_LIMIT_MS = INDEX_DB_ATTEMPT_TIMEOUT_MS / 2` (5 000 ms; the constant is in `api/_lib/index-candles-write.ts`).
  - It still covers slowness that a plan can't see: reading and parsing the manifests, sending a 137k-element parameter, and the `readSpots` loop.
  - It would take a 70× slowdown to break it, against the 21× seen on 12-25. The bug form, at 18.7 s, still fails it 3.7× over.
  - Rewrite its doc comment to say what the plan test now guards and what this limit is for.
- **Proof it bites.** Change `::int[]` to `::bigint[]` in `h2Days` and run only the new test, with `-t`: it fails. Don't run the scale test under that change, because it burns about 19 s of CPU. Then revert the change with Edit.

### 2. `index-candle-classify`: check the plan and the rows read

**What it guards.** `readNullRows` (`scripts/_lib/index-candle-classify.ts`), which `runDay` calls once per day, must use the unique key `index_candles_1m_symbol_date_timestamp_key` on (symbol, date, timestamp), migration #112. The test applies only migrations 52, 54, 112, 113, 114 and 216, so the primary key and that unique key are the table's only indexes. The read loses the key on a cast or function on a column (`date::text = …`), on a dropped `symbol =` or `date =`, or on a dropped constraint. Any of those makes it read the whole table for each day: about 12 s.

- **The same real-size test, with new assertions in place of `expect(elapsedMs).toBeLessThan(SCALE_LIMIT_MS)`:**
  - A recorder around `sql` captures the day reads. Match them on `source IS NULL` and `ORDER BY timestamp`, as the file's other tests do, which keeps `classifyDays`' read out. Assert that exactly `DAYS` were sent. That count also fails on a read sent once per row, or on a recorder that captured nothing.
  - Run `EXPLAIN (ANALYZE, FORMAT JSON)` on one captured read, with its params, at full scale. Assert all three:
    - some node has `Index Name` `index_candles_1m_symbol_date_timestamp_key`. That node is an Index Scan or Index Only Scan, or, in a bitmap plan, the Bitmap Index Scan under a Bitmap Heap Scan. In JSON, a Bitmap Index Scan carries `Index Name` but no `Relation Name`, so find this node by its index name, not its relation. `scripts/_lib/fire-flow-correction-pglite.test.ts` handles both shapes;
    - no node in the plan is a Seq Scan on `index_candles_1m`;
    - the node that carries `Relation Name` `index_candles_1m` (the Index Scan, or the Bitmap Heap Scan) has `Actual Rows` plus `Rows Removed by Filter` at most 400. One day holds 390 rows, and the whole table holds 137,280.
  - **Read the manifests once.** Count the manifest reads through the file's existing `node:fs/promises` mock (the `readdir` and `readFile` calls `insertedIdsOf` makes). Assert that the dry run reads the manifest folder once and each manifest once. This covers the one slowness outside SQL that the timing used to catch and the plan can't see: the 137k-id manifest parsed again for every day.
  - Delete `SCALE_LIMIT_MS`, its doc comment and the `elapsedMs` timing. The test's 300 s timeout stays as the backstop against a hang. What the deletion gives up: a slowdown in the JS that neither the read count nor the manifest count sees, such as a quadratic loop over one day's rows. That is accepted. At this test's size, load and the bug can't be told apart by time anyway.
- **Planner choice.** The fixture has no statistics. If the plan you print first is not an index scan with the code as it stands, run `ANALYZE index_candles_1m` after the insert and before the run, and say so in a comment. Never add `SET enable_seqscan = off`: that would hide the very regression the test is there to catch.
- **Proof it bites.** Make each change below in `readNullRows` or the fixture, run only this test, watch it fail, and revert with Edit:
  1. `date = ${date}::date` becomes `date::text = ${date}`;
  2. `ALTER TABLE index_candles_1m DROP CONSTRAINT index_candles_1m_symbol_date_timestamp_key` before the run;
  3. build the manifest id set inside the per-day loop rather than once. That means a one-line move in `runClassify`, or wherever `insertedIdsOf` is called. The manifest count fails.

  Each change returns the right rows, so it gets past the existing assertions to the new ones. A change that runs the slow form costs about 12 s of CPU, so run each one once. Don't try dropping `AND date = …`. Each day's read would then return the whole table, `canonicalMinute` would throw on the first row from another day, and the existing `expect(out.exitCode).toBe(0)` would fail before any new assertion ran. It would also cost minutes of CPU, the reviewer's estimate.

### 3. `flow-sign-repair-cli`: warm the import before the tests

**What happened.** The file spawns nothing. `runCli` does `vi.resetModules()` and then `import('../repair-flow-sign.js')`, in-process. The first import transforms the CLI's module graph, which `scripts/_lib/cli-warm-import.ts` documents at 1.2–1.8 s idle and 15–19 s busy. The first test paid that inside its 15 s `testTimeout` (`vitest.scripts.config.ts`). Vitest gave up on it without stopping its body. A plausible reading of the code, unverified: that body later set and then cleared the shared `process.exitCode`, which is how the next test read `undefined`.

- **Warm the import in `beforeAll`, with a 120 s timeout, using `warmCliImport`.** That is the convention four CLI test files already follow (`fire-flow-correction-cli`, `lottery-v2-rescore-cli`, `market-internals-backfill-cli` and `strike-exposure-backfill-cli`).
- **Extend `warmCliImport`** (`scripts/_lib/cli-warm-import.ts`). Today it waits for `process.exit`, but `repair-flow-sign.ts` only sets `process.exitCode`. The helper should also finish once the script has set `process.exitCode`, and it should put `process.exitCode` back as it found it in its `finally`.
  - The four callers stay as they are, and their tests stay green. They only call `process.exit`.
  - The helper's doc comment says which kind of script it now handles.
  - Check first what `repair-flow-sign.ts` does on `--help`. The reviewer read that it returns before `config()`. It must set `process.exitCode` before it reads an env file or touches a database. If it doesn't, stop and report.
  - **A direct test, `scripts/_lib/cli-warm-import.test.ts`.** In `flow-sign-repair-cli`, `runCli` clears `exitCode` when it starts, so that file can't see the new path. Two cases:
    - an `importCli` that sets `process.exitCode = 3` a tick after it resolves. The helper resolves, and `process.exitCode` afterwards is what it was before;
    - an `importCli` that calls `process.exit`, the existing path. The helper resolves, and `process.exit` is restored.
- **`runCli` stays as it is,** `vi.waitFor` included. It already reads `process.exitCode` after its wait, clears it and returns it. The warm import is the fix: the first test no longer times out, so no late body is left running to touch the shared value.
- **The 10-import ceiling.** The file's comment says Node warns about a listener leak past 10 fresh imports in one file. The file makes exactly 10 today: nine tests, with 'forwards --date, …' calling `runCli` twice. The warm import would be the 11th, so fold one test to keep the count at 10:
  - add `--allow-night` to 'restores from a backup…', and assert `allowNight: true` there;
  - drop 'forwards --allow-night to an undo…'.

  The two `--apply --plan PLAN_FILE` tests can't be merged instead, because they need different `runRepair` results.

- **Evidence without synthetic load.** Run the file once with `--reporter=json`. vitest's JSON reporter times tests but not hooks. Report:
  - each test's duration. The first test should now take about as long as the others, far under 15 s;
  - the gap from the run's start to the file's first test, as an upper bound on the `beforeAll`.

## Files

- `scripts/_lib/index-candle-h2.test.ts`
- `scripts/_lib/index-candle-classify.test.ts`
- `scripts/_lib/flow-sign-repair-cli.test.ts`
- `scripts/_lib/cli-warm-import.ts`
- `scripts/_lib/cli-warm-import.test.ts` (new)

No production code changes. The bug forms above are made only for a moment, to watch a test fail, and are reverted before the commit.

## Constraints

- No synthetic CPU load, ever (CLAUDE.md, CPU load). The evidence is the reporter's durations, the plans and the counts.
- No test seam that exists only for these tests (R3). The recorders wrap the `sql` that each test already passes in.
- The gate for this change is `npm run review`, which should plan `scripts`. It runs these tests along with every other scripts test.
- Review tier: Light. Every file is test code. `cli-warm-import.ts` imports `vitest`, and only `*.test.ts` files import it. It has no test filename, but it is a test helper, not product code.

## Open questions, with default picks

1. **The h2 backstop limit.** Default: 5 s, half the 10 s cap, which still fails the 18.7 s bug form. The alternative is to drop the timing, as classify does. That would lose the cover for the non-SQL slowness that only the timing catches.
2. **If pglite's plan for the classify read is a seq scan even with `ANALYZE`,** the check can't pass with the code as it stands. Default: stop and report with the printed plan. Don't fall back to a time limit.

## Found along the way

- `api/__tests__/fire-flow-repair-pglite.test.ts` and `scripts/_lib/fire-flow-correction-pglite.test.ts` already capture queries and `EXPLAIN` them on pglite. That is the pattern to reuse.
- Other CLI tests that import their CLI fresh, without `warmCliImport`, may carry the same 15 s risk under load. 24 files under `scripts/_lib` call `vi.resetModules`, and only 4 use `warmCliImport` (reviewer's count). Only `flow-sign-repair-cli` failed on 12-25. Scope is the owner's call: see "Review status".

## Review status

- **Review 1** (spec-reviewer, opus, 2026-12-25): revise, with no blocker. The author settled:
  - §3: `runCli` stays as it is. The 10-import count is exactly 10, and a named fold keeps it there.
  - §3: the JSON reporter doesn't time hooks.
  - §3: a direct test for the extended helper.
  - §2: the proof step that drops `date =` is gone, and a manifest-count case replaces it.
  - §2: the bitmap-plan node shape.
  - §2: the manifest read count, and what deleting the timing gives up.
  - The review tier.
- **Owner finding, decided 2026-12-25:** these three tests only. The other CLI tests that import fresh without `warmCliImport` are listed in the implementer's report, and each gets the same warm-up if it ever flakes.
