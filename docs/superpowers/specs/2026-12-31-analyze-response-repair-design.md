# Analyze response repair: a malformed answer can't crash the card or hide a day

**Goal:** when the model's answer fails `analysisResponseSchema`, keep every field that's valid, replace the rest with values every reader can take, and tell the owner which fields were replaced, so no answer, live or stored, can crash the Chart Analysis card or hide a date in Analysis History.

**Owner decisions (2026-12-31):**

- "Repair on the server + tolerant history" was picked over "Browser only" and "Components guard themselves". Rejecting a malformed answer stays off the table: the comment on the fallback in `api/analyze.ts` says a 502 would force a retry mid-market.
- Open questions A, B and C below were answered the same evening.

**Order and blocker:** build this after the previous-recommendation branch (`fix/prev-rec-time-bound`, spec `2026-12-31-previous-recommendation-time-bound-design.md`) is on `main`.

- Both change `saveAnalysis` in `api/_lib/db-analyses.ts` and `api/__tests__/analyze.test.ts`, and one implementer stream runs at a time.
- That branch's push waits on the read-only counts in `docs/tmp/follow-ups/2027-01-01-analyses-mode-and-shape-counts.md` (Neon is asleep until 05:00 CT) and on the owner's go.

## What happens today

- **The server keeps the parsed answer as it came.** In `api/analyze.ts`, after `JSON.parse`, `analysisResponseSchema.safeParse(parsed)` (`api/_lib/validation/snapshot.ts`) runs. On failure it increments `analyze.schema_mismatch`, logs the first 5 issues ("Analysis response schema mismatch — persisting raw parsed output"), and sets `analysis = parsed as AnalysisResponse`.
- **That copy is saved and sent.** `saveAnalysis` writes it to `analyses.full_response` (JSONB, `CHECK (jsonb_typeof(full_response) = 'object')`). The NDJSON line `{ analysis, raw: text, model }` carries it to the browser.
- **An answer that isn't an object** (by reading, not run):
  - a JSON `null` reaches the `!analysis` branch and gets its 502;
  - an array, string or number is cast like an object. Its INSERT fails the `CHECK` on each attempt, and the browser is sent it as `analysis`.
- **The browser doesn't check it.** `useChartAnalysis` (`runAttempt`) calls `setAnalysis(data.analysis)` and stores it in `lastAnalysisRef`. Its `partial` outcome, raw text with no `analysis`, never happens: the server's only reply without `analysis` is the 502's `{ error }`.
- **The card crashes on some shapes.** Checked 2026-12-31 by a verifier, with a jsdom render of the real `ErrorBoundary` and `AnalysisResults` on made-up data:
  - On arrival: a wrong-typed `strikeGuidance.adjustments`, `entryPlan.noEntryConditions` or `review.lessonsLearned`, or a missing `risks`.
  - By reading only: `directionalOpportunity.signals` and a missing `keyLevels` (`DirectionalOpportunity.tsx`).
  - On expanding "Position Management Rules": a string `managementRules.stopConditions` (`ManagementRules.tsx` passes it to `BulletList`, which calls `.map`), or an array of non-strings.
  - The `ErrorBoundary` around the "Chart Analysis" `LazySection` in `src/App.tsx` then shows "Chart Analysis failed to render." It has no reset, so the result, the uploaded screenshots and the tab's previous recommendation are gone until a reload.
- **History fails a whole date.** `AnalysisHistory` parses `GET /api/analyses?date=` with `analysesResponseSchema` (`src/components/ChartAnalysis/analyses-schema.ts`), which is `z.object({ analyses: z.array(analysisEntrySchema) })`.
  - One row whose `analysis` fails `analysisResultSchema` (not exported today) fails the reply, and the panel captures "analyses response failed schema validation" and shows its error for the date.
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
  - `suggested_delta` is `INTEGER NOT NULL`, and `saveAnalysis` stores `suggestedDelta ?? 0`. The string `"8"` saves as `8`.
- **A fractional delta fails the save, and it passes the strict schema.** Checked 2026-12-31 by a verifier that ran the real `saveAnalysis` through the Neon driver into pglite.
  - The driver sends `8.5` as the text `'8.5'`, and Postgres rejects that for an INTEGER (`22P02`). `withDbRetry` doesn't retry it; the loop tries `DB_SAVE_ATTEMPTS` times, and the analysis is sent unsaved.
  - The same value would fail again in `day_labels.suggested_delta` (INTEGER): `extractLabelsForDate` in `api/_lib/build-features-labels.ts` copies it from `full_response`. `api/cron/build-features.ts` catches that per date, captures it, and the date gets no labels.
  - The prompt shows `"suggestedDelta": 8` but never says the delta must be whole. Whether it has happened is unknown.
- **An exhausted save raises no Sentry issue.** `analyze.ts` records `metrics.dbSave('analyses', false)` and logs "analyze DB save exhausted all retries". That line reaches Sentry Logs through the Vercel drain (`api/_lib/logger.ts`), but no issue is raised. Nothing in the reply says the answer wasn't saved.
- **How often:** unknown. Searched 2026-12-31 in org `no-org-jc`:
  - Issues, last 90 days: none match "is not a function", "Cannot read properties of undefined" or "failed schema validation" (the history panel's capture).
  - Logs, last 30 days: no "schema mismatch" or "exhausted all retries" line, though 54 lines matching "analyze" arrived.
  - Metrics, last 90 days: `analyze.schema_mismatch` counts 0. So do `analyze.request` and `db.save` for `analyses`, so the metric is no evidence either way.
  - The production counts are a pre-build step (Data dependencies).
- **History of the problem:** `boundary-validation-spec-2026-04-09.md` ("Claude response") predicted these crashes. `api-folder-review-2026-04-27.md` records a try at a 502 that was reverted because the `SAMPLE_ANALYSIS` fixture in `api/__tests__/analyze.test.ts` was out of date.

## The repair

`repairAnalysis(parsed, mode)` in a new module, `api/_lib/validation/analysis-repair.ts`, takes a plain object and returns `{ analysis, repairedFields }`. `analysis` carries the same list at its top level.

**When it runs:**

- **On the save path** (Phase 1), only when the strict parse fails. A valid answer is saved and sent exactly as today, with no `repairedFields` key.
- **On the history read** (Phase 2a), only for a stored row that fails the strict parse.
  - A row that passes is sent as stored. That means the stored object, not the parse's output, because the strict `z.object` strips unknown keys, `repairedFields` among them.
  - A row that fails is repaired. Its `repairedFields` is the stored list, if any, plus the paths this read replaced, without repeats.
  - So a stored malformed row, such as one with a string `stopConditions`, gets its note. A row that only lacks later `chartConfidence` keys lists nothing (rule 4).
- **Repairing twice changes nothing.** A repaired answer can still fail the strict parse (`wasCorrect: null`, for one), so the read repairs it again on every load. A test pins that a second repair returns the same `analysis` and lists no new path.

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
     - Author's call: a bare `"NO HEDGE"` placed in `description` would show a caution-colored hedge chip in `SummaryCard.tsx`.
4. **`chartConfidence`:**
   - a non-object becomes `{}`;
   - every key, named in the schema or not, gets the entry rule. An entry that isn't an object becomes `null`. One that is keeps its fields, each repaired: `signal` and `note` become `''` when they aren't strings, and `confidence` follows rule 8;
   - a named key that's missing stays missing and isn't listed. Rows saved before the key existed lack it, and the grid skips it.
5. **A string:** a non-string becomes `null` where the schema allows it, else `''`.
6. **A number** (`suggestedDelta`, `straddleCone.upper`/`lower`, `sizePercent` and `delta` in an entry step):
   - a string that is exactly a decimal numeral (`"8"`, `"8.5"`, `"-3"`) becomes that number. Today `"8"` saves as `8` and shows as "8Δ", and reading an exact numeral is no guess;
   - any other string, such as `"8Δ"` or `"8-10"`, and any other non-number, becomes `null`;
   - a fraction is kept. The columns round it (Phase 0a); the answer shows what the model wrote.
7. **A boolean** (`review.wasCorrect`): a non-boolean becomes `null`.
8. **An enum:**
   - `mode` outside `entry`/`midday`/`review` becomes the call's mode when that is one of the three, else `'entry'`;
   - any other enum keeps a string that isn't one of its values, so the card shows what the model wrote. That is what's saved today;
   - a non-string becomes `null`, except `structure` and `confidence`. Those become `'UNKNOWN'`, and that answer is sent but not saved (owner answer B).
9. **Keys the schema doesn't name** are kept as they came, except inside `chartConfidence` (rule 4). The repair sets `repairedFields` itself on the save path; the read path merges as above.

**What `repairedFields` lists:** the dotted path of each field the repair replaced, with no list indexes, such as `managementRules.stopConditions`, `chartConfidence.zeroGamma` or `imageIssues`. It lists:

- a present value it replaced, and a list it changed (an item dropped or turned into text);
- a required field that was missing and got filled (`''`, `[]`, `{}`, `null`, `'UNKNOWN'`, the call's `mode`).

It doesn't list:

- an optional key that's absent (`directionalOpportunity`, `pressureAnalysis`, `chartConfidence.deltaPressure` and `.charmPressure`, `review.recommendationChain`). It stays absent;
- a missing field the schema allows to be `null`, such as `hedge` or `periscopeNotes`. It becomes `null`, which the card already shows as no block;
- a named `chartConfidence` key that's missing (rule 4);
- a value the repair left as it was, `null` included.

The repaired object carries `repairedFields` at its top level. It's saved in `full_response`, so history shows the same note later. Readers that don't know the key ignore it: `z.object` strips it, and the SQL readers name their fields.

**Two contracts, each pinned by a test:**

- **No drift.** A field added to `analysisResponseSchema` that the repair doesn't cover fails a test. The builder picks the mechanism: a lenient schema built beside the strict one with a key-parity test, or a repair that walks the strict schema.
- **Readers accept every output.**
  - The malformed inputs live in one table, `api/__tests__/fixtures/malformed-analyses.ts` (Phase 1). It feeds both the repair's own test and the contract test (Phase 2c).
  - For every input, the repaired output passes the history row schema `analysisResultSchema`, exported from `analyses-schema.ts` for the test.
  - It also renders in `AnalysisResults` without throwing, with every collapsible section opened, because the `stopConditions` crash happens on expand.
  - Where the history schema disagrees today, it changes to accept the repair's value; the repair's rules don't yield. The known cases:
    - `review.wasCorrect: null` (today `z.boolean()`);
    - `null` in `hedge.recommendation`, `directionalOpportunity.direction` and `.confidence` (today `z.string()`);
    - `null` in a `chartConfidence` entry's `confidence` (today `z.string()`).
  - The browser types and colors follow (Phase 2b2).

## Phases

### Phase 0a: the columns take a fractional delta (4 files)

- `api/_lib/db-analyses.ts`: `saveAnalysis` binds `Math.round(suggestedDelta)` to `suggested_delta`, still `0` for `null`, so `8.5` saves as `9`.
- `api/_lib/build-features-labels.ts`: `extractLabelsForDate` rounds `suggested_delta` the same way, still `null` for `null`.
- Tests in `api/__tests__/db-analyses.test.ts` and `api/__tests__/build-features-labels.test.ts`: `8.5` binds `9`, `8` binds `8`, `null` binds `0` and `null` respectively.
- Author's calls:
  - round to nearest, not down. The columns are summaries, read by history's list, the journal, the previous-recommendation line, the embeddings and the ML labels;
  - `full_response` keeps `8.5`, and the card, which reads `full_response`, shows it. History's header (`AnalysisHistoryItem.tsx`) reads the column, so the same run shows 9Δ in the header and 8.5Δ in the card, and the previous-recommendation line says 9Δ. That's accepted: no fractional delta has been seen.

### Phase 0b: an exhausted save raises a Sentry issue (2 files)

- `api/analyze.ts`: an exhausted save also calls `Sentry.captureMessage` at level `error`, with the last error's message, beside today's metric and log line.
- `api/__tests__/analyze.test.ts`: a save that rejects on every attempt is captured once, and a fractional delta is saved.

### Phase 1: repair on the live path (5 files)

- `api/_lib/validation/analysis-repair.ts` (new): `repairAnalysis` and its result type.
- `api/__tests__/fixtures/malformed-analyses.ts` (new): the malformed-input table. It has one case or more per rule, each with the call's mode and the expected `repairedFields`, all made-up data.
- `api/__tests__/validation/analysis-repair.test.ts` (new, written first):
  - the table;
  - the listing rules, including what isn't listed;
  - repairing twice changes nothing;
  - the no-drift test;
  - a valid answer comes back unchanged with `repairedFields: []`, though `analyze.ts` never calls the repair for one.
- `api/analyze.ts`:
  - after `JSON.parse`, a value that isn't a plain object takes the parse-failure path: its metric, its Sentry capture and the 502, so the browser's retry fires;
  - on a failed strict parse, `analysis = repairAnalysis(parsed, mode).analysis`, with the metric and the warning kept. The warning also logs `repairedFields`;
  - an answer whose `repairedFields` includes `structure` or `confidence` isn't saved (owner answer B):
    - no save attempt, so no `metrics.dbSave`. A metric `analyze.save_skipped` and a warning instead;
    - the embedding is skipped too, because it updates the saved row;
    - the dark-pool snapshot is still saved: `saveDarkPoolSnapshot` doesn't depend on the analysis row;
    - the browser's `onAnalysisSaved` and `onModeCompleted` run as today, because the answer was shown;
  - the NDJSON line is unchanged; the flag travels inside `analysis`.
- `api/__tests__/analyze.test.ts`:
  - a schema-failed answer (a string `stopConditions`, a missing `risks`, a `mode` of `'other'`) is saved and sent repaired, with `repairedFields` naming those paths and the metric incremented;
  - an answer with a numeric `structure` is sent with `'UNKNOWN'`, `saveAnalysis` isn't called, and the dark-pool snapshot is still saved;
  - an answer that parses to an array gets the 502;
  - a valid answer is saved and sent unchanged.
  - Fixtures that fail the strict schema today now come back repaired, so assertions on them may change. Update those assertions, not the rules. This is the fixture debt that sank the April try.

### Phase 2a: repair on the history read (2 files)

- `api/analyses.ts`: each query that sends `full_response` follows "When it runs" above, with the row's stored `mode` as the call's mode. Nothing is written back.
- `api/__tests__/analyses.test.ts`:
  - a date holding one malformed row and one valid row returns both;
  - the malformed one comes back repaired, its `repairedFields` the stored list plus this read's paths;
  - the valid one comes back as stored, unknown keys included;
  - a row that only lacks a later `chartConfidence` key comes back with no `repairedFields`.

### Phase 2b1: the card notes a repaired answer (3 files)

- `src/types/analysis.ts`: `AnalysisResult` gains `repairedFields?: string[]`.
- `src/components/ChartAnalysis/AnalysisResults.tsx`: when `repairedFields` is non-empty, a short note at the top of the card.
  - For example: "Part of this answer came back malformed. 2 fields were replaced and may be empty: management stop conditions, risks."
  - It names at most 5 fields, then "and N more". A row from before 2026-03-25 may list many.
  - When it lists `structure` or `confidence`, the note adds: "It wasn't saved, so it won't appear in history."
  - The builder maps paths to readable names.
- Its test: the note shows the names when the list is non-empty and doesn't show otherwise; the cap; the not-saved line only for `structure` or `confidence`.

### Phase 2b2: the card takes the repair's nulls (5 files)

- `src/types/analysis.ts`: `review.wasCorrect` becomes `boolean | null`, along with the other `null`s in the contract's list.
- `src/components/ChartAnalysis/EndOfDayReview.tsx`: a `null` `wasCorrect` shows "Not graded" in a neutral color, not the red "incorrect".
- `src/components/ChartAnalysis/analysis-helpers.ts`: `confidenceColor` takes `string | null`, and `null` is neutral, not the LOW red.
- `src/components/ChartAnalysis/DirectionalOpportunity.tsx`: a `null` `direction` is neutral, not the LONG PUT red.
- Their test: each `null` renders neutral, and "Not graded" shows.

### Phase 2c: history drops one bad row, not the date (4 files)

- `src/components/ChartAnalysis/analyses-schema.ts`:
  - export `analysisResultSchema`;
  - accept `repairedFields`, and the values in the contract's list;
  - parse each row on its own, so a row that still fails is left out instead of failing the reply.
- `src/components/ChartAnalysis/AnalysisHistory.tsx`:
  - show the rows that passed, with a line such as "1 run on this date couldn't be shown" when any were left out;
  - a reply that dropped rows is still captured, once, naming the dropped rows' ids and the count. Today's capture is for the whole reply;
  - a failed reply (not the expected object, or a failed fetch) still shows the panel's error, as today.
- `src/__tests__/components/analyses-schema.test.ts`: one malformed row among good ones leaves the good ones, and a repaired row passes. Add the `AnalysisHistory` test for the line and the capture.
- `src/__tests__/components/analysis-repair-contract.test.tsx` (new): the second contract over the fixture table. A src test may import from `api/`; `src/__tests__/session-quality.test.ts` already imports `api/_lib/lottery-finder`.

### Phase 3: the analysis view has its own boundary (open question 3)

- `src/components/ChartAnalysis/index.tsx` wraps `<AnalysisDisplay>` in its own `ErrorBoundary`, with a `label` such as "This analysis".
  - It's keyed so it remounts when a new analysis arrives: `ErrorBoundary` has no reset, and a new `key` is how React resets one.
  - The builder picks the key, for example a counter that `useChartAnalysis` bumps on each `setAnalysis`.
- A crash from a future bug then costs that answer's view. The screenshots, the controls, history and the previous recommendation stay, and the next answer clears it.
- The "Chart Analysis" boundary in `src/App.tsx` stays as the outer backstop.
- Test: a child that throws shows the fallback inside the section, and a new analysis clears it.

## Data dependencies

- **No migration, env var or endpoint.** `repairedFields` lives inside the existing `full_response` JSONB.
- **Pre-build read-only counts** (Neon only 05:00–18:00 CT), in the follow-up file `docs/tmp/follow-ups/2027-01-01-analyses-mode-and-shape-counts.md`:
  - rows whose `full_response` has a wrong-typed list, a missing `risks`, or a non-boolean `review.wasCorrect`, by `jsonb_typeof` on each path the card reads unguarded;
  - rows missing a required top-level key or a required `chartConfidence` key (`?&`), roughly the rows the history read will repair.
- The counts size open question 2. The phases wait on them only through the Order line: the previous-recommendation push waits on the same counts.

## Not in scope

- The prompt and the strict schema. If `analyze.schema_mismatch` climbs, fixing the prompt is the owner's rework. So is telling the model the delta must be whole.
- A raw-text fallback view. With the repair, every object answer yields one to show, and anything else gets the 502. The `partial` outcome in `useChartAnalysis` stays unreachable; removing it is out of scope.
- Telling the browser that an ordinary save failed. Phase 0b only raises the Sentry issue.
- `api/journal.ts` and the other server readers. They get repaired rows from Phase 1 on. Old rows stay as stored unless open question 2 says otherwise.

## Open questions

**Answered by the owner (2026-12-31):**

- **A. Non-string exit items and a string hedge:** keep them as text (rules 1 and 3), not dropped. The author added two details: a `null` item is dropped, and a string hedge that names a recommendation becomes that recommendation.
- **B. A `structure` or `confidence` that isn't a string:** send the answer with `'UNKNOWN'` and don't save it (rule 8, Phase 1). The owner confirmed this after a correction: the first question said that save fails today, which holds only for a missing or `null` value.
  - The alternative was to save `'UNKNOWN'`. Readers that take the latest answer would pick it up: `extractLabelsForDate` in `build-features-labels.ts` would write it over a good stored label through its `COALESCE(EXCLUDED…)`, and `encode_target` in `ml/src/phase2_early.py` would map it through `STRUCTURE_MAP` to nothing. It would also reach `getPreviousRecommendation`, the lessons and the embeddings.
  - The costs of not saving:
    - for a missing or `null` value, nothing, because that save fails today;
    - for a number, boolean, object or array, a save that works today, as its text, is dropped;
    - with the previous-recommendation fix, the browser's copy is used only when the database read fails. So an unsaved entry isn't the previous recommendation for that day's midday or review call.
- **C. Owner read:** yes. The repair and the Phase 0a rounding don't compute a number, but they decide what delta, size and exit text the card shows.

**Settled by the author (default picks):**

1. **Keep the model's original answer?** The repair replaces values, and the original isn't stored anywhere else (`raw` is sent, not saved).
   - Default: don't keep it. The warning logs the first 5 schema issues and `repairedFields`.
   - Alternative: save it under a key in `full_response`. That puts unchecked data back inside the object every reader opens.
2. **Stored malformed rows.** Phase 2a repairs them on the history read. The server readers still see them as stored.
   - Default: if the pre-build count finds any with a wrong-typed value, add a Phase 4. A one-off script rewrites each with its repaired version, with `--dry-run` first and one or two rows checked by hand before `--apply`, per the owner's backfill rule. Rows that only lack a later `chartConfidence` key aren't rewritten.
   - If the count is 0, no Phase 4.
3. **The inner boundary (Phase 3).** Default: build it. With the repair in place it's a backstop for crashes nobody has found yet.

## Review

- **Owner read (answer C).** Phases 0a, 0b and 1 get a Strict review on Sonnet, repeated until it passes. Then Astra reads the diff, and the owner reads the diff of `analysis-repair.ts`, `saveAnalysis`, `extractLabelsForDate` and the `analyze.ts` changes before they ship, with one example of a malformed answer and what it becomes.
- **Phases 2a to 3:** Full tier, `code-reviewer`. They change what the card and history show, not what's saved.
- **Deploys:** Phases 0a to 2c deploy Vercel. None touches a Railway watch path.
