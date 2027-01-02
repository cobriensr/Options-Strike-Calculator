# Review Chain Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a review call is shown every entry and midday analysis saved for its date up to its own entry time (at most 12), oldest first, under its own heading, so it can grade each stage.

**Architecture:** `getPreviousRecommendation` (`api/_lib/db-analyses.ts`) keeps its one SELECT. Its per-row text moves into `formatPreviousRow`, which adds a save label and a `Time rules:` line for a review. `pickPreviousRow` becomes `pickPreviousRows`, which returns the review's ordered, capped list. `buildAnalysisContext` (`api/_lib/analyze-context.ts`) prints a review's list or the browser's copy under new headings and logs a review of a past date. A midday call's read, text and heading stay byte-identical.

**Tech stack:** TypeScript, Vitest 4 (node environment), pglite for the real-SQL test, pino logger.

**Spec:** `docs/superpowers/specs/2027-01-01-review-chain-design.md` (approved by the owner 2027-01-01). Rule numbers (1–11) below are the spec's.

**Branch:** `fix/review-chain`, cut from `origin/main` now, in `F:/dev/strike-calculator/.worktrees/review-chain`. **Build now, rebase later (owner, 2027-01-01):** the spec said to build after the analyze repair ships. The owner chose to build tonight on a held branch, then rebase onto the shipped repair, folding its Task 5 edit into the moved text (Task 4), before anything pushes.

**Owner read (spec, open question 4):** Tasks 1 and 2 stop for the owner's read before anything pushes (Reviews, after Task 3).

## Global Constraints

- Push only after the whole analyze repair is on `origin/main` and this branch is rebased onto it (Task 4): the repair's Task 5 changes `getPreviousRecommendation`'s Entry 1 and Hedge lines, which `formatPreviousRow` moves.
- A midday call's output is byte-identical to today's for the same rows: same row picked, same text, no save label, no `Time rules:` line, same heading and the STRIKE OVERRIDE paragraph.
- The SELECT, `PREVIOUS_REC_ROW_LIMIT` (50) and its warning don't change.
- Cap: `PREVIOUS_REC_MAX_CALLS = 12`.
- Save label: `saved <h:mm AM|PM> CT`, or `saved <YYYY-MM-DD> <h:mm AM|PM> CT` when the save's CT date isn't D. The time comes from `Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' })`; the date from `getCTDateStr` (`src/utils/timezone.ts`).
- Heading with a label: `=== Previous ${MODE} Analysis (${entry_time}, ${label}) ===`.
- Slot lines, verbatim (spec rule 11):
  - `The answer's one entry slot grades your first entry call; say in whatMissed if a later one was wrong.`
  - `The answer's one midday slot grades your last midday call; say in whatMissed if an earlier one was wrong.`
- Closing line when calls are left out: `(${n} earlier calls left out: more than 12 qualified.)`, with `call` for `n === 1` (plan's call; the spec gives only the plural).
- Review headings, verbatim: the two blocks under "The review's headings" in the spec.
- Log messages (plan's names): `previous recommendation list hit its call cap` (warn), `review read cut calls after its entry time` (warn), `review list spans more than one save date` (warn), `review of a past date` (info).
- Test data is made up. Nothing is copied from `docs/tmp/analyze-repair-2027-01-01/rows.json`, which is real trading data.
- `.js` extensions on relative imports in `api/`. No test touches a real database.

## Review Focus

Inputs the spec implies but its test list doesn't name, each pinned by a test in the task named:

1. **Entry times in ET and across noon.** `'11:15 AM ET'` is 10:15 CT, and `'12:05 PM CT'` comes after `'9:05 AM CT'`. Expected: the list orders by the parsed time, never by the text. (Task 1)
2. **A narrow no-break space in the formatted time.** Newer ICU builds put U+202F (or U+00A0) between the minutes and `AM`. Expected: the label always has a plain space, so the heading matches the spec's examples byte for byte. (Task 1)
3. **An empty, `null` or missing `timeRules`.** The repair turns a missing required string into `''`. Expected: no `Time rules:` line, and no `null` or `undefined` printed. (Task 1)
4. **`created_at` as a `Date` beside a string.** The driver can hand back either. Expected: the review's order and its labels are the same either way. (Task 1)
5. **A review sent at 11:30 PM CT on its own date.** The ET date is already the next day. Expected: no `review of a past date` line, because the check uses the CT date. On the export, the CT rule logs exactly the 32 replays. An ET rule would also log one live review (run 2027-01-01, 20:55 CT). (Task 2)

## Files

| File                                       | Task | Responsibility                                                                                |
| ------------------------------------------ | ---- | --------------------------------------------------------------------------------------------- |
| `api/_lib/db-analyses.ts`                  | 1    | `formatPreviousRow`, `saveLabel`, `pickPreviousRows`, the cap, slot lines, the three warnings |
| `api/__tests__/db-analyses.test.ts`        | 1    | the list, label, time rules, cap, slot lines, warnings; three changed tests                   |
| `api/__tests__/db.test.ts`                 | 1    | "queries review mode with midday preference"                                                  |
| `api/__tests__/db-analyses-pglite.test.ts` | 1    | the review's list on real `created_at` values                                                 |
| `api/_lib/analyze-context.ts`              | 2    | the review's two headings, the past-date info line                                            |
| `api/__tests__/analyze-context.test.ts`    | 2    | the headings, the copy's heading, the info line; three changed tests                          |
| `api/__tests__/analyze.test.ts`            | 2    | two changed tests                                                                             |
| `docs/FEATURES.md`, `docs/AI_SYSTEMS.md`   | 3    | the docs                                                                                      |

---

### Task 0: Start the branch

No code.

- [ ] **Step 1:** This plan is on `origin/main` (the controller pushes it before the build). In `.worktrees/review-chain`: `git fetch origin && git switch -c fix/review-chain origin/main`.
- [ ] **Step 2:** Step 0 rule (`~/.claude/CLAUDE.md`): `db-analyses.ts` is over 300 lines. If it has dead exports, imports or debug logs, remove them in a separate commit first. If it has none, say so in the Task 1 report.

### Task 1: The review's list (spec Phase 1a) — owner read

**Files:**

- Modify: `api/_lib/db-analyses.ts` (`getPreviousRecommendation`, `pickPreviousRow`)
- Test: `api/__tests__/db-analyses.test.ts`, `api/__tests__/db.test.ts`, `api/__tests__/db-analyses-pglite.test.ts`

**Interfaces:**

- Produces (module-private in `db-analyses.ts`):
  - `formatPreviousRow(row: PreviousRecRow, labelDate?: string): string`
  - `saveLabel(createdAt: string | Date, labelDate: string): string`
  - `pickPreviousRows(rows: PreviousRecRow[], date: string, currentMode: 'midday' | 'review', asOf: string | undefined): { picked: PreviousRecRow[]; leftOut: number; cutByTime: number }`
  - `const PREVIOUS_REC_MAX_CALLS = 12`, beside `PREVIOUS_REC_ROW_LIMIT`, with a comment of the same kind: a bound on the text, not a tuning knob; no date held more than 9 entry and midday rows (checked 2027-01-01).
- `getPreviousRecommendation(date, currentMode, asOf?)` keeps its signature and its `null` for an empty result. Task 2 consumes its output unchanged.

- [ ] **Step 1: Pin today's midday text.** Before changing any code, add a test that feeds `getPreviousRecommendation(DATE, 'midday', asOf)` one made-up row, with every section filled: reasoning, structure rationale, all four management fields (`timeRules` included), `entryPlan` with `entry1`–`entry3`, four observations and both strike notes. Give the row a non-null `hedge` column, and give `entry1` a non-null `delta` and a non-zero `sizePercent`. The repair's Task 5 changes the text only when one of those is missing, so this snapshot must still pass after Task 4's rebase. Assert the output with `toMatchInlineSnapshot()`, run it, and let Vitest write the snapshot against today's code. Run `npx prettier --write` on the test file. Don't edit the snapshot after this step.

- [ ] **Step 2: Write the failing tests.** In `db-analyses.test.ts`, in the "only what came earlier in the day" `describe`, add a `headings(rows, entryTime?)` helper that returns every `=== … ===` line of a review's output, and a `structures(…)` helper that returns every `Structure:` value, in order. All rows are made up. New tests:
  - **Order:** a review at `'3:00 PM CT'` gets `[entry 9:05 AM CT, midday 11:15 AM ET, midday 10:30 AM CT, midday 12:05 PM CT]` in that order from rows passed newest save first. 11:15 AM ET is 10:15 CT, so it comes before 10:30 AM CT. Review Focus 1.
  - **Same-time saves:** two middays at `'10:30 AM CT'` saved at 15:35Z and 15:40Z both show, the older first, with labels `saved 10:35 AM CT` and `saved 10:40 AM CT` (June, CDT). One `created_at` is a `Date` and the other a string; swapping which is which gives the same output. Review Focus 4.
  - **Same minute:** an entry and a midday at `'10:30 AM CT'` print the entry first, whatever their save order.
  - **The bound:** a midday at `'3:05 PM CT'` is left out of a `'3:00 PM CT'` review, and one at `'3:00 PM CT'` is shown. The existing "a review call reads a midday" stays as it is.
  - **No `asOf`:** a review with no entry time gets every row whose time parses, in rule 3's order. A row at `'11:30'` is left out.
  - **Dated label:** on `DATE = '2026-06-08'`, a row saved `'2026-06-20T06:26:00Z'` gets `saved 2026-06-20 1:26 AM CT`. A row saved `'2026-06-09T04:30:00Z'` (11:30 PM CDT on the 8th) gets `saved 11:30 PM CT`, with no date.
  - **DST:** on `'2026-03-09'` a row saved `'2026-03-09T14:40:00Z'` labels `saved 9:40 AM CT` (CDT). On `'2026-11-02'`, `'2026-11-02T15:40:00Z'` labels `saved 9:40 AM CT` (CST).
  - **Plain space:** with `vi.spyOn(Intl.DateTimeFormat.prototype, 'format', 'get').mockReturnValue(() => '9:40\u202fAM')`, the heading's label reads `saved 9:40 AM CT` with a plain space. `format` is a getter on the prototype, read at call time, so this reaches the module-level formatter. A plain `vi.spyOn(…, 'format')` throws "incompatible receiver" (probe, Vitest 4, 2027-01-01). Restore the spy after the test. (This machine's ICU already prints a plain space, so a test without the spy would pass with or without the replace.) Review Focus 2.
  - **Time rules:** a review's block for a row with `managementRules.timeRules: 'Close by 1:30 PM CT'` has the line `Time rules: Close by 1:30 PM CT` after the last ` -` stop line and before `Flow reversal signal:`. With `timeRules` as `''`, `null` or absent, there's no `Time rules:` line and no `null` or `undefined` in the output. Review Focus 3.
  - **Cap:** 14 qualifying calls (2 entries, then 12 middays) print 12 blocks. The two oldest middays are left out, the first entry and the last midday stay, and the last line is `(2 earlier calls left out: more than 12 qualified.)`. `logger.warn` gets `({ date: DATE, shown: 12, leftOut: 2 }, 'previous recommendation list hit its call cap')`. With 13 entries and 1 midday, the 12 kept hold the first entry and the midday. 13 calls print `(1 earlier call left out: more than 12 qualified.)`.
  - **Slot lines:** both lines, in the Global Constraints order, then a blank line, then the first block, when the list holds an entry and a midday. Only the entry line when it holds no midday, and only the midday line when it holds no entry. None on a midday call.
  - **Rule 10:** a `'12:00 PM CT'` review with a `'9:05 AM CT'` entry and a `'1:00 PM CT'` midday stored gets `logger.warn` with `({ date: DATE, asOf, cut: 1 }, 'review read cut calls after its entry time')`, and its output doesn't contain `1:00 PM`. With only the `'1:00 PM CT'` midday stored, the read returns `null` and still logs the same warning: that's the past-date case rule 10 is for. A midday call cut the same way logs no new warning. A review with nothing cut logs none.
  - **Runs:** a review list with saves on two CT dates gets `logger.warn({ date: DATE, saveDates: 2 }, 'review list spans more than one save date')`. A list from one date logs nothing.

  Changed in `db-analyses.test.ts`:
  - "a review call reads the newest midday, else the newest entry" becomes "a review call with no entry time lists every call, oldest entry time first". It asserts the full `structures` order.
  - "prefers a bounded midday in review mode, else an entry" becomes "a review lists the bounded entry and midday in entry-time order". It asserts `structures` is `['midday-1000', 'entry-1100']` and keeps its midday-call assertion. Its `onlyLaterMidday` case asserts `['entry-0905']`.
  - "handles an already-parsed full_response object (review)": its `entry_time` becomes `'12:00 PM CT'`, and it expects `=== Previous MIDDAY Analysis (12:00 PM CT, saved 12:00 PM CT) ===`.

  `db.test.ts`, "queries review mode with midday preference": its row gets `entry_time: '11:30 AM CT'`, a second row is added (an entry at `'9:05 AM CT'`, saved earlier), and it asserts both headings in entry order. Rename it "queries review mode and lists every call in order".

  `db-analyses-pglite.test.ts`:
  - "a review at 3:00 PM reads the 1:00 PM midday" becomes "a review at 3:00 PM reads the entry and every midday up to 3:00 PM, in order". It reads every `Structure:` line: `['entry-0905', 'midday-1030-older', 'midday-1030-newer', 'midday-1105', 'midday-1300']`.
  - New: "a review labels each call with its real saved time". Over the seeded rows, the headings carry `saved 3:00 PM CT` through `saved 3:04 PM CT`.

- [ ] **Step 3:** Run `npx vitest run api/__tests__/db-analyses.test.ts api/__tests__/db.test.ts api/__tests__/db-analyses-pglite.test.ts`. Expected: the tests that assert something new FAIL, and Step 1's snapshot passes. The ones that assert an absence already pass: no slot lines on a midday call, no new warning on a cut midday call, no runs warning for one date.

- [ ] **Step 4: Implement.**
  - `formatPreviousRow`: the current per-row text, moved. With `labelDate` it adds the label to the heading and the `Time rules:` line (only when `typeof mgmt.timeRules === 'string' && mgmt.timeRules !== ''`). Without it the text is exactly today's.
  - `saveLabel`: a module-level `Intl.DateTimeFormat` with the options in Global Constraints. Replace `/[\u202f\u00a0]/g` with `' '`. Prefix the date when `getCTDateStr(new Date(createdAt)) !== labelDate`.
  - `pickPreviousRows`, midday: `{ picked: today's one row or [], leftOut: 0, cutByTime: 0 }`, by today's rule unchanged.
  - `pickPreviousRows`, review: keep entry and midday rows whose `rowEntryMs` isn't `null`. With `asOf`, drop those with `entryMs > cutoffMs`, and count the dropped ones as `cutByTime`. Sort by `entryMs` ascending, then `entry` before `midday`, then saved ms ascending. Over the cap, mark the first entry and the last midday as kept. Remove unkept middays from the oldest, then unkept entries from the oldest, until 12 remain. `leftOut` is the number removed.
  - `getPreviousRecommendation`: for a review, the output parts are the slot lines (joined by `\n`, present only for a kind the list holds), each block from `formatPreviousRow(row, date)`, and the closing line when `leftOut > 0`. Join the parts with `\n\n`. Log the cap warning when `leftOut > 0`, rule 10's when `cutByTime > 0`, and the runs warning when the picked rows' distinct `getCTDateStr` save dates number more than 1. Log them before the empty-list check, so a review whose bound cut every row still logs rule 10's warning. A midday prints `formatPreviousRow(row)`. An empty `picked` returns `null`.
  - Update the JSDoc of both functions to say what they return now.

- [ ] **Step 5:** Re-run Step 3's command. Expected: PASS, the snapshot unchanged.
- [ ] **Step 6:** `npm run review`. Expected: green. Commit `fix(analyze): Show a review every call of its day, oldest first`. Footer: `Spec: docs/superpowers/specs/2027-01-01-review-chain-design.md (Phase 1a)`. Hold: don't push.

### Task 2: The review's headings and the past-date line (spec Phase 1b) — owner read

**Files:**

- Modify: `api/_lib/analyze-context.ts` (`buildAnalysisContext`)
- Test: `api/__tests__/analyze-context.test.ts`, `api/__tests__/analyze.test.ts`

**Interfaces:**

- Consumes: Task 1's `getPreviousRecommendation` output, as an opaque string.
- Produces: `previousSection(mode: string, text: string, fromCopy: boolean): string`, module-private in `analyze-context.ts`. For a midday it returns today's section exactly: leading `\n`, the heading, IMPORTANT, STRIKE OVERRIDE, a blank line, the text, trailing `\n`. For a review it returns the list heading block or the copy heading block from the spec, then a blank line, then the text, with the same leading and trailing newline.

- [ ] **Step 1: Write the failing tests.** In `analyze-context.test.ts`, "buildAnalysisContext: previous recommendation", add `mockLogger.info.mockReset()` to its `beforeEach`: every review test there uses a 2026 date on a 2027 clock, so each one logs `review of a past date`, and `vi.restoreAllMocks()` doesn't clear a `vi.fn()`'s calls. Add `REVIEW_LIST = '## Your Calls For This Date (oldest first)'` and `REVIEW_COPY = '## Your Last Analysis In This Tab (the saved calls could not be read)'`. New:
  - "a review prints its calls under its own heading": with `lookup` resolving `'LIST TEXT'` on a review, the text contains `REVIEW_LIST`, the spec's grading line, its positions line and `'LIST TEXT'`. It contains none of `BLOCK`, `Be consistent with this analysis` or `STRIKE OVERRIDE`. The same setup in midday mode contains `BLOCK` and `STRIKE OVERRIDE`, and neither review heading.
  - "logs a review of a past date": use `vi.useFakeTimers({ toFake: ['Date'] })` and `vi.setSystemTime(new Date('2026-04-13T15:00:00Z'))`, then `vi.useRealTimers()` in `afterEach`. A review of `DATE` gets `mockLogger.info` with `({ date: DATE, entryTime: ENTRY_TIME, asOf: AS_OF, sentAt: '2026-04-13T15:00:00.000Z' }, 'review of a past date')`. A review of `'2026-04-13'`, and a midday of `DATE`, get no such call.
  - "does not log a review sent late on its own CT date": the system time is `2026-04-11T04:30:00Z` (11:30 PM CDT on the 10th, already the 11th in ET), and a review of `DATE` logs no `review of a past date`. Review Focus 5.

  Changed:
  - "uses the browser copy on a live %s call whose read fails, and reports the failure": the review case expects `REVIEW_COPY` and the browser copy, and not `BLOCK`. The midday case is unchanged.
  - "ignores the browser copy on a live %s call whose read finds nothing" and "makes no read for a %s backtest with %s": each also asserts `not.toContain(REVIEW_LIST)` and `not.toContain(REVIEW_COPY)`.
  - `analyze.test.ts`, "includes review mode text and, when the read fails, the browser copy in context": also expects `'## Your Last Analysis In This Tab'`.
  - `analyze.test.ts`, "leaves the browser copy out when the server finds no previous recommendation": also asserts `not.toContain('## Your Calls For This Date')` and `not.toContain('## Your Last Analysis In This Tab')`.

- [ ] **Step 2:** Run `npx vitest run api/__tests__/analyze-context.test.ts api/__tests__/analyze.test.ts`. Expected: the tests that assert something new FAIL. The ones that assert an absence, such as "does not log a review sent late on its own CT date", already pass.
- [ ] **Step 3: Implement.**
  - The call site sets `previousFromCopy = true` only where it assigns the browser's copy. The template replaces its inline section with `${previousContext ? previousSection(mode, previousContext, previousFromCopy) : ''}`.
  - After `asOf` is computed, when `mode === 'review' && analysisDate < getCTDateStr(new Date())`, it calls `logger.info({ date: analysisDate, entryTime: context.entryTime ?? null, asOf: asOf ?? null, sentAt: new Date().toISOString() }, 'review of a past date')`. Both dates are `YYYY-MM-DD`, so the string compare is a date compare.
- [ ] **Step 4:** Re-run Step 2's command. Expected: PASS.
- [ ] **Step 5:** `npm run review`. Expected: green. Commit `fix(analyze): Give a review's calls their own heading, and log a past-date review`. Footer: `Spec: docs/superpowers/specs/2027-01-01-review-chain-design.md (Phase 1b)`. Hold.

### Task 3: The docs (spec Phase 2)

**Files:** `docs/FEATURES.md`, `docs/AI_SYSTEMS.md`

- [ ] **Step 1:** `FEATURES.md`, the "Previous recommendation" line: a midday reads the latest earlier run, and a review reads every entry and midday of the day up to its entry time, oldest first, at most 12. The rest of the line stays.
- [ ] **Step 2:** `AI_SYSTEMS.md`, "Known gaps", the browser-copy bullet: add one sentence saying a review shows the copy under its own heading, as the tab's last analysis.
- [ ] **Step 3:** Commit `docs(analyze): Say a review sees every call of its day`. No gate needed (docs only).

### Task 4: Rebase onto the shipped repair

Runs once the whole analyze repair is on `origin/main`.

- [ ] **Step 1:** `git fetch origin`. Confirm both the repair's Task 5 commit (`Keep the previous recommendation readable when a figure is missing`) and its Task 11 commit are in `git log origin/main`. If either is missing, wait: the repair pushes as one branch.
- [ ] **Step 2:** `git rebase origin/main`. The expected conflict is in `getPreviousRecommendation`, where Task 5 edited the Entry 1 and Hedge lines that Task 1 moved into `formatPreviousRow`. Keep Task 1's structure and apply Task 5's two edits inside `formatPreviousRow`. Also take Task 5's tests as they are. Step 1's snapshot must pass unchanged.
- [ ] **Step 3:** Update `docs/tmp/review-chain-2027-01-01/measure.ts` (main checkout, untracked) so its `formatRow` copies Task 5's Entry 1 line. Its Hedge line stays approximate: the export has no `hedge` column. Re-run it from the main checkout (`npx tsx docs/tmp/review-chain-2027-01-01/measure.ts`). The calls shown, their order and their headings must match the spec's Measurements; only the sizes may move. If a number in the spec changes, record it there with Edit (a status edit).
- [ ] **Step 4:** `npm run review`. Expected: green. A scoped Strict re-review of the rebase's resolution follows. If `db-analyses.ts` changed after the owner's yes, the owner is asked again with the rebase's diff only.

## Reviews and shipping

- **After Task 1 and after Task 2:** the Strict tier. `code-reviewer` on Sonnet, repeated until it passes, plus the `analyze-prompt-reviewer` agent, which also weighs the two review headings.
- **After Task 3:** `npm run review` on the branch; Astra on the committed diff (`node .claude/scripts/astra-review.mjs diff`), once; one `verifier` labels its claims; fix the real ones.
- **The probe** (spec, Reviews): a `verifier` runs it in a fresh `mktemp -d`. It `vi.mock`s the worktree's `api/_lib/db.js` by absolute path, with `getDb` as the stub and `withDbRetry` running its function once. It checks every review's headings against `measure-out.json`. It runs after Task 3, and again after Task 4 with Task 4's re-run.
- **Owner read:** one message with what the code does today and after, one example (the 04-20 review, described in words), what goes wrong if it's mistaken, the diff of `db-analyses.ts` and `analyze-context.ts`, and any rulings that changed the design. It can come before Task 4. Hold on `fix/review-chain` until the owner says yes.
- **Push:** only after Task 4, the owner's yes, and a green `npm run review` on a branch rebased on `origin/main`. Then `git push origin HEAD:main`. Vercel deploys. No Railway watch path is touched.
