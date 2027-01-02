# Analyze Response Repair Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** when the model's answer fails `analysisResponseSchema`, keep every valid field, replace the rest with values every reader takes, and tell the owner which fields were replaced, so no answer, live or stored, can crash the Chart Analysis card or hide a date in Analysis History.

**Architecture:** one pure module, `api/_lib/validation/analysis-repair.ts`, walks the strict schema at run time and applies the spec's nine rules. `api/analyze.ts` calls it on the save path when the strict parse fails, and `api/analyses.ts` calls it on the history read for a stored row that fails. The card and the previous-recommendation text learn to show the `null`s it produces, history parses row by row, and two inner error boundaries keep a future render bug to one answer's view.

**Tech stack:** TypeScript, Zod 4.6.7 (public accessors `.type`, `.unwrap()`, `.shape`, `.element`, `.options`, checked by probe on 2027-01-01), React 19, Vitest 4 with jsdom and Testing Library.

**Spec:** `docs/superpowers/specs/2026-12-31-analyze-response-repair-design.md` (approved; the owner said on 2027-01-01: no fourth review, go on to the plan). Rule numbers (1–9), "listed", "replaced", `saveable` and answers A–D below are the spec's.

**Branch:** `docs/analyze-response-guard` in `F:/dev/strike-calculator/.worktrees/analyze-response-guard`, rebased on `origin/main` at `1e84b4e56`. The previous-recommendation branch the spec waited for is on `main` (`f3c1b2d71..6a90477c0`), so the build is unblocked.

**Owner reads (CLAUDE.md, "Owner reads"; spec answer C):** Tasks 1, 2, 5, 6 and 10. They touch no migration and no login or token file. They fall under trade math by the owner's answer C: they decide which delta, size, hedge and exit text the card shows and what is saved. Each gets a Strict review on Sonnet, repeated until it passes, then one Astra run on the committed diff, then the owner's read of `analysis-repair.ts`, `saveAnalysis`, `getPreviousRecommendation`, `extractLabelsForDate`, `buildPreviousRecommendation` and the `analyze.ts` changes, with one malformed answer and what it becomes. Everything stays on this branch until the owner says yes. Tasks 3, 4, 7, 8, 9 and 11 get the Full tier with `code-reviewer`. Task 5 also gets the `analyze-prompt-reviewer` agent, because its text reaches the prompt outside the cached block.

**Deploys:** every task deploys Vercel. None touches a Railway watch path: `nightly/Dockerfile` copies `nightly/src/` and no file from `api/` or the root `src/` (read 2027-01-01).

## Order, and one change from the spec's

Tasks run in number order, one implementer at a time:

| Task | Spec phase | What                                                       | Owner read |
| ---- | ---------- | ---------------------------------------------------------- | ---------- |
| 0    | 0          | Confirm the data checks below before the build             | no code    |
| 1    | 0a         | The columns round a fractional delta                       | yes        |
| 2    | 0b         | An exhausted save raises a Sentry issue                    | yes        |
| 3    | 1a         | Card types take the `null`s; grade, confidence, direction  | no         |
| 4    | 1b         | Card shows a `null` hedge recommendation and entry figures | no         |
| 5    | 1c         | Previous-recommendation text takes the `null`s             | yes        |
| 6    | 2 (part)   | `repairAnalysis`, its fixture table and tests; run 2       | yes        |
| 7    | 3c         | History takes the repair's values and drops one bad row    | no         |
| 8    | 3a         | The history read repairs a stored row that fails           | no         |
| 9    | 3b         | The card notes a repaired or unsaved answer                | no         |
| 10   | 2 (part)   | The live path repairs, unwraps, skips an unsaveable save   | yes        |
| 11   | 4          | Each analysis view has its own boundary                    | no         |

**Change from the spec:** the spec ships Phase 2 before Phase 3. Its reason for putting Phase 1 first ("Phase 1 makes every reader take the `null`s the repair produces, so it ships before Phase 2 can send one") applies to the history schema too: `analysisResultSchema` in `src/components/ChartAnalysis/analyses-schema.ts` rejects `review.wasCorrect: null`, a `null` `hedge.recommendation` and a `null` `directionalOpportunity.direction` today. A live answer repaired and saved under Phase 2 before Phase 3c ships would hide its date in history. So the spec's Phase 2 splits: Task 6 builds the module with no caller, and Task 10 wires it into `api/analyze.ts` after the history tasks (7–9). Task 7's contract test needs Task 6's fixture table, which is why Task 6 stays early.

## Where the spec no longer matches the code

Read on this branch, 2027-01-01:

1. **The straddle-cone line is in `AnalysisResults.tsx`, not `SummaryCard.tsx`.** Spec Phase 1b puts "a `null` straddle-cone bound shows —" under `SummaryCard.tsx`. `SummaryCard` has no straddle cone; the line is in the "Strike Placement Guidance" `Collapsible` of `AnalysisResults` (`Straddle cone: {…straddleCone.lower} – {…upper}`). Task 4 changes it there.
2. **History shows one run at a time, rendered by `AnalysisHistoryPicker.tsx`.** Spec Phase 4 puts the boundary in `AnalysisHistory.tsx`, "around each history item's expanded view … the other items still render". `AnalysisHistory` renders only `<AnalysisHistoryPicker>`, which renders `{selectedAnalysis && !loading && <AnalysisHistoryItem analysis={selectedAnalysis} />}` for the one selected run. Task 11 puts the boundary there, keyed by `selectedAnalysis.id`: the picker's date, time, mode and run controls stay, and picking another run clears it.
3. **Phase 0's table says "15 named `chartConfidence` keys" and lists 17.** The untracked `docs/tmp/analyze-repair-2027-01-01/tally.md` (main checkout) has 17 missing-key rows (its rows 1–6 and 10–20). The count is a typo; no rule depends on it.
4. **Run 2's expectation says "`[]` on the other 250 rows".** 251 − 3 = 248. Task 6 uses 248.
5. **The previous-recommendation branch changed `db-analyses.ts`, and the spec's description of it still holds.** `saveAnalysis` now stores the call's mode in the `mode` column (`isAnalysisMode(context.mode)`), and `getPreviousRecommendation` picks its row with `pickPreviousRow`. What the spec relies on is unchanged: `saveAnalysis` binds `analysis.suggestedDelta ?? 0`; `getPreviousRecommendation` prints `Hedge: ${row.hedge ?? 'N/A'}` and guards the Entry 1 line with `if (e1?.sizePercent)`; `buildPreviousRecommendation` (`src/utils/analysis.ts`) prints `Delta: ${prev.suggestedDelta}` and `Hedge: ${recommendation} — ${description}`.
6. **`AnalysisResult.suggestedDelta` is typed `number`** (`src/types/analysis.ts`), though the server schema allows `null`. Task 3 widens it with the other `null`s.

Two existing tests change meaning, which the spec doesn't name:

- `build-features-labels.test.ts`, "extracts review/chartConfidence labels when outcomes are absent", feeds `suggestedDelta: 0.15` and expects `0.15`. After Task 1 that rounds to `0`. Task 1 changes the fixture to a whole delta.
- `analyses-schema.test.ts`, "rejects the reply when a chart signal is a string" (`chartConfidence: { marketTide: 'BULLISH' }`), passes after Task 7, because the entry becomes `null`. Task 7 moves it to the row-drop and `.catch(null)` cases.

## Measurements (data rules, run before the review)

**The spec's Phase 0 run 1** (2027-01-01, 251 rows) stands for every rule the plan copies from the spec. Run 2 is a step in Task 6. Run 1 answered open question 2: no stored row needs rewriting, so there is no Phase 5. Open question 1's default holds too: the model's original answer isn't kept, and the warning logs the first 5 issues and `repairedFields` (Task 10).

**The plan's own checks**, run on 2027-01-01 over the same export (`F:/dev/strike-calculator/docs/tmp/analyze-repair-2027-01-01/rows.json`, untracked, on disk) and over the calibration examples in code. No database was touched.

- **Entry 1 line (Task 5, a new rule).** The spec says the line "stays when `sizePercent` is `null`" and leaves the other falsy cases open. The plan's rule prints it when `entry1` is present and `sizePercent` is `null` or truthy, so a `0` is still skipped as today. On the export: 192 entry or midday rows carry an `entry1` object. 25 have `sizePercent: 0` and stay skipped (ids 28, 85, 98, 120, 151–153, 157, 158, 160, 161, 175–177, 179, 215, 221, 228, 234, 241, 242, 255, 256, 260, 261). None has a `null` `sizePercent`, so the rule changes no stored row. 11 have a `null` `delta`; 6 of them print today (ids 110, 112–115, 167) as `nullΔ` and will print `—`.
- **Hedge line (Task 5).** No row has a `null` `hedge.recommendation` beside a non-empty `description`, and every row has a `hedge` object. The new `Hedge: <description>` line changes no stored row.
- **Rounding (Task 1).** No row has a fractional `suggestedDelta` or entry-step `delta`/`sizePercent`, so rounding changes no stored row or label.
- **Grades (Task 3).** Every review row's `wasCorrect` is a boolean.
- **A `null` is listed only when it makes the answer unsaveable (Task 6, a rule the plan widens; plan review finding 1).** The prompt's `<response_format>` ends "If any field is not applicable, set it to null rather than omitting it", and that covers every field, not only strings. So rule 5's second exception widens: a `null` the model wrote isn't listed, whatever the field's type, except on a field the `saveable` check turns to unsaveable. That check reads the top-level `structure`, `confidence` and `suggestedDelta`; a `null` `suggestedDelta` stays `null` and saveable (case 24), so only a `null` top-level `structure` or `confidence` is listed, and the not-saved line always has a named field behind it. Every `null` still gets the value its rule gives:
  - `[]` on a list (the seven string lists, `imageIssues`);
  - `{}` on `chartConfidence`;
  - an all-`null` `keyLevels` (`{ support: null, resistance: null, vwap: null }`), as rule 3 rebuilds it. `keyLevels` is an object, so a `[]` there would fail history's `z.object`;
  - `''` on a required string and `null` on a nullable one, as rule 5 says today;
  - `null` on a number, boolean or nested enum, as today;
  - the call's mode on the top-level `mode`;
  - `'UNKNOWN'` on the top-level `structure` or `confidence`, and the answer isn't `saveable` (answer B). This `null` is listed (`structure`, `confidence`), so the card names the field beside the `notSaved` line.
  - A `null` item inside a list is dropped, and the list is listed, as the spec says: the list itself wasn't `null`.

  On the export, no row holds a `null` on any list, on `chartConfidence`, `keyLevels`, `mode`, `structure` or `confidence` (count run 2027-01-01, after the review). So neither the widened rule nor its listed exception for a `null` `structure` or `confidence` changes any row's list: run 1's record still predicts `['imageIssues']` on ids 228, 253 and 259 and `[]` on the other 248. Task 0 re-runs this before any code, and Task 6's run 2 checks the built repair against it.

- **Calibration examples (Task 6's prompt-shape test).** Each of the three examples `getCalibrationExample` returns fails the strict schema only on the 5 named `chartConfidence` keys they predate (`nopeSignal`, `deltaFlow`, `zeroGamma`, `netGexHeatmap`, `marketInternals`) and, for entry and midday, on `entry1.condition`, `entry2.timing` and `entry3.timing`, missing. Rules 4 and 5 list neither, so the test should pass as written. The prompt's `entryPlan` example, matched from `SYSTEM_PROMPT_PART2` by `/"entryPlan": (\{[\s\S]*?\n  \}),\n/`, parses and has the same step shape.

## Global Constraints

- No migration, env var or endpoint. `repairedFields` lives inside `full_response`; `notSaved` is never stored.
- Numeral pattern for rule 6: `^\s*[+-]?\d+(\.\d+)?\s*$`, converted with `Number()`.
- The top-level `structure` or `confidence` that isn't a string becomes `'UNKNOWN'`.
- The wrapper marker is the literal `'(wrapper)'`, first in `repairedFields`.
- A `null` the model wrote isn't listed in `repairedFields`, whatever the field's type, except a `null` top-level `structure` or `confidence`, which makes the answer unsaveable and is listed (Task 6, "Details").
- New metrics: `analyze.not_object`, `analyze.save_skipped`. Kept: `analyze.schema_mismatch`, `analyze.stream_corruption`, `analyze.empty_response`.
- New Sentry messages: `analyze DB save exhausted all retries` (Task 2, `error`), `analyze answer not an object` (Task 10, `error`), `analyze answer not saved: unsaveable` (Task 10, `warning`, fingerprint `['analyze-save-skipped']`).
- Error line for a non-object answer: `The analysis came back in an unreadable shape. Try again.`
- A missing figure reads `—` (U+2014), in place of the figure and its unit.
- Neutral colour is `theme.textMuted`.
- Test data is made up. Nothing is copied from `rows.json`, which is real trading data.
- `.js` extensions on relative imports in `api/`. `src/` production code never imports from `api/`; a `src/` test may (`src/__tests__/session-quality.test.ts` already does).
- No test touches a real database.

## Review Focus

The failure modes most likely to bite that no spec test exercises, each pinned by a test in the task named:

1. **An answer with an own `__proto__` or `constructor` key** (top level or in `chartConfidence`; `JSON.parse` makes these own keys). Rule 9 keeps unknown keys, and an `out[key] = value` copy would set the output's prototype and lose the key. Expected: kept as own data keys, prototype unchanged, the JSON round-trips. (Task 6)
2. **`[{}]` and `[]` from the model.** Expected: `[{}]` is unwrapped and repaired with `structure` and `confidence` `'UNKNOWN'`, sent with `notSaved: true`, not saved; `[]` gets the unreadable-shape error line. (Task 10)
3. **A stored `full_response` that isn't a plain object reaching the history read.** `CHECK (jsonb_typeof(full_response) = 'object')` rules it out in the table, but the read must not 500 if it ever holds one. Expected: sent as stored, and the browser drops that one row. (Task 8)
4. **A refetch of the same date after a reply that dropped rows.** Expected: the "couldn't be shown" line clears when the new reply drops none. (Task 7)
5. **Both flags at once, with `(wrapper)` as the only listed path.** Expected: both note lines show, and `(wrapper)` isn't counted as a field. (Task 9)

## Files

| File                                                               | Task(s) | Responsibility                                            |
| ------------------------------------------------------------------ | ------- | --------------------------------------------------------- |
| `api/_lib/db-analyses.ts`                                          | 1, 5    | `saveAnalysis` rounding; `getPreviousRecommendation` text |
| `api/_lib/build-features-labels.ts`                                | 1       | `extractLabelsForDate` rounding                           |
| `api/analyze.ts`                                                   | 2, 10   | exhausted-save capture; unwrap, repair, skip, `notSaved`  |
| `api/analyses.ts`                                                  | 8       | repair a failing stored row on read                       |
| `api/_lib/validation/analysis-repair.ts` (new)                     | 6       | `repairAnalysis`, `isPlainObject`, `RepairedAnalysis`     |
| `api/__tests__/fixtures/malformed-analyses.ts` (new)               | 6       | `validAnswer()` and the malformed-case table              |
| `api/__tests__/validation/analysis-repair.test.ts` (new)           | 6       | the repair's tests                                        |
| `src/types/analysis.ts`                                            | 3, 9    | the `null`s; `repairedFields`, `notSaved`                 |
| `src/components/ChartAnalysis/analysis-helpers.ts`                 | 3, 4    | `confidenceColor`, `formatFigure`                         |
| `src/components/ChartAnalysis/EndOfDayReview.tsx`                  | 3       | "Not graded"                                              |
| `src/components/ChartAnalysis/DirectionalOpportunity.tsx`          | 3       | neutral direction                                         |
| `src/components/ChartAnalysis/AnalysisResults.tsx`                 | 4, 9    | hedge title, straddle cone, the note                      |
| `src/components/ChartAnalysis/SummaryCard.tsx`                     | 4       | chips and quick-glance lines                              |
| `src/components/ChartAnalysis/EntryPlan.tsx`                       | 4       | step figures                                              |
| `src/utils/analysis.ts`                                            | 5       | `buildPreviousRecommendation`                             |
| `src/components/ChartAnalysis/analyses-schema.ts`                  | 7       | exported row schema, `parseAnalysesResponse`              |
| `src/components/ChartAnalysis/AnalysisHistory.tsx`                 | 7       | row-by-row parse, the line, the capture                   |
| `src/components/ChartAnalysis/index.tsx`                           | 11      | the live boundary                                         |
| `src/hooks/useChartAnalysis.ts`                                    | 11      | `analysisKey`                                             |
| `src/components/ChartAnalysis/AnalysisHistoryPicker.tsx`           | 11      | the history boundary                                      |
| `src/__tests__/components/AnalysisResults.test.tsx` (new)          | 3, 4, 9 | the card's `null`s and note                               |
| `src/__tests__/components/analysis-repair-contract.test.tsx` (new) | 7       | repaired outputs pass history and render                  |
| `src/__tests__/components/ChartAnalysis-boundary.test.tsx` (new)   | 11      | the live boundary                                         |

Existing tests extended: `api/__tests__/db-analyses.test.ts` (1, 5), `api/__tests__/build-features-labels.test.ts` (1), `api/__tests__/analyze.test.ts` (2, 10), `api/__tests__/analyses.test.ts` (8), `src/__tests__/components/analysis-helpers.test.ts` (3, 4), `src/__tests__/utils/analysis.test.ts` (5), `src/__tests__/components/analyses-schema.test.ts` (7), `src/__tests__/components/AnalysisHistory.test.tsx` (7), `src/__tests__/hooks/useChartAnalysis.test.ts` (11), `src/__tests__/components/AnalysisHistoryPicker.test.tsx` (11).

---

### Task 0: Confirm the data checks before the build

No code, no commit.

- [ ] **Step 1:** Confirm the export is on disk: `F:/dev/strike-calculator/docs/tmp/analyze-repair-2027-01-01/rows.json` holds 251 rows. If it's gone, stop and tell the controller: a new export needs Neon's 05:00–18:00 CT window and the owner's go.
- [ ] **Step 2: Re-run run 1's record with the widened `null` rule (required: the rule changed after the plan's review).** With a throwaway script in the scratchpad that reads `rows.json` and no database, count the rows holding a `null` on any of the seven string lists, `imageIssues`, `chartConfidence`, `directionalOpportunity.keyLevels`, or the top-level `mode`, `structure` or `confidence`. Then predict each row's `repairedFields` from run 1's table ("What the repair does" / "Listed") with the rule applied. Expected: no such `null`, so the listed exception for a `null` `structure` or `confidence` acts on no row either; `['imageIssues']` on ids 228, 253 and 259, `[]` on the other 248, and every row `saveable`. Run 2 can't run before code: it checks the built repair in Task 6, Step 6. A different count stops the build until this doc is fixed.
- [ ] **Step 3:** If a later review changes any other rule in "Measurements" (the Entry 1 condition, the hedge line, the rounding), re-run that count the same way. Record the result under "Measurements" with Edit before Task 1: the numbers if they changed, else "unchanged, YYYY-MM-DD".

---

### Task 1: The columns round a fractional delta (spec Phase 0a) — owner read

**Files:**

- Modify: `api/_lib/db-analyses.ts` (`saveAnalysis`)
- Modify: `api/_lib/build-features-labels.ts` (`extractLabelsForDate`)
- Test: `api/__tests__/db-analyses.test.ts`, `api/__tests__/build-features-labels.test.ts`

**Interfaces:** Produces nothing later tasks call. `saveAnalysis`'s signature is unchanged.

- [ ] **Step 1: Write the failing tests.**

In `db-analyses.test.ts`, `describe('saveAnalysis')`, an `it.each` over the bound `suggested_delta` (the 7th bound value, `tag.mock.calls[0]!.slice(1)[6]`), passing the value through `as unknown as number`:

```ts
it.each<[string, unknown, unknown]>([
  ['a fraction rounds to nearest', 8.5, 9],
  ['a whole number binds as it is', 8, 8],
  ['null binds 0, as today', null, 0],
  [
    'a boolean binds as it is, so a save that fails today still fails',
    true,
    true,
  ],
  ['an empty string binds as it is', '', ''],
])('binds the suggested delta when %s', async (_name, delta, bound) => {
  /* … */
});
```

In `build-features-labels.test.ts`, `describe('extractLabelsForDate')`, the same table over `l.suggested_delta`, except `null` stays `null`. Change the existing fixture `suggestedDelta: 0.15` in "extracts review/chartConfidence labels when outcomes are absent" to `8` and its expectation to `8`.

- [ ] **Step 2:** Run `npx vitest run api/__tests__/db-analyses.test.ts api/__tests__/build-features-labels.test.ts`. Expected: the `8.5` cases fail (bound `8.5`).
- [ ] **Step 3: Implement.** In `saveAnalysis`, bind `Math.round(d)` when `typeof d === 'number' && Number.isFinite(d)`, else `d ?? 0` as today. In `extractLabelsForDate`, `suggested_delta` is `Math.round(d)` for a finite number, else `d ?? null` as today. Round only finite numbers: between this task and Task 10 the value isn't repaired, and `Math.round(true)` is `1`, which would save a value that fails today.
- [ ] **Step 4:** Re-run the two files. Expected: PASS.
- [ ] **Step 5:** `npm run review` passes; Strict review; commit `fix(analyze): Round a fractional delta before it reaches an INTEGER column`. Hold for the owner's read.

---

### Task 2: An exhausted save raises a Sentry issue (spec Phase 0b) — owner read

**Files:**

- Modify: `api/analyze.ts` (the `DB_SAVE_ATTEMPTS` loop and the `if (!saved)` block after it)
- Test: `api/__tests__/analyze.test.ts`

**Interfaces:** Produces the loop's `lastError` (the last caught error), which Task 10 keeps.

- [ ] **Step 1: Write the failing tests.**
  - Extend "exhausts all DB save retries and still returns analysis": after the handler, `expect(Sentry.captureMessage).toHaveBeenCalledTimes(1)` and `toHaveBeenCalledWith('analyze DB save exhausted all retries', { level: 'error', tags: { context: 'analyze_db_save' }, extra: { lastError: 'DB fail 3', attempts: 3 } })`.
  - New: "saves a fractional delta as the model wrote it": `makeSDKResponse({ ...VALID_ANALYSIS, suggestedDelta: 8.5 })`; `saveAnalysis` is called once with `suggestedDelta: 8.5` in its second argument (rounding is `saveAnalysis`'s, tested in Task 1), and no `captureMessage` names the exhausted save.
- [ ] **Step 2:** Run `npx vitest run api/__tests__/analyze.test.ts -t "DB save|fractional"`. Expected: the capture assertion fails.
- [ ] **Step 3: Implement.** Keep the last caught error in the loop. In `if (!saved)`, beside `metrics.dbSave('analyses', false)` and the log line, call `Sentry.captureMessage` with the exact arguments above; `lastError` is the error's `message` when it is an `Error`, else `String(error)`.
- [ ] **Step 4:** Re-run. Expected: PASS.
- [ ] **Step 5:** `npm run review`; Strict review; commit `fix(analyze): Raise a Sentry issue when an analysis can't be saved`. Hold.

---

### Task 3: The card's types take the `null`s; grade, confidence and direction show neutral (spec Phase 1a)

**Files:**

- Modify: `src/types/analysis.ts`
- Modify: `src/components/ChartAnalysis/analysis-helpers.ts` (`confidenceColor`)
- Modify: `src/components/ChartAnalysis/EndOfDayReview.tsx`
- Modify: `src/components/ChartAnalysis/DirectionalOpportunity.tsx` (`dirColor`)
- Test: `src/__tests__/components/AnalysisResults.test.tsx` (new), `src/__tests__/components/analysis-helpers.test.ts`

Six files, one past the soft 5-file rule: the type change and the three components that read the widened fields must land together, or the type check fails, and the two test files are the ones those components already have or need.

**Interfaces:** Produces these types in `src/types/analysis.ts`, which Tasks 4, 5 and 9 rely on:

- `ChartSignal.confidence: string | null`
- `EntryStep.sizePercent: number | null`, `EntryStep.delta: number | null`
- `AnalysisResult.suggestedDelta: number | null`
- `strikeGuidance.straddleCone: { upper: number | null; lower: number | null; priceRelation: string }`
- `directionalOpportunity.direction: string | null` (rule 8 keeps an off-list string), `.confidence: string | null`
- `hedge.recommendation: string | null`
- `review.wasCorrect: boolean | null`

All `null` type changes land here, so Tasks 4 and 5 only change behaviour. The lint config is `tseslint.configs.recommended` without type checking (`eslint.config.ts`), so a `null` in a template literal doesn't fail lint in the files Tasks 4 and 5 fix later.

- [ ] **Step 1: Write the failing tests.**
  - `analysis-helpers.test.ts`: `confidenceColor('HIGH')` is `theme.green`, `'MODERATE'` `theme.caution`, `'LOW'` `theme.red`, and `null` and `'MEDIUM'` are `theme.textMuted`. An off-list string goes neutral too: the spec counts "falls to red for anything unrecognized" as showing wrong, and rule 8 keeps off-list strings so the card shows them.
  - `AnalysisResults.test.tsx` (new): renders `AnalysisResults` (`mode="review"`, `onReplaceImage={() => {}}`) from a made-up `baseResult()` helper in the file, with every block present. Cases:
    - `review.wasCorrect: null` shows `Not graded`, not `Recommendation was incorrect`, and its label's colour is `theme.textMuted`;
    - `true` and `false` still show the correct and incorrect lines;
    - `directionalOpportunity.direction: null` and `'SIDEWAYS'` colour the "Directional Opportunity" title `theme.textMuted`; `'LONG PUT'` stays `theme.red`;
    - `directionalOpportunity.confidence: null` renders with `theme.textMuted`.
- [ ] **Step 2:** Run `npx vitest run src/__tests__/components/AnalysisResults.test.tsx src/__tests__/components/analysis-helpers.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `confidenceColor(c: string | null): string`: `'LOW'` red, `'HIGH'` green, `'MODERATE'` caution, else `theme.textMuted`. `EndOfDayReview`: three states by `wasCorrect === true`, `=== false`, else "Not graded" in `theme.textMuted` with a neutral `–` mark. `DirectionalOpportunity`: `dirColor` is green for `'LONG CALL'`, red for `'LONG PUT'`, else `theme.textMuted`.
- [ ] **Step 4:** Re-run. Expected: PASS.
- [ ] **Step 5:** `npm run review`; Full review; commit `fix(analysis): Show a missing grade, confidence or direction as neutral`.

---

### Task 4: The card shows a `null` hedge recommendation and entry figures (spec Phase 1b)

**Files:**

- Modify: `src/components/ChartAnalysis/analysis-helpers.ts` (add `formatFigure`)
- Modify: `src/components/ChartAnalysis/AnalysisResults.tsx` (hedge title; straddle-cone line, moved here from the spec's `SummaryCard.tsx`, see "Where the spec no longer matches")
- Modify: `src/components/ChartAnalysis/SummaryCard.tsx`
- Modify: `src/components/ChartAnalysis/EntryPlan.tsx`
- Test: `src/__tests__/components/AnalysisResults.test.tsx`, `src/__tests__/components/analysis-helpers.test.ts`

Six files, one past the soft 5-file rule: `formatFigure` and its three callers ship together so no caller keeps printing `null`, and each source file's test is its own.

**Interfaces:**

- Consumes: Task 3's types.
- Produces: `formatFigure(value: number | null | undefined, unit: string): string` in `analysis-helpers.ts`: `${value}${unit}` for a number, else `'—'`. A missing figure replaces the figure and its unit: `—`, not `—Δ`.

- [ ] **Step 1: Write the failing tests** in `AnalysisResults.test.tsx`, plus a `formatFigure` table in `analysis-helpers.test.ts` (`(8, 'Δ')` → `'8Δ'`, `(0, '%')` → `'0%'`, `(null, 'Δ')` and `(undefined, '%')` → `'—'`):
  - `hedge: { recommendation: null, description: 'Buy a 7 DTE put', rationale: '', estimatedCost: '' }`: the section title is `Hedge` (no `Hedge: null`); the summary shows no hedge chip; the summary's `Hedge:` line shows `Buy a 7 DTE put`.
  - `recommendation: 'NO HEDGE'`: no chip and no `Hedge:` line, as today. `'PROTECTIVE LONG'` with `description: ''`: the chip shows and the `Hedge:` line doesn't.
  - `suggestedDelta: null`: no `Δ` chip; `8` shows `8Δ`.
  - `straddleCone: { lower: null, upper: 6700, priceRelation: 'inside' }` (open the strike section, or render with `defaultCollapsed={false}`): `Straddle cone: — – 6700 • inside`. Both `null`: no straddle-cone line.
  - `entry1.delta: null, sizePercent: 40`: the summary's Entry 1 line reads `— at 40% size`; `sizePercent: null`: `10Δ at — size`; the line stays in both.
  - Entry Plan steps (section open): a step with `delta: null` and `sizePercent: null` shows `—` twice and no `Δ` or `%`.
- [ ] **Step 2:** Run `npx vitest run src/__tests__/components/AnalysisResults.test.tsx src/__tests__/components/analysis-helpers.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `AnalysisResults`: the hedge title is `Hedge: ${recommendation}` for a string recommendation, else `Hedge`; its colour rule is unchanged (a `null` takes the caution branch). The straddle-cone line uses `formatFigure(lower, '')` and `formatFigure(upper, '')` and hides when both are `null` or absent.
  - `SummaryCard`: the hedge chip shows when `typeof hedge?.recommendation === 'string' && hedge.recommendation !== 'NO HEDGE'`. The `Hedge:` line has its own condition: `hedge.description` is a non-empty string and `hedge.recommendation !== 'NO HEDGE'`. The `Δ` chip shows only when `suggestedDelta != null`. Entry 1 uses `formatFigure(delta, 'Δ')` and `formatFigure(sizePercent, '%')`.
  - `EntryPlan`: the same two `formatFigure` calls per step.
- [ ] **Step 4:** Re-run. Expected: PASS.
- [ ] **Step 5:** `npm run review`; Full review; commit `fix(analysis): Show a missing hedge recommendation or entry figure as a dash`.

---

### Task 5: The previous-recommendation text takes the `null`s (spec Phase 1c) — owner read

**Files:**

- Modify: `api/_lib/db-analyses.ts` (`getPreviousRecommendation`)
- Modify: `src/utils/analysis.ts` (`buildPreviousRecommendation`)
- Test: `api/__tests__/db-analyses.test.ts`, `src/__tests__/utils/analysis.test.ts`

**Interfaces:** Consumes Task 3's types. Each file writes its own short guard for a figure (`—` when the value is `null` or absent, else the figure and its unit); `src/` component helpers aren't imported into `api/`.

- [ ] **Step 1: Write the failing tests.**

`db-analyses.test.ts`, with the existing `priorRow(fullResponse)` helper:

| Case                                                                                         | Expected line                                              |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `entry1: { structure: 'IRON CONDOR', delta: null, sizePercent: 40, note: 'n' }`              | `Entry 1 (recommended): IRON CONDOR — at 40% — n`          |
| `entry1: { structure: 'IRON CONDOR', delta: 10, sizePercent: null, note: 'n' }`              | `Entry 1 (recommended): IRON CONDOR 10Δ at — — n`          |
| `entry1: { …, sizePercent: 0 }`                                                              | no `Entry 1` line, as today (25 stored rows; Measurements) |
| `entryPlan: {}`                                                                              | no `Entry 1` line, as today (existing test)                |
| row `hedge: null`, `full_response.hedge: { recommendation: null, description: 'Buy a put' }` | `Hedge: Buy a put`                                         |
| row `hedge: null`, `full_response.hedge` `null`, absent, or with `description: ''`           | `Hedge: N/A`                                               |
| row `hedge: 'NO HEDGE'`                                                                      | `Hedge: NO HEDGE`                                          |

No case prints `null` or `undefined` (`expect(out).not.toMatch(/null|undefined/)`).

`analysis.test.ts`, `buildPreviousRecommendation`:

- `suggestedDelta: null` → contains `Delta: —`, not `Delta: null`;
- `entry1.delta: null` → contains `Entry 1: IRON CONDOR — at`;
- `hedge: { recommendation: null, description: 'Buy a put', … }` → contains `Hedge: Buy a put` and not `Hedge: null`;
- `hedge: { recommendation: null, description: '', … }` → contains `Hedge: N/A`, as `getPreviousRecommendation` prints, and neither `Hedge: null` nor a `Hedge:` line with nothing after it;
- `hedge.recommendation: 'PROTECTIVE LONG'` → `Hedge: PROTECTIVE LONG — <description>`, as today.

- [ ] **Step 2:** Run `npx vitest run api/__tests__/db-analyses.test.ts src/__tests__/utils/analysis.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `getPreviousRecommendation`: the Entry 1 line prints when `e1` is present and `e1.sizePercent === null || e1.sizePercent` is truthy (a new rule; measured above). Its delta reads `—` or `${delta}Δ`, its size `—` or `${sizePercent}%`. The hedge line is `row.hedge` when it isn't `null`; else `full_response.hedge.description` when that's a non-empty string; else `N/A`.
  - `buildPreviousRecommendation`: `Delta: ${suggestedDelta ?? '—'}`; the Entry 1 delta reads `—` or `${delta}Δ`; a hedge whose `recommendation` isn't a string reads `Hedge: ${description}` when `description` is a non-empty string, else `Hedge: N/A`.
- [ ] **Step 4:** Re-run. Expected: PASS.
- [ ] **Step 5:** `npm run review`; Strict review plus `analyze-prompt-reviewer`; commit `fix(analyze): Keep the previous recommendation readable when a figure is missing`. Hold.

---

### Task 6: `repairAnalysis`, its fixture table and its tests (spec Phase 2, the module) — owner read

**Files:**

- Create: `api/_lib/validation/analysis-repair.ts`
- Create: `api/__tests__/fixtures/malformed-analyses.ts`
- Test (create, written first): `api/__tests__/validation/analysis-repair.test.ts`
- Untracked, not committed: `F:/dev/strike-calculator/docs/tmp/analyze-repair-2027-01-01/run2.ts` (run 2)

**Interfaces (produced; Tasks 7, 8 and 10 use them):**

```ts
// api/_lib/validation/analysis-repair.ts
export function isPlainObject(value: unknown): value is Record<string, unknown>;

export type RepairedAnalysis = Record<string, unknown> & {
  mode: 'entry' | 'midday' | 'review';
  structure: string;
  confidence: string;
  suggestedDelta: number | null;
  hedge: (Record<string, unknown> & { recommendation: string | null }) | null;
  repairedFields: string[];
};

export interface RepairResult {
  analysis: RepairedAnalysis;
  repairedFields: string[]; // the same list as analysis.repairedFields
  saveable: boolean;
}

/** `parsed` is a plain object; `mode` is the call's mode (or a stored row's). */
export function repairAnalysis(
  parsed: Record<string, unknown>,
  mode: string,
): RepairResult;

// api/__tests__/fixtures/malformed-analyses.ts
export function validAnswer(): Record<string, unknown>; // fresh deep copy each call
export interface MalformedCase {
  name: string;
  mode: string;
  input: Record<string, unknown>;
  repairedFields: string[];
  saveable: boolean;
  /** Dotted paths (no indexes) and the value the output holds there; `undefined` means the key is absent. */
  expect: Array<[path: string, value: unknown]>;
}
export const MALFORMED_CASES: MalformedCase[];
```

**Mechanism (the spec leaves it to the builder; the plan picks):** the repair walks `analysisResponseSchema` at run time through Zod 4's public accessors (`.type` of `'object' | 'array' | 'string' | 'number' | 'boolean' | 'enum' | 'nullable' | 'optional'`, `.unwrap()`, `.shape`, `.element`, `.options`), so a field added to the schema is repaired with no second list to keep in step. Path rules sit on top of the walk: top-level `mode`, `structure` and `confidence` (rule 8), `chartConfidence` (rule 4), a string `hedge` (rule 3; its values are `shape.hedge.unwrap().shape.recommendation.options`), and an entry step's `timing` and `condition` (rule 5's first exception). `imageIssues` items are checked with the strict element schema's `safeParse`, and a passing item is kept as it came. A node kind the walk doesn't know throws, which the no-drift test catches.

**Details the spec fixes, restated for the builder:**

- Build output objects with `Object.fromEntries` or `Object.defineProperty`, never `out[key] = value` with an input key (Review Focus 1).
- Paths have no indexes. This call's paths come in the schema's key order, depth first; in `chartConfidence`, the named keys in schema order, then the other keys in input order.
- The output list is the input's own `repairedFields` (its string items, when it's an array) followed by this call's paths, without repeats.
- `notSaved` in the input is left as it came; the repair never sets it.
- A non-nullable object that isn't an object (`keyLevels`; `chartConfidence` under rule 4) is rebuilt from `{}`. Its own path is listed; its nullable children that become `null` aren't.
- A string `hedge` lists `hedge` alone, not the fields it fills with `''`.
- **A `null` the model wrote isn't listed, whatever the field's type, unless it makes the answer unsaveable** (rule 5's second exception, widened; "Measurements"). The `saveable` check below reads the top-level `structure`, `confidence` and `suggestedDelta`; a `null` `suggestedDelta` stays `null` and saveable, so the exception is a `null` top-level `structure` or `confidence`, which is listed (case 37). It still gets its rule's value: `[]` on a list, `{}` on `chartConfidence`, a rebuild from `{}` on a non-nullable object (`keyLevels` gets its three `null`s), `''` on a required string, the call's mode on `mode`, `'UNKNOWN'` on the top-level `structure` or `confidence`. A `null` on a non-nullable object lists neither its path nor the fields its rebuild fills. A `null` item inside a list is still dropped and the list listed (case 3).
- `saveable` is false when the top-level `structure` or `confidence` became `'UNKNOWN'`, or a `suggestedDelta` that was present and not `null` became `null`.

- [ ] **Step 1: Write the fixture file.** `validAnswer()` is an entry answer that passes `analysisResponseSchema`, with every block present: all 21 required `chartConfidence` keys plus `deltaPressure`, `strikeGuidance` with a `straddleCone`, `managementRules`, all three entry steps with `timing` and `condition` both, a `directionalOpportunity`, a `PROTECTIVE LONG` hedge, a `review` with `recommendationChain.entry` and `.midday`, and one valid `imageIssues` item. Made-up values only. `MALFORMED_CASES`, one or more per rule. Each input is `validAnswer()` with the change shown; mode `entry` unless named:

| #   | Rule | Change to `validAnswer()`                                                                                                                                            | Output                                                                                       | `repairedFields`                                                                                         | saveable |
| --- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | -------- |
| 1   | 1    | `managementRules.stopConditions: 'Close below 6600'`                                                                                                                 | `['Close below 6600']`                                                                       | `managementRules.stopConditions`                                                                         | true     |
| 2   | 1    | `risks` deleted                                                                                                                                                      | `[]`                                                                                         | `risks`                                                                                                  | true     |
| 3   | 1    | `observations: ['a', 3, true, { k: 1 }, [1], null]`                                                                                                                  | `['a', '3', 'true', '{"k":1}', '[1]']`                                                       | `observations`                                                                                           | true     |
| 4   | 1    | `strikeGuidance.adjustments: 5`; `review.lessonsLearned: { a: 1 }`                                                                                                   | both `[]`                                                                                    | `strikeGuidance.adjustments`, `review.lessonsLearned`                                                    | true     |
| 5   | 1    | `directionalOpportunity.signals: null`                                                                                                                               | `[]`                                                                                         | `[]`                                                                                                     | true     |
| 6   | 2    | `imageIssues: [<valid item>, { imageIndex: 'x' }]`                                                                                                                   | `[<valid item>]`                                                                             | `imageIssues`                                                                                            | true     |
| 7   | 2    | `imageIssues` deleted; second case `imageIssues: 'none'`                                                                                                             | `[]`                                                                                         | `imageIssues`                                                                                            | true     |
| 8   | 3    | `strikeGuidance: 'wide'`                                                                                                                                             | `null`                                                                                       | `strikeGuidance`                                                                                         | true     |
| 9   | 3    | `directionalOpportunity.keyLevels: 'n/a'`                                                                                                                            | `{ support: null, resistance: null, vwap: null }`                                            | `directionalOpportunity.keyLevels`                                                                       | true     |
| 10  | 3    | `hedge: 'NO HEDGE'`                                                                                                                                                  | `{ recommendation: 'NO HEDGE', description: '', rationale: '', estimatedCost: '' }`          | `hedge`                                                                                                  | true     |
| 11  | 3    | `hedge: 'Buy a 7 DTE put'`                                                                                                                                           | `{ recommendation: null, description: 'Buy a 7 DTE put', rationale: '', estimatedCost: '' }` | `hedge`                                                                                                  | true     |
| 12  | 3    | `entryPlan.entry2: 'later'`; `hedge` deleted                                                                                                                         | `entry2: null`; `hedge: null`                                                                | `entryPlan.entry2`                                                                                       | true     |
| 13  | 3, 6 | `entryPlan.entry1.delta: 'ten'`                                                                                                                                      | `null`                                                                                       | `entryPlan.entry1.delta`                                                                                 | true     |
| 14  | 4    | `chartConfidence: 'all good'`                                                                                                                                        | `{}`                                                                                         | `chartConfidence`                                                                                        | true     |
| 15  | 4    | `chartConfidence.zeroGamma: 'HIGH'`; `chartConfidence.extraFeed: 7`                                                                                                  | both `null`                                                                                  | `chartConfidence.zeroGamma`, `chartConfidence.extraFeed`                                                 | true     |
| 16  | 4, 5 | `chartConfidence.marketTide: { signal: 3, confidence: 5, note: null }`                                                                                               | `{ signal: '', confidence: null, note: '' }`                                                 | `chartConfidence.marketTide.signal`, `chartConfidence.marketTide.confidence`                             | true     |
| 17  | 4    | `chartConfidence.zeroGamma` deleted; `chartConfidence.extraFeed: { signal: 'X', confidence: 'MEDIUM', note: 'n' }`                                                   | `zeroGamma` absent; `extraFeed` as it came                                                   | `[]`                                                                                                     | true     |
| 18  | 5    | `reasoning: 42`; `structureRationale` deleted                                                                                                                        | both `''`                                                                                    | `reasoning`, `structureRationale`                                                                        | true     |
| 19  | 5    | `periscopeNotes: 42`; `pressureAnalysis: 42`                                                                                                                         | both `null`                                                                                  | `periscopeNotes`, `pressureAnalysis`                                                                     | true     |
| 20  | 5    | `entryPlan.entry2.timing` deleted; `entry3.structure: null`; `hedge: { recommendation: 'NO HEDGE', …, estimatedCost: null }`; `strikeGuidance.putStrikeNote` deleted | `timing` absent; `structure: ''`; `estimatedCost: ''`; `putStrikeNote: null`                 | `[]`                                                                                                     | true     |
| 21  | 6    | `suggestedDelta: '8'`; second case `' +8 '`                                                                                                                          | `8`                                                                                          | `suggestedDelta`                                                                                         | true     |
| 22  | 6    | `suggestedDelta: '8.5'`                                                                                                                                              | `8.5`                                                                                        | `suggestedDelta`                                                                                         | true     |
| 23  | 6    | `suggestedDelta` each of `'8-10'`, `'8Δ'`, `'.5'`, `'1e3'`, `true`, `{}`                                                                                             | `null`                                                                                       | `suggestedDelta`                                                                                         | false    |
| 24  | 6    | `suggestedDelta: null`; second case deleted; third case `8.5`                                                                                                        | `null`; `null`; `8.5`                                                                        | `[]`                                                                                                     | true     |
| 25  | 6    | `strikeGuidance.straddleCone.upper: '6700'`; `entryPlan.entry2.sizePercent: null`; `entryPlan.entry3.sizePercent` deleted                                            | `6700`; `null`; `null`                                                                       | `strikeGuidance.straddleCone.upper`, `entryPlan.entry3.sizePercent`                                      | true     |
| 26  | 7    | `review.wasCorrect: 'yes'`; second case `null`                                                                                                                       | `null`                                                                                       | `review.wasCorrect`; `[]`                                                                                | true     |
| 27  | 8    | `mode: 'other'`, call mode `midday`; second case `mode` deleted, call mode `'bogus'`                                                                                 | `'midday'`; `'entry'`                                                                        | `mode`                                                                                                   | true     |
| 28  | 8    | `structure: 7`; second case `confidence` deleted                                                                                                                     | `'UNKNOWN'`                                                                                  | `structure`; `confidence`                                                                                | false    |
| 29  | 8    | `structure: 'BUTTERFLY'`; `directionalOpportunity.confidence: 'VERY HIGH'`                                                                                           | both as they came                                                                            | `[]`                                                                                                     | true     |
| 30  | 8    | `directionalOpportunity.direction: 1`; `hedge.recommendation: false`; `review.recommendationChain.entry.structure: 3`                                                | all `null`                                                                                   | `directionalOpportunity.direction`, `hedge.recommendation`, `review.recommendationChain.entry.structure` | true     |
| 31  | 9    | `extra: { a: 1 }` at the top                                                                                                                                         | as it came                                                                                   | `[]`                                                                                                     | true     |
| 32  | 9    | `repairedFields: ['(wrapper)', 7]` and `risks` deleted                                                                                                               | —                                                                                            | `(wrapper)`, `risks`                                                                                     | true     |
| 33  | 9    | `repairedFields: 'x'` and `risks` deleted                                                                                                                            | —                                                                                            | `risks`                                                                                                  | true     |
| 34  | 2, 5 | `imageIssues: null`; `managementRules.stopConditions: null`                                                                                                          | both `[]`                                                                                    | `[]`                                                                                                     | true     |
| 35  | 4, 5 | `chartConfidence: null`                                                                                                                                              | `{}`                                                                                         | `[]`                                                                                                     | true     |
| 36  | 3, 5 | `directionalOpportunity.keyLevels: null`                                                                                                                             | `{ support: null, resistance: null, vwap: null }`                                            | `[]`                                                                                                     | true     |
| 37  | 5, 8 | `structure: null`; second case `confidence: null`                                                                                                                    | `'UNKNOWN'`                                                                                  | `structure`; `confidence`                                                                                | false    |
| 38  | 5, 8 | `mode: null`, call mode `midday`                                                                                                                                     | `'midday'`                                                                                   | `[]`                                                                                                     | true     |

Multi-path lists are in the walk order above. A row with "second case" is two entries in the table.

- [ ] **Step 2: Write the failing tests** in `analysis-repair.test.ts`:
  - `validAnswer()` passes `analysisResponseSchema`, and `repairAnalysis(validAnswer(), 'entry')` returns it unchanged with `repairedFields: []` and `saveable: true`. `analyze.ts` never calls the repair for a valid answer; the test pins that the repair is a no-op on one.
  - `it.each(MALFORMED_CASES)`: `repairedFields` and `saveable` equal the case's; every `expect` path holds its value (`undefined` means absent).
  - **Repairing twice changes nothing:** for every case, `repairAnalysis(out.analysis, mode).analysis` deep-equals `out.analysis`, `repairedFields` included.
  - **Merge:** an input with `repairedFields: ['risks', 'observations']` and `risks` deleted returns `['risks', 'observations']` (this call's `risks` isn't repeated).
  - **Prompt-shaped answers list nothing:** take each `getCalibrationExample(mode)` for `entry`, `midday` and `review`, parse the JSON between `'Correct output:\n'` and `'\n</calibration_example>'`, and expect `repairedFields: []` and `saveable: true`. Repeat with (a) each entry step's missing `timing` or `condition` written as `null`, (b) the hedge set to `NO HEDGE` with `description: null` and `estimatedCost: null`, and (c) `null` on two lists and the record, `imageIssues: null`, `strikeGuidance.adjustments: null` and `chartConfidence: null`: still `[]`, and in (c) the output holds `[]`, `[]` and `{}` there. Repeat once more with each example's `entryPlan` replaced by the prompt's, parsed from `SYSTEM_PROMPT_PART2` with `/"entryPlan": (\{[\s\S]*?\n  \}),\n/` (the match must exist). If any of these lists a path, stop and report the path: the note would show on ordinary answers.
  - **No drift:** walk `analysisResponseSchema` and assert every node's `.type` is one the repair handles and every array's element is a string or an object. Then for every leaf path the walk finds (a scalar, or an array, which counts as a leaf), set that path in `validAnswer()` to a wrong-typed sentinel (`{ wrong: true }` for a scalar, `42` for a list or object) and assert the output at that path is no longer the sentinel and the path is listed. A field added to the schema in a kind the repair lacks fails the first assertion; one the walk skipped fails the second.
  - **Own prototype keys (Review Focus 1):** `repairAnalysis(JSON.parse('{"__proto__": {"x": 1}, "chartConfidence": {"constructor": 5}, …valid rest}'), 'entry')`: `Object.getPrototypeOf(out.analysis)` is `Object.prototype`; `Object.hasOwn(out.analysis, '__proto__')`; `out.analysis.chartConfidence` has an own `constructor` key holding `null`; `JSON.parse(JSON.stringify(out.analysis))` deep-equals `out.analysis`.
- [ ] **Step 3:** Run `npx vitest run api/__tests__/validation/analysis-repair.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 4: Implement** `api/_lib/validation/analysis-repair.ts` to the interfaces and rules above.
- [ ] **Step 5:** Re-run. Expected: PASS.
- [ ] **Step 6: Run 2 (spec Phase 0).** Write `run2.ts` beside the export (untracked; never committed). The build runs in this worktree, so `run2.ts` imports the module by its absolute path, `F:/dev/strike-calculator/.worktrees/analyze-response-guard/api/_lib/validation/analysis-repair.ts`; its dependencies resolve through `F:/dev/strike-calculator/node_modules`. (A bare `F:/…` specifier and a `file:///F:/…` URL both load under `tsx`: checked 2027-01-01 on `analyze-calibration.ts`.) It reads `rows.json`, calls `repairAnalysis(row.full_response, row.mode)` on each row, and prints the ids whose `repairedFields` is non-empty with their lists, the count with `[]`, and the count with `saveable` false. Run it from `F:/dev/strike-calculator` with `node_modules/.bin/tsx docs/tmp/analyze-repair-2027-01-01/run2.ts`. Expected, from run 1: `['imageIssues']` on ids 228, 253 and 259; `[]` on the other 248; `saveable` true on all 251. Any difference stops the build: report the rows to the controller, and the doc or the code is fixed before Step 7.
- [ ] **Step 7:** `npm run review`; Strict review; commit `feat(analyze): Add the analysis repair that keeps a malformed answer readable`. Hold.

---

### Task 7: History takes the repair's values and drops one bad row, not the date (spec Phase 3c)

**Files:**

- Modify: `src/components/ChartAnalysis/analyses-schema.ts`
- Modify: `src/components/ChartAnalysis/AnalysisHistory.tsx` (the `?date=` fetch effect and the render)
- Test: `src/__tests__/components/analyses-schema.test.ts`, `src/__tests__/components/AnalysisHistory.test.tsx`
- Test (create): `src/__tests__/components/analysis-repair-contract.test.tsx`

**Interfaces:**

- Consumes: `repairAnalysis`, `MALFORMED_CASES`, `validAnswer` (Task 6).
- Produces, in `analyses-schema.ts`:

```ts
export const analysisResultSchema; // now exported
export interface DroppedRow {
  id: number | null;
}
export type AnalysesParse =
  | {
      success: true;
      analyses: z.infer<typeof analysisEntrySchema>[];
      dropped: DroppedRow[];
    }
  | { success: false; error: z.ZodError };
/** Replaces `analysesResponseSchema`; its only importer is AnalysisHistory.tsx (grep over src, api, scripts, e2e). */
export function parseAnalysesResponse(body: unknown): AnalysesParse;
```

`success: false` only when the body isn't `{ analyses: unknown[] }`. Each row is parsed with `analysisEntrySchema` on its own; a failing row goes to `dropped`, with its `id` when that's a number, else `null`. A dropped row carries no issues: nothing reads them, and the capture's shape stays `{ date, droppedIds, droppedCount }`.

- [ ] **Step 1: Write the failing tests.**
  - `analyses-schema.test.ts`:
    - `parseAnalysesResponse` fails the whole reply only for "analyses is a string", "analyses is missing" and "the body is null";
    - every other case in today's `it.each` of rejections drops that row, keeps a good row beside it, and names the dropped row's id;
    - "a chart signal is a string" now keeps the row, with `chartConfidence.marketTide` `null`;
    - an unknown `chartConfidence` key with a bad entry (`{ extraFeed: 'x' }`) doesn't fail its row;
    - a row carrying `repairedFields: ['risks']` keeps the list;
    - `null` passes in `review.wasCorrect`, `hedge.recommendation`, `directionalOpportunity.direction` and `.confidence`, and a `chartConfidence` entry's `confidence`.
  - `AnalysisHistory.test.tsx`:
    - a date with one good and one bad row shows the good one and `1 run on this date couldn't be shown`; two bad rows show `2 runs on this date couldn't be shown`;
    - `captureUnlessAuth` is called once with `new Error('analyses response dropped rows that failed schema validation')` and `{ contexts: { analyses: { date, droppedIds: [<id>], droppedCount: 1 } } }`;
    - a reply that isn't the expected object still shows `Failed to load analyses for this date` and today's capture;
    - **(Review Focus 4)** a refetch of the same date (bump `refreshKey`) whose reply drops none clears the line.
  - `analysis-repair-contract.test.tsx` (new; `vi.mock` the `Collapsible` module with one that always renders its children, so every section is open, since the `stopConditions` crash happens on expand). For every case in `MALFORMED_CASES`, with `out = repairAnalysis(case.input, case.mode).analysis`:
    - `analysisResultSchema.safeParse(out).success` is true;
    - `render(<AnalysisResults analysis={out} mode="entry" onReplaceImage={() => {}} />)` doesn't throw;
    - nor does it with the schema's parsed `data`, as history passes it.
- [ ] **Step 2:** Run `npx vitest run src/__tests__/components/analyses-schema.test.ts src/__tests__/components/AnalysisHistory.test.tsx src/__tests__/components/analysis-repair-contract.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `analyses-schema.ts`: export `analysisResultSchema`; add `repairedFields: z.array(z.string()).optional()`; make `review.wasCorrect`, `hedge.recommendation`, `directionalOpportunity.direction` and `.confidence`, and `chartSignalSchema.confidence` `.nullable()`; make the `chartConfidence` record's value `chartSignalSchema.nullish().catch(null)`; add `parseAnalysesResponse`; remove `analysesResponseSchema`.
  - `AnalysisHistory.tsx`: a `droppedRuns` count set from each reply and reset where `analysesError` is reset; the line renders inside the `SectionBox`, above `AnalysisHistoryPicker`, when it's above 0; the capture fires once per reply that dropped rows.
- [ ] **Step 4:** Re-run. Expected: PASS.
- [ ] **Step 5:** `npm run review`; Full review; commit `fix(history): Leave out one unreadable run instead of the whole date`.

---

### Task 8: The history read repairs a stored row that fails (spec Phase 3a)

**Files:**

- Modify: `api/analyses.ts` (`parseRow`; all three queries that send `full_response` go through it)
- Test: `api/__tests__/analyses.test.ts`

**Interfaces:** Consumes `repairAnalysis` and `isPlainObject` (Task 6), and `analysisResponseSchema` (`api/_lib/validation.js`). Produces a module-private `analysisForReply(stored: unknown, mode: string): unknown`:

- a stored value that isn't a plain object is sent as stored;
- one that passes `analysisResponseSchema` is sent as stored (the stored object, not the parse's output, which strips unknown keys);
- else `repairAnalysis(stored, mode).analysis`.

Nothing is written back.

- [ ] **Step 1: Write the failing tests** (`?date=`):
  - a date holding one malformed row (made-up, `managementRules.stopConditions: 'x'`, stored `repairedFields: ['(wrapper)']`) and one valid row (`validAnswer()` plus an unknown key `extra: 1`) returns both;
  - the malformed one comes back with `stopConditions: ['x']` and `repairedFields: ['(wrapper)', 'managementRules.stopConditions']`;
  - the valid one deep-equals its stored object, `extra` included, with no `repairedFields`;
  - a row that only lacks `chartConfidence.zeroGamma` comes back with `repairedFields: []`;
  - **(Review Focus 3)** a row whose `full_response` is `[1, 2]` is sent as `[1, 2]` with status 200;
  - the `?id=` and `?date=&entryTime=&mode=` branches repair through the same path (one test each).
  - Update the existing `parseRow` tests whose stub `full_response` (`{"structure":"IC"}`, `{ already: 'parsed' }`) now comes back repaired: assert with `toMatchObject` on the keys they check. Don't change the rules.
- [ ] **Step 2:** Run `npx vitest run api/__tests__/analyses.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `analysisForReply` and call it from `parseRow` with `r.mode as string`.
- [ ] **Step 4:** Re-run. Expected: PASS.
- [ ] **Step 5:** `npm run review`; Full review; commit `fix(history): Repair a stored answer that fails the schema when it is read`.

---

### Task 9: The card notes a repaired or unsaved answer (spec Phase 3b)

**Files:**

- Modify: `src/types/analysis.ts` (`AnalysisResult` gains `repairedFields?: string[]` and `notSaved?: boolean`)
- Modify: `src/components/ChartAnalysis/AnalysisResults.tsx` (a note at the top of the card, above `SummaryCard`)
- Test: `src/__tests__/components/AnalysisResults.test.tsx`

**Interfaces:** the note's copy is fixed here. `(wrapper)` is the literal the server writes (Task 10); `src/` doesn't import it from `api/`. A path's readable name splits each dotted segment at its capitals and lower-cases it (`managementRules.stopConditions` → `management rules stop conditions`). With `fields` = `repairedFields` minus `(wrapper)`:

| Condition                          | Text                                                                                                                |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `(wrapper)` listed                 | `Part of this answer came back malformed: the answer came wrapped in a list.`                                       |
| `fields` non-empty, no `(wrapper)` | `Part of this answer came back malformed.`                                                                          |
| `fields` non-empty                 | after a space, `N field(s) was/were replaced and may be empty: <names>.`, with at most 5 names, then `, and N more` |
| `notSaved`                         | a second line: `This answer wasn't saved, so it won't appear in history.`                                           |

- [ ] **Step 1: Write the failing tests:**
  - `repairedFields: ['managementRules.stopConditions', 'risks']` → `Part of this answer came back malformed. 2 fields were replaced and may be empty: management rules stop conditions, risks.`;
  - 7 paths → 5 names then `, and 2 more.`;
  - one path → `1 field was replaced`;
  - `[]` and absent → no note;
  - `notSaved: true` → the unsaved line, and without it none;
  - **(Review Focus 5)** `repairedFields: ['(wrapper)']` with `notSaved: true` → both lines, and no `field` count.
- [ ] **Step 2:** Run `npx vitest run src/__tests__/components/AnalysisResults.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** the note in `AnalysisResults.tsx`, with its name helper in the same file.
- [ ] **Step 4:** Re-run. Expected: PASS.
- [ ] **Step 5:** `npm run review`; Full review; commit `feat(analysis): Say when an answer was repaired or not saved`.

---

### Task 10: The live path repairs, unwraps and skips an unsaveable save (spec Phase 2, the wiring) — owner read

**Files:**

- Modify: `api/analyze.ts` (from the `JSON.parse` in the response block through the `res.write` of the reply)
- Test: `api/__tests__/analyze.test.ts`

**Interfaces:** Consumes `repairAnalysis`, `isPlainObject` and `RepairedAnalysis` (Task 6), and Task 2's `lastError`. `mode` is `buildAnalysisContext`'s, a `string` built from unchecked `context.mode` (`api/_lib/analyze-context.ts`, `(context.mode as string | undefined) ?? 'entry'`); the repair maps an off-list one to `'entry'`.

The handler's steps after `JSON.parse(jsonStr)` succeeds, in order:

1. **Shape.** A one-item array whose item is a plain object is unwrapped (`wrapped = true`). A plain object goes on. Anything else (`null`, a string, number or boolean, `[]`, a longer array, an array of a non-object) takes the not-object path: `metrics.increment('analyze.not_object')`; `Sentry.captureMessage('analyze answer not an object', { level: 'error', tags: { context: 'analyze_not_object' }, extra: { jsonType, stopReason, textLen } })`, with `jsonType` one of `'null' | 'array' | 'string' | 'number' | 'boolean'`; then the same tail as the `!analysis` branch (`metrics.analyzeCall`, `done({ status: 502 })`, the error line, `res.end()`), shared through one local helper, not copied. The line is `{ error: 'The analysis came back in an unreadable shape. Try again.' }`. `analyze.stream_corruption` stays for text that doesn't parse.
2. **Strip** `repairedFields` and `notSaved` from the object.
3. **Parse.** Run the strict parse on the object.
   - On failure: `analyze.schema_mismatch` as today, and the warning `'Analysis response schema mismatch — persisting repaired output'`, which logs the first 5 issues, `stopReason` and the repair's `repairedFields`.
   - When `wrapped`: set the object's `repairedFields` to `['(wrapper)']` and repair it, whatever the parse said (answer D). The merge puts `(wrapper)` first.
   - On failure, unwrapped: repair it.
   - On success, unwrapped: `analysis = validated.data` and `saveable = true`, exactly as today.
4. **Save.** When `saveable`, run today's loop. When not:
   - no save attempt and no `metrics.dbSave`. Three signals, side by side: `metrics.increment('analyze.save_skipped')`; a `logger.warn` naming `structure`, `confidence` and `suggestedDelta`; and `Sentry.captureMessage('analyze answer not saved: unsaveable', { level: 'warning', fingerprint: ['analyze-save-skipped'], tags: { context: 'analyze_save_skipped' }, extra: { structure, confidence, suggestedDelta, repairedFields } })`, where `suggestedDelta` is the model's value before the repair. The Sentry message is the one the owner can check: `analyze.request` read 0 over 90 days, so the metrics can't be;
   - no embedding;
   - the dark-pool snapshot is still saved: the loop's `SELECT id FROM market_snapshots …` and the `saveDarkPoolSnapshot` call move into two local helpers that both paths call. On the skipped path, when there are clusters, they run once inside one try; a reject from either is captured with `Sentry.captureException(err, { tags: { context: 'dark_pool_save' } })` and logged `'dark pool snapshot save failed'`, as the loop does for the call, and the reply still goes out.
   - An exhausted save keeps today's behaviour: no dark-pool row.
5. **Reply.** An answer not saved, skipped or exhausted, is sent as `{ ...analysis, notSaved: true }`; `notSaved` is added after the save, so it is never stored. The NDJSON line is otherwise unchanged. The browser needs no change for it: `runAttempt` in `src/hooks/useChartAnalysis.ts` calls `onAnalysisSaved` and `onModeCompleted` on any reply that carries `analysis`, which is what the spec wants for an answer that was shown.

- [ ] **Step 1: Write the failing tests** (made-up answers built from `VALID_ANALYSIS`):
  - `{ ...VALID_ANALYSIS, mode: 'other', managementRules: { profitTarget: 'p', stopConditions: 'x', timeRules: 't', flowReversalSignal: null } }` with `risks` deleted: saved and sent with `stopConditions: ['x']`, `risks: []`, `mode: 'entry'`; `repairedFields` is `['mode', 'managementRules.stopConditions', 'risks']` in both; `analyze.schema_mismatch` incremented.
  - `structure: 7`: sent with `'UNKNOWN'` and `notSaved: true`; `saveAnalysis`, `metrics.dbSave` and `saveAnalysisEmbedding` not called; `analyze.save_skipped` incremented; `Sentry.captureMessage` called once with `'analyze answer not saved: unsaveable'` and `expect.objectContaining({ level: 'warning', fingerprint: ['analyze-save-skipped'], tags: { context: 'analyze_save_skipped' } })`, its `extra.structure` `7`. With clusters and `getDb` returning `[{ id: 42 }]`, `saveDarkPoolSnapshot` is called once with `snapshotId: 42`.
  - **R4, the skipped path's dark-pool save fails.** `structure: 7` with clusters, twice: (i) the `market_snapshots` read rejects (`mockSql.mockRejectedValueOnce(new Error('snapshot read failed'))`; the test file's `withDbRetry` mock runs the read once), so `saveDarkPoolSnapshot` isn't called; (ii) the read returns `[{ id: 42 }]` and `saveDarkPoolSnapshot` rejects with `new Error('dark pool write failed')`. Each time: the reply is still sent with `notSaved: true` and status 200; `Sentry.captureException` is called with that error and `{ tags: { context: 'dark_pool_save' } }`; the log line `'dark pool snapshot save failed'` is written; the skipped-save `captureMessage` still fires.
  - `suggestedDelta: '8-10'`: sent with `null` and `notSaved: true`, not saved. `'8'`: saved with `suggestedDelta: 8` and no `notSaved`.
  - Exhausted save (three rejects): sent with `notSaved: true`; `saveAnalysis`'s argument has no `notSaved`.
  - `[VALID_ANALYSIS]`: saved and sent with `repairedFields: ['(wrapper)']`. `[{ ...VALID_ANALYSIS, risks: 5 }]`: `['(wrapper)', 'risks']`.
  - **(Review Focus 2)** `[{}]`: sent with `structure` and `confidence` `'UNKNOWN'`, `repairedFields[0] === '(wrapper)'` and `notSaved: true`; `saveAnalysis` not called.
  - Each of `[]`, `[VALID_ANALYSIS, VALID_ANALYSIS]`, `['x']`, `"text"`, `42`, `true` and `null`: the error line `The analysis came back in an unreadable shape. Try again.`; `analyze.not_object` incremented and `analyze.stream_corruption` not; the capture's `extra.jsonType` is right.
  - A model-written `repairedFields: ['x']` and `notSaved: true`, on a valid answer and on one with `risks: 5`: neither key is in `saveAnalysis`'s argument or the reply, except the server's own `repairedFields: ['risks']` on the second.
  - Today's "persists a schema-valid analysis without the schema-mismatch metric" still passes: a valid answer is saved and sent unchanged.
  - `SAMPLE_ANALYSIS` fails the strict schema, so the tests that use it now get a repaired answer. Update an assertion that breaks on the repair's added keys; don't change the rules. Today's assertions on it read `structure`, `confidence`, `suggestedDelta` and `observations`, which the repair keeps.
- [ ] **Step 2:** Run `npx vitest run api/__tests__/analyze.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** steps 1–5 above.
- [ ] **Step 4:** Re-run the file. Expected: PASS.
- [ ] **Step 5:** `npm run review`; Strict review; commit `fix(analyze): Repair a malformed answer instead of saving it raw`. Hold.

---

### Task 11: Each analysis view has its own boundary (spec Phase 4)

**Files:**

- Modify: `src/hooks/useChartAnalysis.ts` (returns `analysisKey`)
- Modify: `src/components/ChartAnalysis/index.tsx` (wraps `<AnalysisDisplay>`)
- Modify: `src/components/ChartAnalysis/AnalysisHistoryPicker.tsx` (wraps `<AnalysisHistoryItem>`; the spec named `AnalysisHistory.tsx`, see "Where the spec no longer matches")
- Test: `src/__tests__/hooks/useChartAnalysis.test.ts`, `src/__tests__/components/AnalysisHistoryPicker.test.tsx`
- Test (create): `src/__tests__/components/ChartAnalysis-boundary.test.tsx`

Six files, one past the soft 5-file rule: the hook's `analysisKey` and the boundary that keys on it land together, and each of the three source files has its own test.

**Interfaces:** `UseChartAnalysisReturn.analysisKey: number`, starting at `0`. It goes up by one on every `setAnalysis` call: the `setAnalysis(null)` at the start of `analyze` and the `setAnalysis(data.analysis)` in `runAttempt`. `ErrorBoundary` (`src/components/ErrorBoundary.tsx`) has no reset, so a new `key` is how it resets.

- [ ] **Step 1: Write the failing tests (hook first, TDD).**
  - `useChartAnalysis.test.ts`: `analysisKey` is `0` at first, goes up when a run starts and again when its analysis arrives, and stays the same across a retry prompt that sets no analysis.
  - `ChartAnalysis-boundary.test.tsx`: `vi.mock` `useChartAnalysis` to return a hoisted state, and `AnalysisResults` to throw for an analysis whose `structure` is `'THROW'`. With that analysis, `This analysis failed to render.` shows inside the "Chart Analysis" section and the upload controls still render. A rerender with a new analysis and a bumped `analysisKey` clears it.
  - `AnalysisHistoryPicker.test.tsx`: `vi.mock` `AnalysisHistoryItem` to throw for `id: 1`. With `selectedAnalysis` id 1, `This run failed to render.` shows and the Date select still renders. A rerender with id 2 shows that run.
- [ ] **Step 2:** Run the three files with `npx vitest run`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `index.tsx`: `<ErrorBoundary key={analysisKey} label="This analysis"><AnalysisDisplay … /></ErrorBoundary>`.
  - `AnalysisHistoryPicker.tsx`: `<ErrorBoundary key={selectedAnalysis.id} label="This run"><AnalysisHistoryItem … /></ErrorBoundary>`.
  - The `LazySection` boundaries in `src/App.tsx` stay as the outer backstops.
- [ ] **Step 4:** Re-run. Expected: PASS.
- [ ] **Step 5:** `npm run review`; Full review; commit `fix(analysis): Keep a render error to the one analysis it came from`.

---

## After the last task

- The owner-read tasks (1, 2, 5, 6, 10) are read together or one by one, as the owner prefers. The branch pushes only after every yes; a change to one of those files after its yes asks again.
- The push deploys Vercel only.
- Nothing here waits for a later day. The first live malformed answer will show the note, but no alert depends on it.
- The check after the push reads Sentry and the Vercel logs, not the metrics: `analyze.request` read 0 over 90 days, so a count there proves nothing. In Sentry, the issues `analyze DB save exhausted all retries` (Task 2), `analyze answer not an object` and `analyze answer not saved: unsaveable` (Task 10) each appear only when their case happens; none is expected on an ordinary answer. In the Vercel runtime logs for `/api/analyze`, the warning `Analysis response schema mismatch — persisting repaired output` carries the repair's `repairedFields`, and `dark pool snapshot save failed` names a failed dark-pool save. The first analysis after the deploy that fails the strict schema is the live check: its log line lists the paths, and its card shows the note.
