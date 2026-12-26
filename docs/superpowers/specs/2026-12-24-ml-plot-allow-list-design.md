# Serve only the carousel's ML charts from the public endpoints

Status: BUILT and live 2026-12-25. APPROVED by the owner 2026-12-24 ~22:20 CT ("Approve as written"), after two adversarial reviews (revise, then ready). Briefs come from each phase's section here; there is no separate plan doc.

As built:

- **Phase 1:** `e1edd6439` moved the list to `src/data/ml-plot-groups.ts`, `2d889cd59` filtered the endpoints, and fix round `607bdc936` corrected comments and pinned the owner path in the plot-image test. Pushed 2026-12-25; CI and Vercel passed. Live check after the deploy:
  - `plot-image?name=flow_q1_distributions` returns 404;
  - `plot-image?name=timeline` returns 200 `image/png`;
  - `/api/ml/plots` returns 17 names, all in `ML_PLOT_GROUPS` (it returned 26 before);
  - `x-vercel-cache` was MISS with age 0 on both.

  Check 4 was not run live: it needs sign-in to see the carousel render. Phase 3 has also changed `src/components/MLInsights/index.tsx` since then, and only its unit tests cover that change. The owner can look at the next sign-in.

- **Phase 2:** `e8dfee19f` makes `analyze-plots` analyze only listed charts, and `b6c39f8b0` and `c6f6990f1` test a rejected upsert and a rejected Claude call and pin their error reports. The subject of `b6c39f8b0` says "Three" for four edits; the body of `c6f6990f1` corrects it. CI and Vercel passed.
- **Phase 3:**
  - `d4ee0216b` moved a misplaced test describe;
  - `2fe4eaf8d` removed the 10 unlisted charts' prompt blocks, source constants and calibration keys;
  - `86c14d850` removed the Vega tab.

  CI passed, E2E included, and Vercel passed. `getPlotCalibration` stays: it was already dead before this change, with only its own test calling it.

- **Final whole-branch review:** 0 critical, 0 important. Its minors were fixed in `2414f98de`:
  - the chart counts in three test files now come from `PUBLIC_ML_PLOT_NAMES.size`;
  - the prompts test's calibration mock gained the 2 names it lacked, plus `satisfies Record<MLPlotName, string>`;
  - the DRIFT RISK comment was rewrapped.

  That commit's subject says both mocks gained the keys. Only the top-level mock did; the second already had them and gained only `satisfies`.

Owner decisions:

- "Delete now, allow-list later" (2026-12-24): delete the public `flow_q5_premium_vs_return` Blob object and its `ml_plot_analyses` row, then limit what the endpoints serve in a separate reviewed change. This is that change.
- "One shared list" (2026-12-24): one module holds the carousel's chart names, and both the carousel and the api read it.

## Goal

`/api/ml/plot-image` and `/api/ml/plots` serve only the charts the ML Insights carousel shows. A PNG that lands in Blob under any other name stays private, whoever uploaded it.

## Why

Today the only gate is in the browser.

- `api/ml/plot-image.ts`, `handler`: it checks the name against `/^[\w-]+$/` and then reads `ml-plots/latest/${name}.png` from the private store. It sends any PNG under that prefix to anyone, with `Cache-Control: public, max-age=3600`. That is how `flow_q5_premium_vs_return`, a dense per-alert scatter of Unusual Whales data, went public: a manual refresh uploaded it on 2026-12-14. The Blob object was deleted on 2026-12-24 (removal spec `2026-12-23-remove-raw-uw-data-design.md`, the Phase 2 status note).
- `api/ml/plots.ts`: the `withDbReader('/api/ml/plots', 'ml_plots', 'public', …)` handler selects every `ml_plot_analyses` row. So every uploaded chart's Claude write-up is public, not just the image.
- `api/ml/analyze-plots.ts`: the handler lists every PNG under `ml-plots/latest/` and analyzes each one, so any upload also produces a public row.
- `PLOT_GROUPS` in `src/components/MLInsights/PlotCarousel.tsx` names 17 charts. The carousel drops every other row on the client.
- The ML Pipeline workflow (`.github/workflows/ml-pipeline.yml`) has been manually disabled since its last run on 2026-04-17 (`gh workflow list`). Its "Upload plots to Vercel Blob" step uploads every top-level PNG in `ml/plots/` after `make all`, including ones git ignores. `ml/src/flow_eda.py`, `q5_premium_vs_return`, still writes `flow_q5_premium_vs_return.png`, and `make all` runs `flow_eda.py`. So re-enabling the workflow, or another manual refresh, would put that chart back. The gate has to sit at serve time, not at upload.

The data-licensing rule in CLAUDE.md keeps the carousel public by owner decision (2026-10-25) because it serves aggregate tests and plots. This change makes the code enforce that boundary instead of relying on what happens to be in Blob.

## Non-goals

- **Charts and rows outside the list.** The per-chart config holds ten names outside the list: `flow_q1_distributions` through `flow_q5_premium_vs_return`, and the five `nope_*` charts. `flow_q5`'s row was deleted on 2026-12-25 at 14:20 CT (exactly one row matched). The production `ml_plot_analyses` names, listed after the delete (names only): 26 rows, the 17 listed charts plus 9 unlisted ones, `flow_q1_distributions` through `flow_q4_returns_by_rule` and the five `nope_*` charts. No `vega-spike-*` row exists. `/api/ml/plots` served the same 26 names and no `flow_q5` at 14:21 CT.

  Neither their Blob objects nor their rows are deleted here; they just become unreachable. The Tier B pass decides what happens to them (owner, 2026-12-24).

- **The `findings` object.** `/api/ml/plots` returns the whole `ml_findings` row (id 1), though `FindingsSummary` reads only `dataset.total_days` and `health.status`. The same sections are public in the tracked `ml/findings.json`.

  Owner, 2026-12-24: "Leave for Tier B". Decide the endpoint's `findings` together with `ml/findings.json`, so both change at once.

- **The workflow.** Neither its upload step nor its commit step changes. The owner declined the upload-filter option.
- **Owner or guest access to unlisted charts.** The carousel is the only reader of `plot-image`, and nothing needs a back door.
- **The 7 daily UW-derived charts in the carousel.** They stay (owner answer O3, 2026-12-24).

## Design

### The shared list

A new module, `src/data/ml-plot-groups.ts`. `src/data/**` is in `API_COMPILED_SRC` (`eslint.config.ts`), and `api/` already imports `src/data/marketHours.js`.

- `export const ML_PLOT_GROUPS = [...] as const satisfies readonly { label: string; plots: readonly string[] }[]`: the six groups and 17 names from today's `PLOT_GROUPS`, in the same order.
- `export type MLPlotName = (typeof ML_PLOT_GROUPS)[number]['plots'][number]`.
- `export const PUBLIC_ML_PLOT_NAMES: ReadonlySet<MLPlotName>`, built from `ML_PLOT_GROUPS`.
- `export function isPublicMLPlotName(name: string): name is MLPlotName`, a type guard over that set. It has three callers: `plot-image`, `plots` and `analyze-plots`. The body widens the set to `ReadonlySet<string>` for the `.has` call; `.has` on the narrow set won't take a `string`. It is a set lookup, never an object-key lookup, so `constructor`, `__proto__` and `toString`, which all pass `plot-image`'s regex, are rejected.

The comment at the list says two things. First, adding a name publishes its PNG and its Claude write-up to anyone, so it must be an aggregate chart under the data-licensing rule. Second, the total must stay at or under `plot-image`'s 30-a-minute limit; that note moves here from `PlotCarousel.tsx`.

A chart becomes public only by being added to `ML_PLOT_GROUPS`, which is also the change that shows it in the carousel.

The name type also pins the per-chart config. `sectionMap` (Phase 2) and `PLOT_CALIBRATIONS` (Phase 3) become `Record<MLPlotName, …>`, so the compiler fails both on a listed chart with no entry and on an entry for an unlisted one.

### `PlotCarousel.tsx`

It imports `ML_PLOT_GROUPS` and drops its local `PlotGroup` interface and `PLOT_GROUPS`. Its behavior doesn't change.

### `plot-image.ts`

After the regex check, a name that fails `isPublicMLPlotName` gets `404 { error: 'Plot not found' }`, with no Blob call. That is the status and body a missing blob gets today. Every unlisted name gets the same answer whether or not it's in Blob, and the existing 404 tests pin that shape.

The checks run in this order: method, limiter, missing or array name, regex (400), list (404), then Blob. The regex stays: it keeps a malformed name a 400, and the existing tests pin that.

### `plots.ts`

The query doesn't change. The handler keeps only the rows whose `plot_name` passes `isPublicMLPlotName`, before it builds `plots` and before it picks `pipelineDate`. The table holds about 27 rows, so reading them all costs nothing.

A filter in JavaScript, not SQL, lets the test queue an unlisted row and see it dropped; a check on the SQL text would also pass for a wrong operator.

`pipelineDate` comes from the first kept row by name. That's the right date for the charts shown. It moves only if an unlisted row sorted before every listed one, and then the move is a correction.

### `analyze-plots.ts`

The PNG listing (`allPngBlobs`) is narrowed with `isPublicMLPlotName` before either branch uses it, keeping each blob with its typed name:

- **A run with no body** analyzes the listed charts that are uploaded. Today it analyzes all of them.
- **A run that names an unlisted chart** gets the existing `400 { error: 'Unknown plot', plots: [...] }` for it, before any Claude call, as a chart with no PNG does today. A mixed list gets a 400 naming only the unlisted ones.

When PNGs are found but none is listed, the empty branch logs the skipped names (`logger.info`, names only). Its message changes from "No plots found under ml-plots/latest/" to say that no listed plot was found. Otherwise a chart added in `ml/` but not to `ML_PLOT_GROUPS` would come back `analyzed: 0` with no reason.

`analyzePlot` and `getPlotFindings` take `plotName: MLPlotName`. The `sectionMap` becomes `Record<MLPlotName, string[]>`, losing the ten unlisted entries and the `?? ['dataset']` fallback. After the filter, no unmapped name can reach the fallback, so leaving it would be an unreachable branch. Folding it into the type is the repo's rule for dead branches.

A blob whose name isn't listed today gets the `dataset` section only (a pulled plot, `phase2_shap`). After this change it isn't analyzed at all.

The `analyzePlotsBodySchema` comment in `api/_lib/validation/common.ts` ("every plot", "all 27") changes to say the listed charts.

### What the owner will see

- `FindingsSummary`'s `plotCount` and `analyzedCount` (`src/components/MLInsights/index.tsx`) count only listed rows: at most 17 instead of about 27.
- The "Vega (n=X)" tab (`VEGA_PREFIX`, `isVegaPlot`, `PlotTabs` in the same file) shows only when `/api/ml/plots` returns `vega-spike-*` rows. Under the list it never does. That tab hands its plots to `PlotCarousel`, whose group filter drops every name it doesn't list, so the tab can only ever show "No plots available".

The verifier confirmed this against the code on 2026-12-24. The tab came in with `efbdc94fa` (2026-04-27), and `PLOT_GROUPS` has never listed a `vega-spike-*` name. Whether any vega rows exist in production is unchecked.

Phase 3 removes the tab, because after Phase 1 nothing can feed it.

### Dead code this leaves

Once `analyze-plots` analyzes only listed charts, the per-chart config for the ten unlisted names can't be reached:

- 10 `sectionMap` entries and the fallback in `getPlotFindings` (`api/ml/analyze-plots.ts`). These go in Phase 2, in the same file as the filter.
- 10 `plotRefBlock(...)` blocks in `PLOT_ANALYSIS_SYSTEM_PROMPT` (`api/_lib/plot-analysis-prompts.ts`). This is the ML chart vision prompt, not the trading analyze prompt in `analyze-prompts.ts`. Phase 3.
- 10 `PLOT_CALIBRATIONS` keys (`api/_lib/plot-analysis-calibration.ts`). Phase 3.

They come out under the orphan-cleanup rule, and git keeps them if Tier B ever lists those charts again. Taking them out also shortens the cached system prompt. The first run after the deploy misses the cache once.

## Phases

Each phase ships on its own. Pushing `api/` or `src/` deploys Vercel. No Railway watch path changes, and there is no migration or env var.

None of the files is an owner read: no login or token code, no migration, no trade math.

Review tier: Full for each phase.

### Phase 1: the gate

The security fix. It touches 7 files, past the 5-file guide. It stays one phase because the list and the gates are one change. The builder may split it: 1a is the module, the carousel and the module's test; 1b is the two endpoints and their tests. Both halves ship on their own.

Files:

- Create `src/data/ml-plot-groups.ts` and its test, `src/__tests__/data/ml-plot-groups.test.ts`.
- Modify `src/components/MLInsights/PlotCarousel.tsx`, `api/ml/plot-image.ts` and `api/ml/plots.ts`.
- Modify `api/__tests__/plot-image.test.ts` and `api/__tests__/plots.test.ts`.

Tests (TDD: write them failing first):

- **`ml-plot-groups`:**
  - The names are unique across groups.
  - `PUBLIC_ML_PLOT_NAMES.size` equals the sum of the group lengths and is at most 30, the `plot-image` limiter's per-minute cap.
  - The six group labels come in today's order.
  - `isPublicMLPlotName` as an input/output table:
    - each of the 17 listed names → true;
    - `flow_q1_distributions`, an unlisted name that has config today → false;
    - `Timeline`, a case variant → false;
    - `constructor`, `__proto__`, `toString` → false;
    - `''` → false.
- **`plot-image`:**
  - A well-formed unlisted name (for example `flow_q1_distributions`) gets 404 `Plot not found`, and the Blob `get` mock is never called.
  - A listed name still streams.
  - The test "allows names with underscores and hyphens" today uses the unlisted `feature_importance-comparison`. It changes to assert that a hyphenated name passes the regex and reaches the list check: a 404 with no Blob call, not a 400.
  - The test "constructs correct blob path from plot name" keeps a listed name.
- **`plots`:**
  - With a listed row and an unlisted row (for example `flow_q1_distributions`) queued, the response's `plots` holds only the listed one.
  - `pipelineDate` comes from the listed row even when an unlisted row sorts first.
  - A DB rejection still surfaces as the existing 500 body (R4).
- **`PlotCarousel.test.tsx`:** unchanged. It should pass as is, which shows the move kept behavior.

### Phase 2: analyze only listed charts

Files:

- `api/ml/analyze-plots.ts`: the filter, plus `sectionMap` typed and trimmed.
- `api/_lib/validation/common.ts`: comment only.
- `api/__tests__/analyze-plots.test.ts`.

New tests:

- A run with no body over a listing that holds listed and unlisted PNGs calls Claude once per listed chart only, and upserts only those rows.
- A run naming an unlisted chart gets 400 `Unknown plot` with that name, and Claude is never called.
- A run naming a mix gets a 400 that lists only the unlisted names.
- A run with no body where every PNG is unlisted returns `analyzed: 0` with the new message, logs the skipped names, and makes no Claude call.

Existing cases that change:

- **Made-up names used as stand-ins** move to listed names, so each keeps testing what it tested: `bad_plot`, `good`, `bad`, `string_fail`, and `lonely` (the "names the plot from the last path segment" case). `readme.txt` and `data.json` stay as they are, since they're filtered as non-PNGs first.
- **`'sends each plot exactly the sections it maps to…'`** keeps `EXPECTED_SECTIONS` for the 17 listed names only, and `analyzed` equals 17.
- **The cases that test the fallback** can no longer happen, so each becomes one "an unlisted PNG is skipped" case with `analyzed: 0` and no Claude call. Those cases are `it.each(PULLED_PLOTS)` (8 names) and `'gives a plot with no map entry only the dataset section…'` (`phase2_shap`, `not_a_plot`).

### Phase 3: remove what the gate made dead

Files:

- `api/_lib/plot-analysis-prompts.ts`:
  - the 10 reference blocks, with `plotRefBlock` taking `name: MLPlotName`;
  - the 10 source constants only those blocks use (`SRC_FLOW_Q*`, `SRC_NOPE_*`), which `noUnusedLocals` would flag;
  - the DRIFT RISK comment, which names `flow_eda.py` and `nope_eda.py`, "the three flow plots (flow_reliability, flow_by_vix, nope_mt_agreement)" and "the two end-of-day NOPE plots". It is reworded to name only the listed plots.
- `api/_lib/plot-analysis-calibration.ts`: the 10 keys. `PLOT_CALIBRATIONS` becomes `Record<MLPlotName, string>`.

  `getPlotCalibration(plotName: string)` keeps its `string` parameter and widens the map for its read (`(PLOT_CALIBRATIONS as Record<string, string>)[plotName] ?? ''`). Indexing the narrow record with a `string` doesn't compile. Its only callers are in its own test file, so it is dead code this change didn't create. It stays, and the builder mentions it.

- `src/components/MLInsights/index.tsx`: the Vega tab (`VEGA_PREFIX`, `isVegaPlot`, `PlotTabs`, the vega empty state).
- Their tests: `api/__tests__/plot-analysis-prompts.test.ts`, `api/__tests__/plot-analysis-calibration.test.ts`, and the vega-tab cases in `src/__tests__/components/MLInsights.test.tsx`.

That is 6 files, past the 5-file guide, so the builder may split it into 3a (the api config) and 3b (the Vega tab).

Tests, checked in both directions so that neither a listed chart without config nor config for an unlisted chart gets through:

- `plot-analysis-prompts.test.ts`: `'holds a plot_reference block for exactly the 27 carousel plots'` compares the sorted `plot_reference` names to `[...PUBLIC_ML_PLOT_NAMES].sort()` and checks the length. A set comparison would miss a duplicated block. The test is retitled. `CAROUSEL_PLOTS` is replaced by `PUBLIC_ML_PLOT_NAMES`, so its `it.each` loops follow the list.
- `plot-analysis-calibration.test.ts`: the sorted `Object.keys(PLOT_CALIBRATIONS)` equals the sorted list. This check lives in this file because `plot-analysis-prompts.test.ts` mocks the calibration module.
- `sectionMap` needs no test. `Record<MLPlotName, …>` from Phase 2 makes the compiler check it.

Other cases in `plot-analysis-prompts.test.ts` read the removed blocks.

- **Dropped**, since they read only removed blocks:
  - `'nope_mt_agreement takes mt_bull from flow_leans_up…'`;
  - `"says Market Tide accuracy is not in the NOPE plots' data…"`;
  - the two `it.each(['nope_flips_vs_range', 'nope_cumdelta_vs_move'])` groups;
  - the `nope_mt_agreement` conjunction case.
- **Kept in part:** `'says in plain words that flow_reliability and nope_mt_agreement read NCP - NPP'` keeps its `flow_reliability` assertions (`RULE`, "when call buying beats put buying", "fewer than 5 scored days") and loses the `nope_mt_agreement` ones. It is retitled. Don't delete it whole.
- **Counts that drop:**
  - `D2_ROWS` loses its rows for unlisted plots: `'lists the 22 rows of D2, 14 plots'` becomes 13 rows, 8 plots.
  - `T5_ROWS` loses its one: `'lists the 8 rows of T5, 5 plots'` becomes 7 rows, 4 plots.
  - The calibration counts go from 27 to 17 and from 26 to 16.
  - The second suite's `vi.doMock` map loses the 10 names.

  The builder checks each count against the file rather than trusting these numbers.

## Check after deploy (Phase 1)

- `GET /api/ml/plot-image?name=flow_q1_distributions` returns 404. Today that object should still be in Blob.
- `GET /api/ml/plot-image?name=timeline` returns the image.
- `GET /api/ml/plots`: every `plots[].name` is in the list.
- The carousel renders on the live site with all six groups.

Do the first check with an unlisted name confirmed in Blob, using a list call that prints names only. If none is left, note that and rely on the tests.

`/api/ml/plots` is sent with `public, s-maxage=3600, stale-while-revalidate=86400`, so Vercel's CDN keeps a copy. Vercel's docs (searched 2026-12-24) don't say whether a production deploy clears it. Their cache-debugging page tells you to purge when stale content is "served despite new content being deployed".

So the check reads the `x-vercel-cache` and `age` headers. If it gets a cached body older than the deploy that still lists unlisted names, ask the owner's go to run `vercel cache purge --type cdn`, or wait. A stale copy lasts at most an hour past its fill, plus the one request that triggers the background refresh.

`plot-image` sends `public, max-age=3600` with no `s-maxage`, so its responses stay in browsers only, not in the CDN.

## Open questions (defaults)

1. **The response for an unlisted name.** Default: 404 with the missing-blob body. The existing tests and the carousel already handle that shape. A 403 would work too: the list check runs before any Blob call, so either status is the same for every unlisted name.
2. **The module's location.** Default: `src/data/ml-plot-groups.ts`, since `src/data/` is static data and already compiled for `api/`. `src/constants/` would also work.
3. **Phase 3 removes the unlisted charts' prompt config and the Vega tab.** Default: remove them (orphan cleanup; git keeps them). The alternative is to keep them until Tier B decides.

## Rollback

Revert the phase's commits. No data changes, so nothing needs restoring.
