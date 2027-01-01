# Analyze response repair: a malformed answer can't crash the card or hide a day

**Goal:** when the model's answer fails `analysisResponseSchema`, keep every field that's valid, replace the rest with values every reader can take, and tell the owner which fields were replaced, so no answer, live or stored, can crash the Chart Analysis card or hide a date in Analysis History.

**Owner decisions (2026-12-31):**

- "Repair on the server + tolerant history" was picked over "Browser only" and "Components guard themselves". Rejecting a malformed answer stays off the table: the comment on the fallback in `api/analyze.ts` says a 502 would force a retry mid-market.
- Open questions A, B and C below were answered the same evening; D on 2027-01-01.
- 2027-01-01 ~17:00 CT (AskUserQuestion), after Phase 0's run 1: no fourth review; go on to the plan. The build still waits for the previous-recommendation branch to be on `main`.

**Order and blockers:**

- Build this after the previous-recommendation branch (`fix/prev-rec-time-bound`, spec `2026-12-31-previous-recommendation-time-bound-design.md`) is on `main`. Both change `api/_lib/db-analyses.ts` and `api/__tests__/analyze.test.ts`, and one implementer stream runs at a time. That branch's push waits only on the owner's go.
- Phase 0 (the measurement) runs first. Its data, the stored `full_response` rows, is in production Neon, not on disk, and Neon is read only from 05:00 to 18:00 CT. Its result can change the rules, so the next spec review and every later phase wait on it.
- The phases then ship in number order. Phase 1 makes every reader take the `null`s the repair produces, so it ships before Phase 2 can send one.

## What happens today

- **The server keeps the parsed answer as it came.** In `api/analyze.ts`, after `JSON.parse`, `analysisResponseSchema.safeParse(parsed)` (`api/_lib/validation/snapshot.ts`) runs. On failure it increments `analyze.schema_mismatch`, logs the first 5 issues ("Analysis response schema mismatch — persisting raw parsed output"), and sets `analysis = parsed as AnalysisResponse`.
- **That copy is saved and sent.** `saveAnalysis` writes it to `analyses.full_response` (JSONB, `CHECK (jsonb_typeof(full_response) = 'object')`). The NDJSON line `{ analysis, raw: text, model }` carries it to the browser.
- **An answer that follows the prompt fails the strict parse** (by reading). The prompt's response format in `api/_lib/analyze-prompts.ts` gives `entryPlan.entry1` a `timing` and no `condition`, and `entry2`/`entry3` a `condition` and no `timing`, while `entryStep` in the strict schema requires both. The entry and midday examples in `api/_lib/analyze-calibration.ts` have the same shape. So the fallback above may run on most live answers. How many stored rows have this shape is measured in Phase 0.
  - The end of `<response_format>` also says "If any field is not applicable, set it to null rather than omitting it." So a prompt-following answer can hold `null` in a field the strict schema requires as a string, such as an entry step's `condition` or a `NO HEDGE` hedge's `estimatedCost`. Those fields were nullable until `980681eaa` (2026-03-26), under structured outputs, which `f188b3846` removed the same day.
- **An answer that isn't an object** (by reading):
  - a JSON `null` reaches the `!analysis` branch and gets its error line;
  - an array, string or number is cast like an object. Its INSERT fails the `CHECK` on each attempt, and the browser is sent it as `analysis`.
  - The "502" is `done({ status: 502 })` for the metric; the HTTP status stays 200. `runAttempt` in `src/hooks/useChartAnalysis.ts` treats any `data.error` outside 4xx as retryable, so the retry prompt fires.
- **The browser doesn't check it.** `useChartAnalysis` (`runAttempt`) calls `setAnalysis(data.analysis)` and stores it in `lastAnalysisRef`. Its `partial` outcome, raw text with no `analysis`, never happens: the server's only reply without `analysis` is the error line.
- **The card crashes on some shapes.** Checked 2026-12-31 by a verifier, with a jsdom render of the real `ErrorBoundary` and `AnalysisResults` on made-up data:
  - On arrival: a wrong-typed `strikeGuidance.adjustments`, `entryPlan.noEntryConditions` or `review.lessonsLearned`, or a missing `risks`.
  - By reading only: `directionalOpportunity.signals` and a missing `keyLevels` (`DirectionalOpportunity.tsx`).
  - On expanding "Position Management Rules": a string `managementRules.stopConditions` (`ManagementRules.tsx` passes it to `BulletList`, which calls `.map`), or an array of non-strings.
  - The `ErrorBoundary` around the "Chart Analysis" `LazySection` in `src/App.tsx` then shows "Chart Analysis failed to render." It has no reset, so the result, the uploaded screenshots and the tab's previous recommendation are gone until a reload.
- **Some values show wrong without crashing** (by reading):
  - `EndOfDayReview.tsx` shows a falsy `wasCorrect` as the red "Recommendation was incorrect";
  - `AnalysisResults.tsx` titles the hedge section `Hedge: ${recommendation}`, and `SummaryCard.tsx` shows a caution chip whenever `recommendation !== 'NO HEDGE'`;
  - `confidenceColor` (`analysis-helpers.ts`) and the direction color in `DirectionalOpportunity.tsx` fall to red for anything unrecognized;
  - `SummaryCard.tsx`, `EntryPlan.tsx` and `getPreviousRecommendation` (`api/_lib/db-analyses.ts`) print an entry step's `delta` and `sizePercent` unguarded; `buildPreviousRecommendation` (`src/utils/analysis.ts`) prints its `delta`. `getPreviousRecommendation` drops the Entry 1 line when `sizePercent` is falsy.
  - `buildPreviousRecommendation` also prints `Delta: ${suggestedDelta}` and `Hedge: ${recommendation} — ${description}` unguarded. `getPreviousRecommendation` prints the `hedge` column, which holds only `hedge.recommendation`, as `Hedge: … ?? 'N/A'`.
  - `SummaryCard.tsx` prints `suggestedDelta` in its "Δ" chip, and gates both the hedge chip and the "Hedge: {description}" line on the same `recommendation !== 'NO HEDGE'`.
- **History fails a whole date.** `AnalysisHistory` parses `GET /api/analyses?date=` with `analysesResponseSchema` (`src/components/ChartAnalysis/analyses-schema.ts`), which is `z.object({ analyses: z.array(analysisEntrySchema) })`.
  - One row whose `analysis` fails `analysisResultSchema` (not exported today) fails the reply, and the panel captures "analyses response failed schema validation" and shows its error for the date.
  - `analysisResultSchema` checks every key of `chartConfidence`, while the strict schema ignores keys it doesn't name. So a row can pass the strict parse and still fail history.
  - `api/analyses.ts` passes `full_response` through as stored.
- **Older rows fail today's strict schema, for several reasons** (commit dates from `git log`):
  - `e58e1f535` (2026-04-06) and `b47a98017` (2026-04-16) added required `chartConfidence` keys, so a row saved before them lacks those keys. History takes such a row: its `chartConfidence` is a record, and `ChartConfidenceGrid` skips a missing or `null` entry.
  - `980681eaa` (2026-03-26) made an entry step's `timing` and `condition`, and the hedge's `description` and `estimatedCost`, non-nullable. Rows from 03-25 and 03-26 can hold `null` there.
  - The schema first appears in `da1e34ae0` (2026-03-25); `api/analyze.ts` and the `analyses` table date from 2026-03-14 (`edde62a8f`, `cdebc37ef`). Rows from 03-14 to 03-25 have an unknown shape.
- **Server readers take `full_response` as stored:**
  - the readers are `api/cron/curate-lessons.ts`, `api/cron/fetch-outcomes.ts`, `api/journal.ts`, `api/_lib/analyze-calibration.ts`, `api/_lib/build-features-labels.ts`, `api/_lib/embeddings.ts`, `api/_lib/lessons.ts`, `getPreviousRecommendation` in `api/_lib/db-analyses.ts`, `scripts/_lib/analysis-summary.mjs` and `scripts/backfill-analysis-embeddings.mjs`;
  - the list comes from a grep for `full_response` over `api/`, `scripts/`, `src/` and `ml/src/`, tests excluded;
  - `fetch-outcomes.ts` casts `review.wasCorrect` with `::boolean`. By reading, one stored string that isn't a boolean word fails that whole query.
- **The columns take what the Neon driver sends as text.** `getDb()` is the `@neondatabase/serverless` HTTP driver, whose `prepareValue` sends every parameter as text: a number by `toString()`, an object as its JSON, an array as an array literal.
  - `structure` and `confidence` are `TEXT NOT NULL`. A missing or `null` one fails the INSERT on each of `DB_SAVE_ATTEMPTS`, and the analysis is sent but not saved. A number, boolean, object or array saves as its text.
  - `suggested_delta` is `INTEGER NOT NULL`, and `saveAnalysis` stores `suggestedDelta ?? 0`. The string `"8"` saves as `8`; `"8-10"`, `"8Δ"` and any non-numeral fail the INSERT (`22P02`, checked in pglite).
- **A fractional delta fails the save, and it passes the strict schema.** Checked 2026-12-31 by a verifier that ran the real `saveAnalysis` through the Neon driver into pglite.
  - The driver sends `8.5` as the text `'8.5'`, and Postgres rejects that for an INTEGER (`22P02`). `withDbRetry` doesn't retry it; the loop tries `DB_SAVE_ATTEMPTS` times, and the analysis is sent unsaved.
  - The same value would fail again in `day_labels.suggested_delta` (INTEGER): `extractLabelsForDate` in `api/_lib/build-features-labels.ts` copies it from `full_response`. `api/cron/build-features.ts` catches that per date, captures it, and the date gets no labels.
  - The prompt shows `"suggestedDelta": 8` but never says the delta must be whole. Whether it has happened is unknown.
- **An exhausted save raises no Sentry issue.** `analyze.ts` records `metrics.dbSave('analyses', false)` and logs "analyze DB save exhausted all retries". That line reaches Sentry Logs through the Vercel drain (`api/_lib/logger.ts`), but no issue is raised. Nothing in the reply says the answer wasn't saved.
- **How often:** unknown. Searched 2026-12-31 in org `no-org-jc`:
  - Issues, last 90 days: none match "is not a function", "Cannot read properties of undefined" or "failed schema validation" (the history panel's capture).
  - Logs, last 30 days: no "schema mismatch" or "exhausted all retries" line, though 54 lines matching "analyze" arrived. If the prompt's shape fails the strict parse, this suggests few or no analyze calls in that window; the log doesn't say which.
  - Metrics, last 90 days: `analyze.schema_mismatch` counts 0. So do `analyze.request` and `db.save` for `analyses`, so the metric is no evidence either way.
  - The stored rows are measured in Phase 0.
- **History of the problem:** `boundary-validation-spec-2026-04-09.md` ("Claude response") predicted these crashes. `api-folder-review-2026-04-27.md` records a try at a 502 that was reverted because the `SAMPLE_ANALYSIS` fixture in `api/__tests__/analyze.test.ts` was out of date.

## The repair

`repairAnalysis(parsed, mode)` in a new module, `api/_lib/validation/analysis-repair.ts`, takes a plain object and returns `{ analysis, repairedFields, saveable }`. `analysis` carries the same list at its top level, always, `[]` included.

- **`repairedFields` is a merge, done inside the repair.** The output list is the input's own `repairedFields` (its string items, if it's an array) plus the paths this call replaced, without repeats, in that order.
- **The save path strips two keys first.** Before it repairs, `api/analyze.ts` deletes any `repairedFields` and `notSaved` the model wrote. They carry meaning only when the server sets them, so a model-written one would put a false note on the card or in history. A stored row keeps its list, and the read merges onto it.
- **Absent and `[]` mean the same to readers:** no note.

**When it runs:**

- **On the save path** (Phase 2), only when the strict parse fails. A valid answer is saved and sent exactly as today, with no `repairedFields` key (absent).
- **On the history read** (Phase 3a), only for a stored row that fails the strict parse.
  - A row that passes is sent as stored. That means the stored object, not the parse's output, because the strict `z.object` strips unknown keys, `repairedFields` among them.
  - A row that fails is sent as the repair returns it, its list merged as above.
  - So a stored malformed row, such as one with a string `stopConditions`, gets its note. A row that only lacks later `chartConfidence` keys, or carries the prompt's own entry-step shape, comes back with `repairedFields: []` (rules 4 and 5).
- **Repairing twice changes nothing.** A repaired answer can still fail the strict parse (`wasCorrect: null`, for one), so the read repairs it again on every load. Because the merge is inside the repair, a test can pin that `repairAnalysis(repairAnalysis(x).analysis)` returns the same `analysis`, `repairedFields` included.
- **An answer that follows the prompt lists nothing.** A test feeds the three calibration examples and the prompt's `entryPlan` example to the repair and expects `repairedFields: []`.
  - The test takes each example's JSON from the text `getCalibrationExample(mode)` returns, after its "Correct output:" line, so `analyze-calibration.ts` doesn't change.
  - It also feeds the same examples with the entry-step `timing` or `condition` each leaves out, and a `NO HEDGE` hedge's `description` and `estimatedCost`, written as `null`, because the prompt asks for `null` over a missing field.
  - If a field the rules don't name keeps that from holding, the builder stops and reports it, because the note would show on ordinary answers. Phase 0's run on the stored rows is the wider check of the same thing.

**What counts as what:**

- An **object** is a plain object: not `null`, not an array.
- A value is **replaced** only when the output differs from the input. A missing field differs from any value it's given.

Rules, by the field's type in `analysisResponseSchema`:

1. **A list of strings** (`observations`, `risks`, `strikeGuidance.adjustments`, `managementRules.stopConditions`, `entryPlan.noEntryConditions`, `directionalOpportunity.signals`, `review.lessonsLearned`):
   - an array keeps its string items. Its other items, by owner answer A:
     - a number or boolean becomes its text, by `String()`;
     - an object or array becomes its JSON;
     - a `null` is dropped;
   - a string becomes a one-item list;
   - anything else, or a missing value, becomes `[]`.
2. **A list of objects** (`imageIssues`): items that fail their own schema are dropped. A non-array becomes `[]`.
3. **An object** (`strikeGuidance`, `managementRules`, `entryPlan`, `directionalOpportunity`, `hedge`, `review`, and the nested `straddleCone`, `entry1`–`entry3`, `keyLevels`, `recommendationChain` and its `entry`/`midday`):
   - one that is present is repaired field by field, not dropped;
   - a non-object becomes `null` where the schema allows it. `keyLevels` doesn't allow it, so it becomes all three fields `null`;
   - a string `hedge` is kept, by owner answer A:
     - one that equals a `hedge.recommendation` value, such as `"NO HEDGE"`, becomes that `recommendation`, with the other fields `''`;
     - any other becomes the `description`, with `recommendation` `null`.
4. **`chartConfidence`:**
   - a non-object becomes `{}`;
   - every key, named in the schema or not, gets the entry rule. An entry that isn't an object becomes `null`. One that is keeps its fields, each repaired: `signal` and `note` become `''` when they aren't strings, and `confidence` follows rule 8;
   - a named key that's missing stays missing and isn't listed. Rows saved before the key existed lack it, and the grid skips it.
5. **A string:** a non-string becomes `null` where the schema allows it, else `''`. Two exceptions, both the prompt's own shapes, and neither is listed:
   - an entry step's missing `timing` or `condition` stays missing, because the prompt's format leaves one of them out of each step;
   - a `null` where the schema requires a string becomes `''`, because the prompt asks for `null` when a field doesn't apply (What happens today). Author's call, which Phase 0 tests on the stored rows: a `null` there means "not applicable", not malformed.
6. **A number** (`suggestedDelta`, `straddleCone.upper`/`lower`, `sizePercent` and `delta` in an entry step):
   - a string that matches `^\s*[+-]?\d+(\.\d+)?\s*$` becomes `Number()` of it: `"8"`, `" 8"`, `"+8"`, `"8.5"`, `"-3"`. The pattern takes surrounding spaces and a sign because Postgres integer input does, so a value that saves today, such as `" 8"` or `"+8"`, still saves. Reading an exact numeral is no guess;
   - any other string, such as `"8Δ"`, `"8-10"`, `".5"` or `"1e3"`, and any other non-number, becomes `null`;
   - a fraction is kept. The columns round it (Phase 0a); the answer shows what the model wrote.
7. **A boolean** (`review.wasCorrect`): a non-boolean becomes `null`.
8. **An enum:**
   - `mode` outside `entry`/`midday`/`review` becomes the call's mode when that is one of the three, else `'entry'`;
   - any other enum keeps a string that isn't one of its values, so the card shows what the model wrote. That is what's saved today;
   - a non-string becomes `null`, except the top-level `structure` and `confidence`, which become `'UNKNOWN'` (owner answer B);
   - "top-level" matters: four nested enums share those names, `directionalOpportunity.confidence`, each `chartConfidence` entry's `confidence`, and `recommendationChain.entry`/`.midday`'s `structure`. A non-string in one of those becomes `null`, like any other enum, and doesn't touch `saveable`. Nothing in `src/` reads `recommendationChain`, and the history schema doesn't name it.
9. **Keys the schema doesn't name** are kept as they came, except inside `chartConfidence` (rule 4) and the two server keys, `repairedFields` (merged, above) and `notSaved` (which the save path strips and the repair never sets).

**`saveable` is false**, and the answer is sent but not saved (Phase 2), when either holds:

- the top-level `structure` or `confidence` became `'UNKNOWN'` (owner answer B);
- a `suggestedDelta` that was present and not `null` became `null`. Author's call: such a save fails today, and saving it as `0` would tell the next call "Delta: 0Δ" as if the model had said so. A numeral string such as `"8"` becomes `8` and saves.
- A missing or `null` `suggestedDelta` is different: the schema allows `null` (a SIT OUT), so it stays `null`, isn't listed, and saves as `0` through `saveAnalysis`'s `?? 0`. That's today's behavior, kept.

**What `repairedFields` lists:** the dotted path of each field the repair replaced, with no list indexes, such as `managementRules.stopConditions`, `chartConfidence.zeroGamma` or `imageIssues`. It lists:

- a present value it replaced, and a list it changed (an item dropped or turned into text);
- a required field that was missing and got filled (`''`, `[]`, `{}`, `null`, `'UNKNOWN'`, the call's `mode`);
- `(wrapper)`, first, when `api/analyze.ts` took the answer out of a one-item list (owner answer D, Phase 2). The note shows it as "the answer came wrapped in a list".

It doesn't list:

- an optional key that's absent (`directionalOpportunity`, `pressureAnalysis`, `chartConfidence.deltaPressure` and `.charmPressure`, `review.recommendationChain`). It stays absent;
- a missing field the schema allows to be `null`, such as `hedge` or `periscopeNotes`. It becomes `null`, which the card already shows as no block;
- a named `chartConfidence` key that's missing (rule 4), an entry step's missing `timing` or `condition`, or a `null` in a required string (rule 5);
- a value the repair left as it was, `null` included.

The repaired object carries `repairedFields` at its top level. It's saved in `full_response`, so history shows the same note later. Readers that don't know the key ignore it: `z.object` strips it, and the SQL readers name their fields.

**Two contracts, each pinned by a test:**

- **No drift.** A field added to `analysisResponseSchema` that the repair doesn't cover fails a test. The builder picks the mechanism: a lenient schema built beside the strict one with a key-parity test, or a repair that walks the strict schema.
- **Readers accept every output.**
  - The malformed inputs live in one table, `api/__tests__/fixtures/malformed-analyses.ts` (Phase 2). It feeds both the repair's own test and the contract test (Phase 3c).
  - For every input, the repaired output passes the history row schema `analysisResultSchema`, exported from `analyses-schema.ts` for the test.
  - It also renders in `AnalysisResults` without throwing, with every collapsible section opened, because the `stopConditions` crash happens on expand.
  - Where the history schema disagrees today, it changes to accept the repair's value; the repair's rules don't yield. The known cases:
    - `review.wasCorrect: null` (today `z.boolean()`);
    - `null` in `hedge.recommendation`, `directionalOpportunity.direction` and `.confidence` (today `z.string()`);
    - `null` in a `chartConfidence` entry's `confidence` (today `z.string()`), and a `chartConfidence` entry that fails at all, which becomes `null` (`.nullish().catch(null)`).
  - What each `null` shows is set in Phase 1, so it's right, not just crash-free.

## Phases

### Phase 0: measure the rules on the stored rows (read-only, no code shipped)

The rules above pick which values to replace and which to list. Under the owner rule of 2027-01-01 they run on the data before the next review, and the doc records what they took, what they missed and their near misses. The data isn't on disk yet, so this phase fetches it.

- **Export.** Between 05:00 and 18:00 CT, a read-only script selects `id, date, entry_time, mode, created_at, full_response` from every `analyses` row and writes them to `docs/tmp/analyze-repair-2027-01-01/rows.json`. It's untracked, and it's real trading data, so no test may copy from it.
- **Run 1, before the next review:** for every row, `analysisResponseSchema.safeParse` and history's `analysisResultSchema.safeParse`, tallied by path (indexes dropped), issue code and received JSON type, with each row's date range per path. Then the doc records, per tallied path, which rule acts on it and whether the rule lists it. It also records:
  - every row that follows the prompt's shape but would still be listed, the case that puts the note on ordinary answers;
  - every `null` in a required string, by path, since rule 5 reads those as "not applicable";
  - every value rules 6 and 8 would turn into `null` or `'UNKNOWN'`, with the values themselves, since those decide `saveable`;
  - the rows the history read would repair, and the rows open question 2's Phase 5 would rewrite.
- **Run 2, during Phase 2:** the built `repairAnalysis` runs on the same export, and its `repairedFields` and `saveable` per row must match run 1's record. A row where they differ stops the build until the doc or the code is fixed.
- **Re-runs (owner rule, 2027-01-01):** any change to a rule after a run means a new run, and the last one comes right before the review, and right before the build when a fix came after the review. The doc's numbers come from its final text.
- The script lives with its output in `docs/tmp/`, not in `scripts/`: it's a one-off measurement, not shipped code. It reads `DATABASE_URL` from `.env.local` and runs only `SELECT`.
- This replaces the SQL counts planned in `docs/tmp/follow-ups/2027-01-01-analyses-mode-and-shape-counts.md` for this spec, because `jsonb_typeof` and `?` can't see several shapes the rules act on (an array of non-strings, a numeral string, a `null` in a required string, an off-list `mode`). That file keeps its counts for the previous-recommendation spec.

**Run 1 result (2027-01-01, export 16:00 CT, read-only).** 251 rows (ids 1–263; 12 ids absent, cause not looked into), 63 dates from 01-02 to 07-24, saved 03-15 to 07-24 CT. Modes: midday 127, entry 65, review 59. The tallies and every row id are in the untracked `docs/tmp/analyze-repair-2027-01-01/tally.md`; a second walk without Zod agreed on every `null`.

- `analysisResponseSchema` passes 1 row (257, a review). History's `analysisResultSchema` passes all 251, so today no stored row hides a date.
- No row's top level is a non-object, no enum holds an off-list string, no `structure`, `confidence` or `suggestedDelta` is of the wrong type, and no row carries `repairedFields` or `notSaved`.
- No row shows today's prompt: the newest was saved 07-24, and the prompt files have changed since. The calibration-example test in Phase 2 is the check for today's answers.

Each tallied path, the rule that acts on it, and whether it lists:

| Path                                                                                                                                                                                                                                                                                        | What's stored | Rows                                                | Rule                | What the repair does          | Listed  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | --------------------------------------------------- | ------------------- | ----------------------------- | ------- |
| 15 named `chartConfidence` keys (`deltaFlow`, `marketInternals`, `netGexHeatmap`, `nopeSignal`, `zeroGamma`, `futuresContext`, `darkPool`, `ivTermStructure`, `overnightGap`, `pinRisk`, `skew`, `spxCandles`, `vannaExposure`, `periscopeCharm`, `aggregateGex`, `netCharm`, `spxNetFlow`) | missing       | 64–239 each, dates 01-02 to 04-16                   | 4                   | nothing                       | no      |
| `entryPlan.entry1.condition`, `entry2.timing`, `entry3.timing`                                                                                                                                                                                                                              | missing       | 193, 191, 184                                       | 5, first exception  | nothing                       | no      |
| `entryPlan.entryN.delta` (11, 30, 39), `entry2.sizePercent` (2)                                                                                                                                                                                                                             | `null`        | 45 rows, 82 values                                  | 6                   | nothing (`null` stays `null`) | no      |
| `entryPlan.entry3.structure` (31), `entry2.structure` (19), `entry3.note` (3), `hedge.estimatedCost` (2)                                                                                                                                                                                    | `null`        | 33 rows, 55 values                                  | 5, second exception | `null` becomes `''`           | no      |
| `imageIssues`                                                                                                                                                                                                                                                                               | missing       | 3 (ids 228, 253, 259; midday; saved 04-08 to 04-21) | 2                   | `[]`                          | **yes** |

The four lists:

- **Prompt-shaped rows that would still be listed: none.** The 3 rows listed for `imageIssues` left out a field the prompt asks for in every answer ("Set imageIssues to an empty array [] if all images are usable", in the prompt since `844b4fa92`, 03-14). 248 of 251 rows carry it.
- **`null` in a required string: 55 values in 33 rows, saved 03-15 to 03-27.** Rule 5's reading holds on them. Every `null` `structure` sits on an unused step whose `delta` is also `null`, with no exception. Both `null` `estimatedCost` values sit on a `NO HEDGE` answer. The 30 `null` deltas beside a non-null `structure` are midday steps about a position already on or being closed ("FILLED", "Close existing position"), where a delta doesn't apply.
- **Values rules 6 and 8 would turn into `null` or `'UNKNOWN'`: none.** The 82 number-path faults are all `null` already and stay `null`. So every row's repair is `saveable`.
- **Rows the history read would repair: 250** (every row but 257). It lists something on 3 of them (`imageIssues`) and returns `repairedFields: []` on the other 247. The rows Phase 5 would rewrite: none (open question 2).

Run 2 checks the built repair against this: `repairedFields` is `['imageIssues']` on ids 228, 253 and 259 and `[]` on the other 250 rows, and `saveable` is true on all 251.

### Phase 0a: the columns take a fractional delta (4 files)

- `api/_lib/db-analyses.ts`: `saveAnalysis` binds `Math.round(suggestedDelta)` to `suggested_delta` only when it's a finite number, so `8.5` saves as `9`. Anything else binds as today: `null` and missing as `0`, and any other value as it is, so a save that fails today still fails. That matters between Phase 0a and Phase 2, when the value isn't repaired yet: `Math.round(true)` is `1` and `Math.round("")` is `0`, so rounding everything would start saving values that fail today.
- `api/_lib/build-features-labels.ts`: `extractLabelsForDate` rounds `suggested_delta` the same way, only for a finite number, still `null` for `null`.
- Tests in `api/__tests__/db-analyses.test.ts` and `api/__tests__/build-features-labels.test.ts`: `8.5` binds `9`, `8` binds `8`, `null` binds `0` and `null` respectively, and `true` and `""` bind as they are.
- Author's calls:
  - round to nearest, not down. The columns are summaries, read by history's list, the journal, the previous-recommendation line, the embeddings and the ML labels;
  - `full_response` keeps `8.5`, and the card, which reads `full_response`, shows it. History's header (`AnalysisHistoryItem.tsx`) reads the column, so the same run shows 9Δ in the header and 8.5Δ in the card. The live embedding says 8.5 and the settlement cron's re-embedding says 9. That's accepted: no fractional delta has been seen.

### Phase 0b: an exhausted save raises a Sentry issue (2 files)

- `api/analyze.ts`: an exhausted save also calls `Sentry.captureMessage` at level `error`, with the last error's message, beside today's metric and log line.
- `api/__tests__/analyze.test.ts`: a save that rejects on every attempt is captured once, and a fractional delta is saved.

### Phase 1a: the card shows a `null` grade, confidence or direction as neutral (5 files)

- `src/types/analysis.ts`: `review.wasCorrect` becomes `boolean | null`, along with the other `null`s in the contract's list.
- `src/components/ChartAnalysis/EndOfDayReview.tsx`: a `null` `wasCorrect` shows "Not graded" in a neutral color, not the red "incorrect".
- `src/components/ChartAnalysis/analysis-helpers.ts`: `confidenceColor` takes `string | null`, and `null` is neutral, not the LOW red.
- `src/components/ChartAnalysis/DirectionalOpportunity.tsx`: a `null` `direction` is neutral, not the LONG PUT red.
- Their test: each `null` renders neutral, and "Not graded" shows.

### Phase 1b: the card shows a `null` hedge recommendation and entry figures (4 files)

- `src/components/ChartAnalysis/AnalysisResults.tsx`: a `null` `hedge.recommendation` titles the section "Hedge", not "Hedge: null".
- `src/components/ChartAnalysis/SummaryCard.tsx`:
  - the hedge chip shows only when `hedge.recommendation` is a string other than `'NO HEDGE'`, so a `null` one shows no chip;
  - the "Hedge: {description}" line gets its own condition, a non-empty `description` with a recommendation other than `'NO HEDGE'`. Today it shares the chip's condition, and for a string hedge (rule 3) the description is all that's left, so sharing it would hide the text owner answer A keeps;
  - a `null` `suggestedDelta` hides the "Δ" chip, instead of showing a lone "Δ";
  - a `null` straddle-cone bound shows "—" in its place, and the line hides when both are `null`;
  - a `null` entry-1 `delta` or `sizePercent` shows "—" in its place, and the line stays.
- `src/components/ChartAnalysis/EntryPlan.tsx`: the same "—" for each entry step's `delta` and `sizePercent`.
- Their test: each case above.

### Phase 1c: the previous-recommendation text takes the repair's `null`s (4 files)

- `getPreviousRecommendation` in `api/_lib/db-analyses.ts`:
  - the Entry 1 line stays when `sizePercent` is `null`, and a `null` `delta` or `sizePercent` reads "—", not "nullΔ";
  - when the `hedge` column is `null` and `full_response.hedge.description` is a non-empty string, the line reads `Hedge: <description>`, not `Hedge: N/A`, because a string hedge (rule 3) keeps only its description.
- `buildPreviousRecommendation` in `src/utils/analysis.ts`:
  - a `null` entry-1 `delta` reads "—";
  - a `null` `suggestedDelta` reads `Delta: —`, not `Delta: null`;
  - a `null` `hedge.recommendation` reads `Hedge: <description>`, not `Hedge: null — …`.
- Tests in `api/__tests__/db-analyses.test.ts` and `src/__tests__/utils/analysis.test.ts`.
- Its output goes into the prompt outside the cached block, so the `analyze-prompt-reviewer` agent reviews it too.

### Phase 2: repair on the live path (5 files)

- `api/_lib/validation/analysis-repair.ts` (new): `repairAnalysis` and its result type.
- `api/__tests__/fixtures/malformed-analyses.ts` (new): the malformed-input table. It has one case or more per rule, each with the call's mode, the expected `repairedFields` and `saveable`, all made-up data.
- `api/__tests__/validation/analysis-repair.test.ts` (new, written first):
  - the table;
  - the listing rules, including what isn't listed;
  - repairing twice changes nothing, the merged `repairedFields` included;
  - an input that already carries `repairedFields` comes back with that list first and this call's paths after it, without repeats;
  - an answer that follows the prompt lists nothing, with the prompt's `null`s and without;
  - the no-drift test;
  - a valid answer comes back unchanged with `repairedFields: []`, though `analyze.ts` never calls the repair for one.
- `api/analyze.ts`:
  - after `JSON.parse`, a one-item array whose item is a plain object is unwrapped (owner answer D). The object always goes through the repair, even when it passes the strict parse, and `(wrapper)` goes first in its `repairedFields`, so the card says why;
  - any other value that isn't a plain object (a longer array, an array of a non-object, a string, number, boolean or `null`) gets its own path: a metric `analyze.not_object`, a Sentry capture naming the JSON type, and the error line with its own text, "The analysis came back in an unreadable shape. Try again.", so the browser's retry fires. Today's parse-failure path says the stream was "corrupted in transit" and counts `analyze.stream_corruption`, which would mislabel it;
  - before the strict parse, any `repairedFields` or `notSaved` the model wrote is deleted (The repair);
  - on a failed strict parse, `analysis = repairAnalysis(parsed, mode).analysis`, with the metric and the warning kept. The warning also logs `repairedFields`;
  - when `saveable` is false, the answer isn't saved:
    - no save attempt, so no `metrics.dbSave`. A metric `analyze.save_skipped` and a warning instead;
    - the embedding is skipped too, because it updates the saved row;
    - the dark-pool snapshot is still saved. `saveDarkPoolSnapshot` doesn't depend on the analysis row, but it takes the `snapshotId` that the save loop reads from `market_snapshots`. So on a skipped save that same `SELECT id FROM market_snapshots …` runs once, outside the loop, then the snapshot is saved, with its own try and warning as in the loop;
    - an exhausted save keeps today's behavior: no dark-pool row, because the loop's failure may be the database itself;
    - the browser's `onAnalysisSaved` and `onModeCompleted` run as today, because the answer was shown;
  - an answer that wasn't saved, skipped or exhausted, is sent with `notSaved: true` inside `analysis`. It's set only on the reply, after the save, so it's never stored, and history never shows it;
  - the NDJSON line is otherwise unchanged; the flags travel inside `analysis`.
- `api/__tests__/analyze.test.ts`:
  - a schema-failed answer (a string `stopConditions`, a missing `risks`, a `mode` of `'other'`) is saved and sent repaired, with `repairedFields` naming those paths and the metric incremented;
  - an answer with a numeric `structure` is sent with `'UNKNOWN'` and `notSaved: true`, `saveAnalysis` isn't called, and the dark-pool snapshot is still saved;
  - an answer with `suggestedDelta: "8-10"` is sent with `null` and `notSaved: true`, and not saved; one with `"8"` is saved with `8`;
  - an exhausted save is sent with `notSaved: true`;
  - an answer wrapped in a one-item array is saved and sent unwrapped, with `(wrapper)` first in `repairedFields`, including one whose object is valid;
  - a two-item array, a string and a number each get the "unreadable shape" error line and `analyze.not_object`, not `analyze.stream_corruption`;
  - a model-written `repairedFields: ['x']` or `notSaved: true` is neither stored nor sent;
  - a valid answer is saved and sent unchanged.
  - Fixtures that fail the strict schema today now come back repaired, so assertions on them may change. Update those assertions, not the rules. This is the fixture debt that sank the April try.

### Phase 3a: repair on the history read (2 files)

- `api/analyses.ts`: each query that sends `full_response` follows "When it runs" above, with the row's stored `mode` as the call's mode. Nothing is written back.
- `api/__tests__/analyses.test.ts`:
  - a date holding one malformed row and one valid row returns both;
  - the malformed one comes back repaired, its `repairedFields` the stored list plus this read's paths;
  - the valid one comes back as stored, unknown keys included;
  - a row that only lacks a later `chartConfidence` key comes back with `repairedFields: []`.

### Phase 3b: the card notes a repaired or unsaved answer (3 files)

- `src/types/analysis.ts`: `AnalysisResult` gains `repairedFields?: string[]` and `notSaved?: boolean`.
- `src/components/ChartAnalysis/AnalysisResults.tsx`: a short note at the top of the card.
  - When `repairedFields` is non-empty, for example: "Part of this answer came back malformed. 2 fields were replaced and may be empty: management stop conditions, risks." It names at most 5 fields, then "and N more", because a row from before 2026-03-25 may list many. The builder maps paths to readable names.
  - When `notSaved` is set: "This answer wasn't saved, so it won't appear in history."
- Its test: each line shows only when its flag is set; the cap.

### Phase 3c: history drops one bad row, not the date (5 files)

- `src/components/ChartAnalysis/analyses-schema.ts`:
  - export `analysisResultSchema`;
  - accept `repairedFields`, and the values in the contract's list;
  - make each `chartConfidence` entry `.nullish().catch(null)`, so one odd entry can't fail a row that passed the strict parse;
  - parse each row on its own, so a row that still fails is left out instead of failing the reply.
- `src/components/ChartAnalysis/AnalysisHistory.tsx`:
  - show the rows that passed, with a line such as "1 run on this date couldn't be shown" when any were left out;
  - a reply that dropped rows is still captured, once, naming the dropped rows' ids and the count. Today's capture is for the whole reply;
  - a failed reply (not the expected object, or a failed fetch) still shows the panel's error, as today.
- `src/__tests__/components/analyses-schema.test.ts`: one malformed row among good ones leaves the good ones, a repaired row passes, and an unknown `chartConfidence` key with a bad entry doesn't fail its row. Add the `AnalysisHistory` test for the line and the capture.
- `src/__tests__/components/analysis-repair-contract.test.tsx` (new): the second contract over the fixture table. A src test may import from `api/`; `src/__tests__/session-quality.test.ts` already imports `api/_lib/lottery-finder`.

### Phase 4: each analysis view has its own boundary (open question 3; 5–6 files)

- **The live answer.** `src/components/ChartAnalysis/index.tsx` wraps `<AnalysisDisplay>` in its own `ErrorBoundary`, with a `label` such as "This analysis".
  - It's keyed so it remounts when a new analysis arrives: `ErrorBoundary` has no reset, and a new `key` is how React resets one.
  - The key is a counter that `useChartAnalysis` (`src/hooks/useChartAnalysis.ts`) bumps on each `setAnalysis`. That's a hook state change, so its test is written first.
- **A stored answer.** `src/components/ChartAnalysis/AnalysisHistory.tsx` wraps each history item's expanded view in its own `ErrorBoundary`, keyed by the row's `id`. Today a render bug in one stored answer takes down the whole "Analysis History" section, whose boundary has no reset, until a reload.
- A crash from a future bug then costs one answer's view. The screenshots, the controls, the other history rows and the previous recommendation stay, and the next answer or the next date clears it.
- The `LazySection` boundaries around "Chart Analysis" and "Analysis History" in `src/App.tsx` (`src/components/LazySection.tsx` wraps each panel in an `ErrorBoundary`) stay as the outer backstops.
- Files: `index.tsx`, `useChartAnalysis.ts` and its test, `AnalysisHistory.tsx`, and the component test. The builder names the existing test files it extends.
- Test: a live child that throws shows the fallback inside the section, and a new analysis clears it. A history item that throws shows its fallback in place, and the other items still render.

## Data dependencies

- **No migration, env var or endpoint.** `repairedFields` lives inside the existing `full_response` JSONB, and `notSaved` is never stored.
- **The stored rows, measured in Phase 0** (Neon read only 05:00–18:00 CT). Its run 1 sizes open question 2 and tests rules 5, 6 and 8 and the listing rules before the next review. Its run 2 checks the built repair against run 1.
- **The data isn't on disk** until Phase 0's export lands in `docs/tmp/analyze-repair-2027-01-01/`. It's untracked production data, so a fixture never copies from it.

## Not in scope

- The prompt and the strict schema. If `analyze.schema_mismatch` climbs, fixing the prompt is the owner's rework. So is telling the model the delta must be whole, and so is the mismatch between the prompt's entry steps and `entryStep`.
- A raw-text fallback view. With the repair, every object answer yields one to show, and anything else gets the error line. The `partial` outcome in `useChartAnalysis` stays unreachable; removing it is out of scope.
- `upsertLabels`' per-column `COALESCE` in `build-features-labels.ts`. It can pair an earlier review's grade with a later review's structure on the same date. That already happens for a review with no `wasCorrect`, and after Phase 2 it also happens for one whose `wasCorrect` was repaired to `null`. Reported to the owner as its own item.
- `api/journal.ts` and the other server readers. They get repaired rows from Phase 2 on. Old rows stay as stored unless open question 2 says otherwise.

## Open questions

**Answered by the owner (A–C 2026-12-31, D 2027-01-01):**

- **A. Non-string exit items and a string hedge:** keep them as text (rules 1 and 3), not dropped. The author added two details: a `null` item is dropped, and a string hedge that names a recommendation becomes that recommendation.
- **B. A `structure` or `confidence` that isn't a string:** send the answer with `'UNKNOWN'` and don't save it (rule 8, `saveable`). The owner confirmed this after a correction: the first question said that save fails today, which holds only for a missing or `null` value.
  - The alternative was to save `'UNKNOWN'`. Readers that take the latest answer would pick it up: `extractLabelsForDate` in `build-features-labels.ts` would write it over a good stored label through its `COALESCE(EXCLUDED…)`, and `encode_target` in `ml/src/phase2_early.py` would map it through `STRUCTURE_MAP` to nothing. It would also reach `getPreviousRecommendation`, the lessons and the embeddings.
  - The costs of not saving:
    - for a missing or `null` value, nothing, because that save fails today;
    - for a number, boolean, object or array, a save that works today, as its text, is dropped;
    - with the previous-recommendation fix, the browser's copy is used only when the database read fails. So an unsaved entry isn't the previous recommendation for that day's midday or review call.
- **C. Owner read:** yes. The repair, the `saveable` rule and the Phase 0a rounding don't compute a number, but they decide what delta, size and exit text the card shows and what's saved.
- **D. An answer wrapped in a one-item list** (2027-01-01): unwrap it and repair it, with `(wrapper)` listed, rather than treat it as unreadable and retry the whole call (Phase 2). Any other non-object still gets the error line and the retry.

**Settled by the author (default picks):**

1. **Keep the model's original answer?** The repair replaces values, and the original isn't stored anywhere else (`raw` is sent, not saved).
   - Default: don't keep it. The warning logs the first 5 schema issues and `repairedFields`.
   - Alternative: save it under a key in `full_response`. That puts unchecked data back inside the object every reader opens.
2. **Stored malformed rows.** Phase 3a repairs them on the history read. The server readers still see them as stored.
   - Default: if Phase 0 finds any with a wrong-typed value, add a Phase 5. A one-off script rewrites each with its repaired version, with `--dry-run` first and one or two rows checked by hand before `--apply`, per the owner's backfill rule.
   - Rows that only lack a later `chartConfidence` key, or entry-step fields the prompt leaves out, aren't rewritten. Nor is a row whose repair isn't `saveable`: writing `'UNKNOWN'` into it is what answer B rules out.
   - If it finds none, no Phase 5.
   - **Answer from Phase 0 run 1 (2027-01-01): no Phase 5.** No stored row holds a value the repair replaces and lists as malformed. The stored `null`s are the prompt's "not applicable" (rule 5's `null` becomes `''` unlisted; rule 6's stays `null`), and the 3 rows missing `imageIssues` lack a field rather than carry a wrong-typed one. The history read repairs all of them on load, and no server reader names `imageIssues` or an entry step's text.
3. **The inner boundary (Phase 4).** Default: build it. With the repair in place it's a backstop for crashes nobody has found yet.

## Review

- **Owner read (answer C).** Phases 0a, 0b, 1c and 2 get a Strict review on Sonnet, repeated until it passes. Then Astra reads the diff, and the owner reads the diff of `analysis-repair.ts`, `saveAnalysis`, `getPreviousRecommendation`, `extractLabelsForDate`, `buildPreviousRecommendation` and the `analyze.ts` changes before they ship, with one example of a malformed answer and what it becomes.
- **Phases 1a, 1b and 3a to 4:** Full tier, `code-reviewer`. They change what the card and history show, not what's saved.
- **Deploys:** every phase deploys Vercel. None touches a Railway watch path.
- **Second readers:** Astra run `20261231-222347-8547` on commit `1f628051c`: 12 claims, 7 real (fixed in this revision), 1 the same as another, 2 minor, 1 wrong, 1 real in code this spec doesn't change (the `COALESCE` pairing above).
- **Spec reviews:** two on 2026-12-31, and a third on 2027-01-01 at the owner's ask (the design changed after the second). The third's verdict was "revise": 15 findings, all settled in this revision. One, the wrapped answer, went to the owner as D. Whether a fourth review runs is the owner's call; it comes after Phase 0's run 1, so the review reads the measured rules.
