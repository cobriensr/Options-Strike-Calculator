# Repair tools: one copy of the file, database and date safety helpers

**Goal:** the production repair tools in `scripts/_lib/` share one copy of their file-safety, database-identity and date-checking helpers instead of six near-identical copies, so a fix to one reaches all.

Status: shipped, 2026-12-14 (see the As-built note below). Queued during flow-sign Phase 2 (`docs/superpowers/specs/2026-12-14-flow-sign-readers.md`). Its review found the night-window constants duplicated, and these helpers are the same kind of copy. Two adversarial reviews.

- The first raised six author findings, settled here: the acceptance search, `tsconfig.scripts.json`, call-site paths, `vix3m-backfill`'s `checkDate` tests, the import lists, and the identical per-type helpers.
- The second raised five author findings, also settled:
  - the absolute-path tests moved from the CLI tests, which mock the library, to the PGlite suites;
  - 2b split into three commits;
  - `--source`;
  - `late-snapshot-picks`' backup folder;
  - how Phase 1 tests a relative folder.
- One owner finding is now Q3.

> **As built, 2026-12-14.** All phases shipped. Phase 1 is `d2d4b961f` and 2a is `2ac2e3c1c`. 2b is `651b0ff01` (the shared `exitCodeOfUndo` takes a list of any element), `0e7e0dd02` (2b-1), `c953c9c5d` (2b-2) and `b49479330` (2b-3), with one test tightened after review in `2071b6069`. The final whole-branch review led to follow-up commits: `coversManyDates` shared (Decision 3), guard tests for the two tools that keep their own `exitCodeOfUndo`, a relative-path test for `vix3m-backfill`, the printed `--undo-file` path quoted in every tool, and `stale-opening-range`'s test-only `databaseOf` re-export removed. Q1–Q3 took their defaults. Code review corrected two claims here: `stale-opening-range`'s `scopeLabel` is identical and is now shared, and `snapshot-price-context.ts` has a ninth, differing `exitCodeOfUndo` that stays (Decision 2).

## Background

Six repair libraries follow one template, `scripts/_lib/options-volume-repair.ts`: a dry run writes a plan file, `--apply --plan F` re-plans and writes only if the plan still holds, and `--undo-file F` restores a backup. Each carries its own copy of these helpers:

| Helper | What it does | Copies |
| --- | --- | --- |
| `writeNewFile(dir, prefix, scope, payload, now)` | Writes a plan or backup JSON with `wx` (never overwrites) and `flush`, and returns the path | `cone-levels-repair`, `flow-sign-repair`, `late-snapshot-picks`, `morning-features-repair`, `options-volume-repair`, `stale-opening-range` |
| `readFileAs(file, schema, what)` | Reads one back through a Zod schema, or says the file is not one this script wrote | the same six |
| `requireSameDatabase(file, recorded)` | Refuses a file written for another database than `DATABASE_URL` names, before any connection | the same six |
| `requireUsableDatabase()` | Refuses a run when `DATABASE_URL` names no usable database | the same six |
| `checkDate(flag, value)` | Validates a `--date`-style argument as a real `YYYY-MM-DD` | the six, plus `vix3m-backfill` |
| `IsoDate` (regex) and `DateText` (Zod string) | The date pattern | `IsoDate` in 6 files; `DateText` in 6 |

`vix3m-backfill.ts` and `cone-breach-rebuild.ts` already import `writeNewFile`, `readFileAs`, `requireSameDatabase` and `requireUsableDatabase` from `cone-levels-repair.ts`, which exports them. They also import:

- `cone-breach-rebuild.ts`: `checkDate`, `scopeLabel` and `coversManyDates`;
- `vix3m-backfill.ts`: `DateText`.

`vix3m-backfill.test.ts` imports `checkDate` from `./vix3m-backfill.js` and tests it directly.

`scripts/_lib/snapshot-price-context.ts` has a `const IsoDate` too, but it is a Zod schema used by that module's own row schemas, not this regex. It is not one of these copies, and it stays as it is.

### How the copies differ (checked 2026-12-14 by diffing the function bodies)

- **`cone-levels-repair` is the newest.** Its `writeNewFile`, `readFileAs` and `requireSameDatabase` pass the path through `resolve()`, so every message and the returned path are absolute ("a file that can be opened from anywhere, whatever the working directory was"). The other five print the path as given, usually relative.
- `stale-opening-range`'s `requireSameDatabase` has two extra comment lines. No behavior change.
- `cone-levels-repair`, `vix3m-backfill` and `cone-breach-rebuild` also `resolve()` the user-given `--plan` and `--undo-file` paths where they use them: the "covers more than one date" and "A fresh plan is not the plan in" messages and the returned `planFile`. The five 2b tools print those as typed, and `late-snapshot-picks` builds the `findUnfinished` paths with `join(dir, name)`.
- `late-snapshot-picks`'s `checkDate` uses a regex literal where the others use `IsoDate`. Same pattern.
- `vix3m-backfill`'s `checkDate` tests `value === undefined` where the others test `value == null`. The parameter is `string | undefined`, so the two agree.
- Every other copy of each helper is byte-identical (md5 of the extracted body). All six `DateText` lines are identical.

## Decisions

1. **The newest copy wins, and every path a tool prints or returns is absolute.** The shared helpers are `cone-levels-repair`'s, with absolute paths.
   - The five 2b tools also resolve their own call sites the way `cone-levels-repair` does, so no tool mixes relative and absolute forms in one run. They resolve:
     - the `--plan` and `--undo-file` paths where they are used in messages and in the returned `planFile` / `undoFile`;
     - in `options-volume-repair`, the `--source` path too: it shares the "is not the source … was made from" message with the plan path, and `readSource` errors print it;
     - in `late-snapshot-picks`, `opts.backupDir`, once at the top of `runRepair`, so `findUnfinished`'s file names and `unfinishedMessage`'s folder agree.
   - The files written are the same files in the same folders. Only the printed and returned form of their names changes.
2. **Two homes, no new framework.**
   - `requireSameDatabase` and `requireUsableDatabase` move to `scripts/_lib/db-host.ts`, beside the `databaseOf` and `NO_DATABASE` they wrap.
   - `writeNewFile`, `readFileAs`, `checkDate` and `DateText` go to a new `scripts/_lib/repair-files.ts`, which exports them. `IsoDate` is used only inside `checkDate`, so it stays private to that module.
   - So do `exitCodeOfUndo` and `scopeLabel` (Q3), typed by the fields they read rather than by any tool's `UndoResult` or `Scope`. TypeScript matches by shape, so each tool's own type still fits.
     - `exitCodeOfUndo` is byte-identical in six libraries: `cone-levels-repair`, `flow-sign-repair`, `morning-features-repair`, `options-volume-repair`, `vix3m-backfill`, `cone-breach-rebuild`.
     - `scopeLabel` is identical in four (`cone-levels-repair`, `flow-sign-repair`, `morning-features-repair`, `options-volume-repair`), and `cone-breach-rebuild` imports `cone-levels`' copy.
     - The copies that differ (`exitCodeOfUndo` in `late-snapshot-picks` and `stale-opening-range`; `scopeLabel` in `late-snapshot-picks` and `vix3m-backfill`) stay in their tools. This spec first listed `stale-opening-range`'s `scopeLabel` as differing too. Its body is identical, so Task B moved it to the shared copy.
     - `flow-sign-repair`'s `changedSince` is a list of `{ table, date }` rows, not date strings. So the shared `exitCodeOfUndo` takes `changedSince: readonly unknown[]`: it reads only `.length`. Task B widened it in a commit of its own, ahead of 2b-1.
     - `snapshot-price-context.ts`, not one of the eight libraries, has its own `exitCodeOfUndo` too: `apply && restored < rows`, with no `changedSince`. It differs, so it stays. (Found at Task A's code review.)
3. **Per-tool logic stays per tool.** The tools also share names like `runUndo`, `comparePlan`, `PlanSchema`, `formatReport`, `parseArgs` and `USAGE`, but those differ by tool (each plans different columns). A shared plan/apply/undo framework is out of scope. This spec first left out `coversManyDates` too, on the claim that its copies differ by tool. The final review found the rule identical in five libraries (`cone-levels-repair`, `options-volume-repair` and `morning-features-repair` byte for byte; `stale-opening-range` behind a `{ scope }` wrapper; `flow-sign-repair` as `!isSingleDate(scope)`), so it is shared too. `vix3m-backfill`'s (`date === null`) and `late-snapshot-picks`' `checkApplyScope` differ and stay.
4. **No re-export shim.** `cone-levels-repair.ts` stops exporting the moved helpers. `vix3m-backfill.ts` and `cone-breach-rebuild.ts` import them from their new homes.

## Phases

### Phase 1: the shared module and its tests (one commit)

Files:

- New `scripts/_lib/repair-files.ts`: `writeNewFile`, `readFileAs`, `checkDate`, `DateText`, `exitCodeOfUndo` and `scopeLabel` (exported) and `IsoDate` (private), copied from `cone-levels-repair.ts` with their doc comments.
- `scripts/_lib/db-host.ts`: gains `requireSameDatabase` and `requireUsableDatabase`.
- New `scripts/_lib/repair-files.test.ts`, and `scripts/_lib/db-host.test.ts` (exists).
- `tsconfig.scripts.json`: add `scripts/_lib/repair-files.ts` and `scripts/_lib/repair-files.test.ts` to its explicit `include` list. It lists single files, so without this neither is type-checked: vitest doesn't type-check, and ESLint here isn't type-aware.

Tests, written first:

- `writeNewFile`:
  - creates a missing folder;
  - returns an absolute path for a relative `dir`. Use `vi.spyOn(process, 'cwd').mockReturnValue(<a temp folder>)`, as `cone-levels-repair-pglite.test.ts` does, so nothing lands in the repo;
  - names the file `<prefix>-<scope>-<ISO time with ':' as '-'>.json`;
  - refuses an existing file with "Refusing to overwrite", leaving the file's content untouched;
  - rethrows any other error: a `scope` holding a path separator into a folder that doesn't exist makes `writeFileSync` fail with ENOENT, not EEXIST.
- `readFileAs`:
  - parses a valid file;
  - on bad JSON or a schema miss, throws naming the absolute path and `what`, with the cause attached.
- `requireSameDatabase`: refuses `NO_DATABASE`; refuses a mismatch; passes on a match. Each message names the absolute path and never the name derived from `DATABASE_URL`.
- `requireUsableDatabase`: refuses a missing or unparseable `DATABASE_URL`, and passes on a usable one.
- `checkDate` table:
  - a missing value;
  - a value starting with `--`;
  - `2026-02-30`;
  - `2026-2-01`;
  - `2026-12-11`, which passes.
- `exitCodeOfUndo` and `scopeLabel`: the input/output cases their `cone-levels-repair` tests cover today, moved or copied here.

The tests use temporary folders and set `process.env.DATABASE_URL` per test, restoring it afterward. No test connects to a database.

### Phase 2: the tools use the shared copies

One commit per group, each with the gate green:

- **2a:** the libraries that already have absolute paths, so there is no output change:
  - `cone-levels-repair.ts` deletes its copies (and stops exporting them) and imports the shared ones;
  - `vix3m-backfill.ts` and `cone-breach-rebuild.ts` import every moved name from its new home. Each deletes its own copies of the moved helpers: `checkDate` and `exitCodeOfUndo` in `vix3m-backfill.ts`, and `exitCodeOfUndo` in `cone-breach-rebuild.ts`;
  - `vix3m-backfill.test.ts`: its direct `checkDate` cases move to `repair-files.test.ts`, with any case Phase 1 lacks added there. Its `parseArgs` tests stay;
  - any other of their tests that import a moved name.
- **2b**, three commits: one tool at a time never mixes path forms inside a tool. In each tool:
  - the lib deletes its copies of the shared helpers, imports them, and resolves its call sites as Decision 1 says;
  - the test that runs the real library gains an absolute-path test. That is its PGlite suite, not its CLI test, which mocks `runRepair` and `runUndo`. The test follows `cone-levels-repair-pglite.test.ts`'s pattern: spy on `process.cwd`, run a dry run with a relative `--backup-dir`, then `--apply --plan` with a relative plan path on a plan that has gone stale, and assert that every path in the result and the messages is absolute;
  - any of its tests whose expected text holds a relative path also change (likely none: they use absolute `mkdtemp` folders and unanchored message patterns).

  The commits:
  - **2b-1:** `flow-sign-repair.ts` + `flow-sign-repair-pglite.test.ts`, and `options-volume-repair.ts` + `options-volume-repair-pglite.test.ts`. Its absolute-path test also covers `--source`.
  - **2b-2:** `morning-features-repair.ts` + `morning-features-repair-pglite.test.ts`, and `stale-opening-range.ts` + `stale-opening-range-pglite.test.ts`.
  - **2b-3:** `late-snapshot-picks.ts` + `late-snapshot-picks.test.ts` (its PGlite tests live there). Its absolute-path test also covers the unfinished-backup refusal, folder and file names both.

Each lib otherwise keeps its own call sites, arguments and messages.

Checks for the implementer:

- Before deleting a copy, confirm it matches the shared one apart from the differences listed above. Report any other difference instead of deleting it.
- Confirm no tool writes a path returned by `writeNewFile` into a plan or backup payload. If one does, the payload would change; stop and report.

## Acceptance

- Each helper's name is defined once under `scripts/`: `rg -n "function (writeNewFile|readFileAs|requireSameDatabase|requireUsableDatabase|checkDate)\b" scripts/` finds one definition each. `coversManyDates` is defined in `repair-files.ts` and only otherwise in `vix3m-backfill.ts`, whose rule differs. `exitCodeOfUndo` and `scopeLabel` are defined in `repair-files.ts` and, for the differing copies Decision 2 lists, only in those tools (`snapshot-price-context.ts`'s `exitCodeOfUndo` among them). Under the eight libraries and `repair-files.ts`, `rg -n "const (IsoDate|DateText)\b"` finds only the two in `repair-files.ts`. `snapshot-price-context.ts`'s unrelated Zod `IsoDate` is not in that search.
- Every existing suite of the eight libraries passes: unit, `*-pglite`, `*-cli`. The only test edits are:
  - imports of moved names;
  - the `checkDate` cases moved out of `vix3m-backfill.test.ts`;
  - path-format expectations.
- Each 2b tool's absolute-path test (Phase 2b) passes.
- `npm run review` is green, and `npm run test:scripts` passes.

Review tier: Full (`scripts/`). Not an owner read: no login or tokens, migrations or trade math.

## Open questions (defaults in bold)

- Q1: absolute paths in everything the five 2b tools print or return. **Adopt them, at the helpers and at the call sites** (Decision 1). The alternative keeps relative paths and drops `resolve()` from the shared copy and from the three tools that have it.
- Q2: where the date helpers live. **`repair-files.ts`**; `checkDate` is used only by these CLIs.
- Q3: share `exitCodeOfUndo` and `scopeLabel` too. **Yes, the identical copies** (Decision 2), so the Goal's "a fix to one reaches all" holds for the undo exit status. The alternative leaves them per tool, with the note that some copies are identical.

## Out of scope

- A shared plan/apply/undo/report framework (Decision 3).
- The night-window guard, which already has one copy (`NIGHT_START_HOUR_CT` / `NIGHT_END_HOUR_CT` in `api/_lib/futures-night.ts`).
- Repair tools under `scripts/` that don't define these helpers.
