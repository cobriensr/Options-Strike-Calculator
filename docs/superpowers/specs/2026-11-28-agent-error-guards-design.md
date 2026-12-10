# Agent-error guards (2026-11-28, revised 2026-12-10)

## Goal

Turn the agent-error classes found on 2026-11-28 into checks and short rules, so they stop depending on an agent remembering:

- production-writing scripts that nothing type-checks
- a replay template that dropped the detector's cooldown seed
- import cycles
- brief claims written from memory
- comments that say the code does something it doesn't

## Background

On 2026-11-28 the owner trialled graphify, a code knowledge graph. The trial was a blind head-to-head against grep on six real orientation misses, mined from session transcripts and owner memory.

- Grep was complete on 6 of 6 questions, at 8–21 tool calls each. The graph was complete on 4 of 6 and used 1.8× the calls. Graphify was not adopted.
- The past misses were not search failures. They were agents asserting what code does without opening it:
  - a brief said a function writes the DB when it doesn't;
  - a recommendation to refuse an endpoint's saves didn't list the endpoint's callers.
  Implementers and reviewers caught them, but late.
- The trial surfaced these concrete defects, each checked against the source:
  1. The original outage replays `scripts/replay-lottery-fires-2026-05-04.ts` and `-2026-05-20.ts` call `detectChainFires(ticks, oi, dte)` without the 4th argument `priorLastFireMs`.
     - That over-generated fires on those two days: 9,986 stored fires fell to 2,487 after repair, and 12,547 fell to 4,604. The repair ran on 2026-06-10 with the `-corrected` copies.
     - 24 other replay-duplicate days are still unrepaired (item 4.6 of `docs/superpowers/specs/2026-11-16-handoff-lottery-scoring-and-data-repairs.md`).
     - Making the argument required would not have caught it, because `tsconfig.scripts.json` deliberately leaves `replay-*` and other "throwaway" scripts out of the type-check.
  2. Dozens of unchecked non-test scripts under `scripts/` write production (Neon, R2 or Blob). Most are backfills, replays and repair CLIs, not the `_probe-*` and `analyze-*` throwaways that the exclusion's comment names.
  3. `api/` and `src/` (non-test) have four runtime import cycles. Each is benign today because every edge is used only inside function bodies.
     - auth: `api-helpers` → `auth-helpers` → `guest-auth` → `api-helpers`
     - `src/utils/gex-target/index.ts` ↔ `select-target.ts`
     - `takeit-bundle-schema` ↔ `takeit-score`
     - the `db.ts` facade ↔ its four query modules
     Two more reported cycles (`forced-flow` ↔ `takeit-features` and `db-strike-formatters` ↔ `db-strike-helpers`) are type-only on one side, so they are erased at compile time.
  4. Comments in `useRangeAnalysis` and `useComputedSignals` say production RV uses a 5-day rolling window. No production caller passes `livePriorDays`, so production always takes the single-day `parkinsonRV` fallback.

Out of scope:

- **Consolidating the replays into one module.** The unbuilt plan `docs/superpowers/plans/2026-10-29-lottery-phase-b-e.md` already owns that: phase B5 is the shared core, E1 the replay writer and driver, E5 the deletion of the dated replays. This spec deletes only the two superseded 3-argument originals. `scripts/replay-lottery-fires-2026-06-10.ts` stays, because the pending 24-day re-replay (handoff item 4.6) names it as the template.
- **`ws_option_trades.canceled`.** It is always FALSE in live rows: 0 of 241,653 NVDA rows in the first hour of 2026-11-27. This is not an insert bug. UW's websocket sends no cancel field, which `docs/superpowers/specs/uw-api-ws-alignment-2026-10-23.md` already records. Whether to add a nightly correction from the tape is open question 4.
- **Python scripts under `scripts/`.** Type-checking doesn't apply to them.

## Phases

One implementer stream at a time, in the order P1 → P2 → P3a → P3b → P4 → P5a → P5b → P5c. Each phase passes `npm run review` and gets its own commit or commits. Review tiers (CLAUDE.md "The Loop"): P1 and P2 none, P4 and P5c light, P3a, P3b and P5b full, P5a full plus `security-reviewer`. The owner reads P3a, P5a and P5b before they land on `main` (CLAUDE.md "Owner reads").

### P1. Rules for claims, citations and comments (S)

`CLAUDE.md` was cut on 2026-12-10 to the rules nothing else enforces. Keep the new bullets as short as the ones around them.

The tracked file is `CLAUDE.md`. Its edits go in the repo commit.

1. In "Execution Mode", after the paragraph that starts "Implementer and reviewer briefs carry scope only", add two bullets:
   - A brief's load-bearing claim about current code cites the file and symbol read in this session, or is marked `unverified`. Load-bearing claims are things like what a function writes, who calls it, or that nothing else uses something. Why: in November two briefs stated what a function writes without opening it.
   - A negative claim, such as "nothing else posts to `/api/snapshot`", also names the search that backs it: the pattern and the folders searched. Why: a recommendation missed the endpoint's second caller.
2. In "Plan First", add one bullet to the list: specs and plans cite code by symbol (function, constant, table or file). A line number may sit next to the symbol, never alone. Why: line numbers drift as code moves.

The main session makes the local-only edits below, in `.claude/agents/` of the main checkout (worktrees don't have that folder), and commits them to the local `.claude` history (see `.claude/skills/agents-md`):

3. `.claude/agents/implementer.md`: a new section, "Claims in the brief".
   - Treat a claim about current code as a lead.
   - Before building on a claim that has no cited symbol, or that is marked `unverified`, read the code.
   - When a claim is wrong, follow the code, and list the claim under "Brief claims that were wrong" in the report.
4. `.claude/agents/verifier.md`, under "How to verify":
   - A negative claim counts as checked only when you ran the search yourself.
   - Name the pattern and the folders.
5. `.claude/agents/code-reviewer.md`, Step 2: a "Comments and copies" check.
   - When a comment in the touched code contradicts that code, that is a finding.
   - When a superseded copy of the code being fixed is left behind (a template or script that still has the bug), that is a finding.

Not versioned. These are owner memory edits, made in this session:

6. Extend the fix-now feedback note: a lying comment or a superseded buggy copy found during a change is fixed or deleted in the same change.
7. Add a feedback note saying memory and specs cite symbols, not bare line numbers.

No tests: these are text-only edits.

### P2. Correct the RV comments (S)

Files: `src/hooks/useRangeAnalysis.ts`, `src/hooks/useComputedSignals.ts` and `api/yesterday.ts`.

Fix every comment that says production uses the rolling estimate:

- the `livePriorDays` field comment in `RangeAnalysisInputs` (`useRangeAnalysis.ts`)
- the comment on the `rollingParkinsonRV` / `parkinsonRV` ternary (`useRangeAnalysis.ts`)
- the `livePriorDays` comment in `useComputedSignals.ts`
- the `priorDays` comment in `api/yesterday.ts`

The new text says three things:

- The rolling path runs only when `livePriorDays` holds two or more days.
- No production caller passes it today: the `useComputedSignals` call in `App.tsx` omits it.
- So production uses the single-day fallback.

Leave the `rvAnnualized` comment in `useComputedSignals.ts` ("yesterday's Parkinson RV") alone. It is correct.

These are comment-only edits with no behavior change, so no test is needed. Wiring `livePriorDays` up is an owner decision that this phase does not make.

### P3a. Make the detector seed required (S)

Files: `api/_lib/lottery-finder.ts`, `api/__tests__/lottery-finder.test.ts`, `api/_lib/silent-boom.ts` and `api/__tests__/silent-boom.test.ts`.

The steps below name `detectChainFires`, whose cooldown is 5 minutes. Do the same for `detectSilentBoomFires`, which has the same optional `priorLastFireMs`; its cron and all three replays already pass it. Its cooldown is 60 minutes (`cooldownBuckets` 12, one bucket 5 minutes), so its seed tests use 60 where step 1 says 5.

1. Tests first. Add direct unit tests of `detectChainFires`'s seed:
   - A `priorLastFireMs` less than 5 minutes before a trigger suppresses that fire.
   - A seed 5 or more minutes before it does not.
   - `null` behaves like no prior fire.
   Today the seed is tested only through the cron test.
2. In `detectChainFires`, change `priorLastFireMs: number | null = null` to `priorLastFireMs: number | null`. Update its doc comment, which calls the argument "(optional)". Update every existing 3-argument test call to pass `null` explicitly.
3. The live cron already passes `priorMs`, so it is unchanged.

Acceptance:

- `tsc -p tsconfig.api.json` fails on a 3-argument call. Show this once by mutation, then revert.
- The new seed tests fail when the cooldown seed is ignored. Mutation-check this.

### P3b. Delete the two superseded replay templates (S)

1. Delete `scripts/replay-lottery-fires-2026-05-04.ts` and `scripts/replay-lottery-fires-2026-05-20.ts`. Their `-corrected` copies replaced them on 2026-06-10.
2. Four live scripts mention the deleted files. Point each mention to the `-corrected` copy, or drop it:
   - `scripts/backfill-ws-option-trades-2026-05-20.py`
   - `scripts/replay-lottery-fires-2026-05-18.ts`
   - `scripts/replay-silent-boom-2026-05-20.ts`
   - `scripts/replay-silent-boom-2026-06-10.ts`
3. Leave `docs/superpowers/` specs and plans and `docs/tmp/` reports as they are. They are records.

Six files, so split it into two commits.

Acceptance:

- `rg "replay-lottery-fires-2026-05-(04|20)\.ts" scripts api src` finds nothing. A `-corrected` filename doesn't match.
- The gate is green.

### P4. A production-writing script must be type-checked or waived (M)

Files:

- `tsconfig.scripts.json`
- `scripts/_lib/unchecked-writers.test.mjs` (new): the scan and the guard
- `scripts/_lib/unchecked-writers-waivers.json` (new)
- `scripts/README.md`: describe the guard in "Adding a new script", and correct "When in doubt" step 3, which says `tsconfig.scripts.json` leaves one-off scripts out

1. **The scan.** Over non-test `scripts/**/*.{ts,mts,mjs}` files, a file is a *candidate* when any of these holds:
   - It matches a write signal: uppercase SQL `INSERT INTO`, `UPDATE … SET`, `DELETE FROM`, `TRUNCATE`, `ALTER TABLE` or `DROP TABLE`; `bulkUpsert` or `bulk_insert`. Match case-sensitively: lowercase "truncate" appears in prose and helper names.
   - It imports an S3 `PutObjectCommand` or `DeleteObjectCommand`, or an `@vercel/blob` `put` or `del`. Importing `@neondatabase/serverless` alone is not a signal, because read-only probes do that.
   - It imports from `api/` or `src/`.
   - It imports another candidate, transitively. This catches the thin CLI wrappers (`backfill-nope`, `backfill-etf-tide` and the like) whose writes live in a `scripts/_lib` helper.
   Test files are `*.test.*`, `test_*` and `__tests__/`. Skip them.
2. **The type-check list.** Add every `.ts`/`.mts` candidate that type-checks clean to `tsconfig.scripts.json` `include`.
   - Known clean today: `replay-lottery-fires-2026-05-04-corrected.ts`, `-2026-05-20-corrected.ts` and `-2026-06-10.ts`, the three `replay-silent-boom-*.ts`, `run-pending-migrations.mts`, and both `analyze-conviction-*.ts`.
   - Waive a `.ts`/`.mts` candidate only when it fails. The one known failure is `replay-lottery-fires-2026-05-18.ts`, whose `takeitRow` omits `spot_at_trigger`; its waiver names the plan's E1 as the replacement.
   - Rewrite the comment in `tsconfig.scripts.json` that says `replay-*` scripts are intentionally excluded.
3. **The guard** fails when:
   - (a) a `.ts`/`.mts` candidate is neither in the `tsconfig.scripts.json` program (a root file or a file a root imports, from `ts.createProgram(...).getSourceFiles()`, no type-check) nor waived.
   - (b) an `.mjs` candidate is not waived. No tsconfig checks `.mjs`.
   - (c) a waiver is stale: its file is gone, it is now covered, or it is no longer a candidate.
   - (d) a waiver's `reason` is shorter than 10 characters.
   The failure message names the file and says to add it to `tsconfig.scripts.json` or waive it with a reason.
4. **The waivers.** One entry per remaining candidate, each with a reason, such as "legacy .mjs backfill; port to TypeScript per owner preference 2026-11-13".
5. The test runs in the gate's `scripts tests` stage (`vitest.scripts.config.ts`).

Acceptance:

- A new uncovered `.ts` writer fails the guard. Show this by mutation: inject the file list, or use a scratch copy of the tree. No test may leave a file behind under `scripts/`.
- Removing a waiver for an `.mjs` writer fails the guard. So does a stale waiver.
- The scan and `createProgram` run in-process, in a `beforeAll` (threshold T1).

The scan will miss dynamic SQL and flag a write keyword in a comment. A false flag costs one waiver line.

### P5a. Break the auth cycle (S, security-sensitive)

Files: `api/_lib/guest-auth.ts`, `api/_lib/auth-helpers.ts` and `api/_lib/api-helpers.ts`.

This is a pure move with no logic change:

1. `guest-auth.ts` imports `checkBot`, `isOwner` and `parseCookies` from `./auth-helpers.js`, not from `./api-helpers.js`.
2. Move the `export { rejectIfNotOwnerOrGuest, guardOwnerOrGuestEndpoint, isOwnerOrGuest, isGuest } from './guest-auth.js'` block from `auth-helpers.ts` to `api-helpers.ts`, as a named list. The public surface of `api-helpers.ts` stays the same.
3. `auth-helpers.ts` no longer imports `guest-auth.ts`.

Repointing only the import is not enough: it leaves an `auth-helpers` ↔ `guest-auth` 2-cycle.

Review: `security-reviewer` plus `code-reviewer`. Tests that mock `api-helpers` but load the real `guest-auth` are the risk: they would now get the real `isOwner` and `checkBot`. The gate's full vitest run detects that. Any test it breaks is fixed by mocking `auth-helpers` in that test, never by changing auth logic.

### P5b. Break the other cycles (S)

Files:

- `src/utils/gex-target/select-target.ts`: import the 7 scorers from `./scorers.js` and `assignTier` / `assignWallSide` from `./tiers.js`, not from the barrel `./index.js`. It is in `API_COMPILED_SRC`, so the `.js` extensions stay.
- `api/_lib/takeit-bundle-schema.ts` and `api/_lib/takeit-score.ts`: move the `BundleSchemaError` class into `takeit-bundle-schema.ts`. `takeit-score.ts` imports it and re-exports it, so existing importers and `instanceof` checks see the same class.
- `api/_lib/db-migrations.ts`: change `import { getDb }` to `import type { getDb }`. It is used only as `typeof getDb`.

The `db.ts` facade group is left as it is (open question 1) and baselined in P5c.

### P5c. Fail on a new import cycle (S)

Files:

- `scripts/_lib/value-imports.mjs` (new): the import walker, moved out of `scripts/_lib/eslint-api-src-scope.test.mjs`
- `scripts/_lib/eslint-api-src-scope.test.mjs`: uses the shared walker
- `scripts/_lib/import-cycles.test.mjs` (new)

Why not the ESLint rule `import-x/no-cycle`: it adds 31–39 s to a 164 s lint, and the gate's `eslint . --cache --cache-strategy content` caches each file on its own content. A cross-file rule under that cache can stay red after a fix in another file, or miss a new cycle until CI's cold cache finds it. An uncached test has neither problem, adds no gate stage, and needs no new dependency.

1. **The walker.** Move `relativeValueImports` and `resolveRelative` to `value-imports.mjs` and import them in both tests. Extend `resolveRelative` to strip a `.tsx` suffix and to try `x/index.tsx`. Today it can't see the component folders whose entry is `index.tsx`, such as `FuturesPanel.tsx` importing `'.'`, so a cycle through one would pass unseen.
2. **The check.** Build the runtime import graph of non-test `api/**/*.ts` and `src/**/*.{ts,tsx}` (static value imports, `export … from` re-exports and literal `import()`). Fail on a relative specifier that resolves to no file, unless it names a JSON or CSS asset. Find the strongly connected components. Fail on every component with more than one file, or a file that imports itself, unless it is baselined. The message lists the members and one cycle path.
3. **The baseline.** One entry, with a reason that points here: `db.ts`, `db-snapshots.ts`, `db-analyses.ts`, `db-flow.ts` and `db-positions.ts` in `api/_lib/`. A component matches a baseline entry only when its member set is exactly that set. A baseline entry that no longer matches any component fails too.
4. **Fixture tests**, in a temp directory, never under `api/` or `src/`:
   - two modules importing each other through `.js` specifiers report a cycle
   - the same pair with one side `import type` does not
   - a component importing its own folder's `index.tsx` through `'.'` reports
   - a 3-file cycle through a barrel's `export *` reports
   - an unresolvable relative import fails, and a JSON one does not
   - a cycle through a literal `import()` reports
   - a baseline entry that matches nothing fails

Acceptance:

- The repo check passes after P5a and P5b, with only the `db` baseline. Restoring any one cycle (say P5a's import) makes it fail. Mutation-check one.
- Threshold T1 applies.

## Files by phase

| Phase | Files |
|---|---|
| P1 | `CLAUDE.md`; local: `.claude/agents/implementer.md`, `verifier.md`, `code-reviewer.md`; memory notes |
| P2 | `src/hooks/useRangeAnalysis.ts`, `src/hooks/useComputedSignals.ts`, `api/yesterday.ts` |
| P3a | `api/_lib/lottery-finder.ts`, `api/_lib/silent-boom.ts`, and their tests in `api/__tests__/` |
| P3b | delete 2 replay scripts; 4 scripts' comments (2 commits) |
| P4 | `tsconfig.scripts.json`, `scripts/_lib/unchecked-writers.test.mjs`, `scripts/_lib/unchecked-writers-waivers.json`, `scripts/README.md` |
| P5a | `api/_lib/guest-auth.ts`, `api/_lib/auth-helpers.ts`, `api/_lib/api-helpers.ts` |
| P5b | `src/utils/gex-target/select-target.ts`, `api/_lib/takeit-bundle-schema.ts`, `api/_lib/takeit-score.ts`, `api/_lib/db-migrations.ts` |
| P5c | `scripts/_lib/value-imports.mjs`, `scripts/_lib/eslint-api-src-scope.test.mjs`, `scripts/_lib/import-cycles.test.mjs` |

## Data dependencies

None. No migrations, env vars, tables or external APIs. No production data is read or written. The only production read was the bounded `ws_option_trades` count above, made during scoping.

## Open questions

Each question has a default, and work proceeds on the default unless the owner overrides it.

1. **The `db.ts` facade cycle.** Default: baseline the five files (P5c step 3) and leave the structure alone. The alternative is to extract `getDb` and `withDbRetry` into a leaf module that `db.ts` re-exports, re-pointing the `db.js` mocks of the tests that load a real sibling under that mock. That is its own task.
2. **The auth cycle.** Default: fix it as in P5a, with no logic change and a security review. The alternative is to baseline it like the `db` group.
3. **The `.mjs` production writers (owner).** Default: waive them with reasons in P4 and leave them as they are. That waives 56 `.mjs` candidates (`scripts/_lib/unchecked-writers-waivers.json` has 57 entries: these 56 and one `.ts`). Of the 56, 40 are candidates on their own text (34 by a write keyword, 6 only by a value import from `api/` or `src/`) and 16 only by importing another candidate. Under the default, P4 mostly stops *new* unchecked writers. The alternatives are porting them to TypeScript (the owner's 2026-11-13 preference, but separate, larger work) or `// @ts-check` with `checkJs` as a lighter step.
4. **Cancel awareness for live `ws_option_trades`.** Default: no change. Cancels are about 1e-5 of prints, and the tape-based outcome columns already use the tape's flags. The alternative is a nightly step that sets `canceled = TRUE` on the two retained sessions from the tape's canceled ids. That would not help live detection.
5. **Replay consolidation.** Default: it stays with plan 2026-10-29, phases B5, E1 and E5. This spec doesn't build it.

## Thresholds and constants

- **T1, test runtime.** The P5c graph build and the P4 scan and `createProgram` run in a `beforeAll` with a 300 s timeout; the test bodies only assert. They take about 1 s idle, but commit `8e3e8c13b` measured the same kind of work going from 0.6 s to 19 s in a loaded gate, past the scripts config's 15 s `testTimeout`.
- **Waiver reasons** are at least 10 characters.
- **The cooldowns under test** are the detectors' existing ones: 5 minutes for `detectChainFires` (`LOTTERY_SPEC_V4.cooldownMin`) and 60 minutes for `detectSilentBoomFires` (`cooldownBuckets` 12 of 5 minutes each). The seed tests use them and don't redefine them.
