# Run the Take-It parity check in CI on a small made-up model

Status: approved by the owner 2026-12-25 ("Approve as written"), after two adversarial reviews (review 1: revise, ten findings; review 2: revise, nothing blocking, nine findings; all settled in this doc). Review 2's probe trained a model to this recipe and ran the real row picker on it: 82 rows, no coverage gaps, missing values sent left 593 times and right 592. Owner read on approval: every file under `ml/src/takeit/` is trade math (CLAUDE.md, "Owner reads").

As built, 2026-12-25: both phases are on main, pushed `0c3ccbe2f..66b9f4694` at 21:07 CT. The owner approved Phase 1's diff of `generate_parity_fixture.py` ("Approve as is"), then Phase 2: `generate_ci_parity_model.py` and the one-line print fix (`→` to `->`) in `generate_parity_fixture.py`.

- **Phase 1:** `generate_parity_fixture.py` builds a fixture from any bundle (`bundle_from_parts`, the new `generate_one`), checks that missing values go both ways, and checks its tree walk against XGBoost's own `pred_leaf` for every row and tree. The production fixture's bytes are unchanged (md5 `2c08d0ae6891a465d007de3bffde5e66`).
- **Phase 2:** `ml/tests/fixtures/takeit_ci_model.json` (121,518 bytes) and `takeit_ci_parity_fixture.json` (82 rows) are committed. A rerun gives the same bytes. The rows reach 53 of the calibrator's 54 knots and 19 of its 26 risers. Three rows sit below the knot range and 4 above it. Missing values go left 969 times and right 1,235. Every line Phase 2 changes in `api/_lib/takeit-score.ts` is a comment.
- **Acceptance item 3 changed, with the owner's yes:** 7 of the 8 mutations fail the CI-model block. The last, `Math.fround` dropped from `applyIsotonic`'s steps, moves a calibrated value by at most about 3e-7, under the 1e-5 tolerance, so no row check can see it. A bit-exact unit test in `api/__tests__/takeit-score.test.ts` catches it instead: 5 cases on two splines whose knots are not powers of two, with expected values from a numpy float32 oracle. 3 of the 5 fail under that mutation.
- **Acceptance item 4:** CI run 51888201606 ran `takeit-score.parity.test.ts` in App Tests on Linux: 8 tests, 1 skipped (only the real-model block). The ML Quality Gate took 13 min 44 s.
- **Two statements below turned out wrong:** `gate-plan.test.mjs` did need an edit, because it pins the `ml/requirements.txt` RULES row this spec extends. Phase 2 touched 15 files, not ten; the extra ones include `takeit-score.test.ts`, `gate-plan.test.mjs` and `ml/README.md`.
- **Found on the way, left for the float-drift session:** `applyIsotonic` computes `(dx / range) * dy + y0`, and scipy's `interp1d`, which sklearn calls, computes `dy / range * dx + y0`. So a calibrated value can differ from sklearn's by a float32 ulp or two. Matching scipy's order is a change to trade math. If it's made, the unit test's 0.16 case flips on purpose.

## Goal

Make `api/__tests__/takeit-score.parity.test.ts` check the TypeScript scorer against Python on every CI run and in every worktree. To do that, it gets a second model: a small one trained on random numbers and committed to git with its expected scores.

## Why

- **Today the check skips almost everywhere.** The parity test is the only check that the live scorer (`predictTakeitScore` in `api/_lib/takeit-score.ts`) gives the same numbers as the trained Python model.
  - It reads the production bundles from `ml/data/takeit/`, which is gitignored: 5.4 MB of JSON, trained on Unusual Whales data.
  - When those files are missing, `missingArtifact()` makes the suite one skipped `it`. CI never has them, nor does any new worktree. Only the main folder runs it, and only when someone copied the bundles there.
  - `takeit-score.test.ts` unit-tests the scorer without a bundle, but against hand-written trees, not against XGBoost's output.
- **Owner decision, 2026-12-25:** "Small made-up model in git". The options turned down were "CI downloads the real model" (a production Blob token in a public repo's CI, a fetch on every run, CI failing when Blob is down) and "Stop skips in worktrees" (copying `ml/data/takeit` into new worktrees, and the local gate failing when the bundles are missing).

## Approach

A new script trains a small `xgb.XGBClassifier` and an `IsotonicRegression(out_of_bounds="clip")` on seeded random data. It writes the classifier JSON through `build_bundle` in `ml/src/takeit/export_model.py`, the exporter production bundles go through, so the file has the production format. Then it builds parity rows for that model with the Phase 4 row rules and writes the expected values from `model.predict_proba`, then `calibrator.transform`. Both files are committed. The parity test gains a block for this model that always runs, next to the real-model block, which keeps its skip.

What this covers and what it doesn't:

- **Covered on every run:**
  - tree walking: `<` against `<=`, float32 thresholds, and missing values sent both left and right (the script's coverage checks require both);
  - the base score and the sigmoid;
  - isotonic interpolation inside the knot range, and which end value a row outside it gets;
  - the one-hot rebuild through `expandOneHotCategoricals`, and the ticker bucket.
- **The exporter's JSON layout:** checked by an ml test that runs `build_bundle` on a tiny in-memory model and compares its key paths with the committed file (see "Tests"). The committed file alone is a snapshot: it would not notice a later change to `build_bundle`.
- **Not covered:**
  - whatever is specific to the production bundles, such as their feature names and their 300 trees. The real-model block still checks those wherever the bundles exist;
  - whether the clip is applied at all. Both production calibrators, and nearly every small one, are flat at both ends, so a scorer with the clip deleted returns the same value there. That makes a missing clip harmless on those calibrators, and no test can see it;
  - the float-drift gap. The `DRIFT_BOUND` filter keeps such rows out of this block, as it does in the real-model block. A small model's calibrator can be as steep as a production one: probes at 20k rows reached a slope of 7,860, against production lottery's 10,811.

## Design

### The made-up model

- **Features:** made-up names, so the model can't be mistaken for a real one. Default: 12 numeric columns `num_00` … `num_11`, two categorical groups `cat_a` and `cat_b` with three levels each, and a `ticker` with four `top_tickers` plus `OTHER`. `categorical_cols` is `["cat_a", "cat_b"]`.
  - The one-hot columns come from the same call that names the production ones: `pd.get_dummies(..., columns=cat_cols, drop_first=False, dummy_na=False)` in `prepare_features` (`ml/src/takeit/train.py`), with the ticker bucket built the same way. So the round-trip check compares pandas' naming with the scorer's (`expandOneHotCategoricals` in `api/_lib/takeit-features.ts`, `featuresFromRow` in `api/_lib/takeit-score.ts`), as the real-model block does. Copying the TypeScript convention by hand would make that check circular.
- **Training data:** seeded `numpy.random.default_rng`, with no file read. NaN in about 15% of the values of four numeric columns, so the trees learn both default directions.
  - The label depends on a few numeric columns, at least one of them a NaN column, on at least one level of `cat_a` or `cat_b`, and on at least one `top_tickers` bucket, plus noise.
    - **A NaN column among the label's columns:** splits on columns with no NaN in training always got `default_left=0` (0 of about 700 in review 2's probe). NaN columns the label doesn't use got only 0 to 6 splits. So without one, the "missing value sent left" check rests on noise.
    - **The label rate is about 35%, not 50%.** XGBoost 3.4.1 sets `base_score` to the training label mean. At 0.5 the base logit is 0, and the "drop the base score" mutation goes unseen. A label on numeric columns alone left the one-hot columns with 1 to 7 splits across 60 trees (review probe), so the ticker-bucket and one-hot checks would rest on splits learned from noise. With the label on `cat_a_l1` and one ticker bucket, those columns got 35 and 23 splits.
  - A label taken at random gives a flat calibrator, so the label needs this structure for the calibrator to get several steps.
- **XGBoost:** the trainer's pinned release (`xgboost==3.4.1` in `ml/requirements.txt`), with `objective="binary:logistic"` and `tree_method="hist"` as in `XGB_PARAMS`.
  - The model is smaller: default 60 trees, `max_depth=4`.
  - `n_jobs=1`, because XGBoost doesn't promise the same trees across thread counts and the files must come out the same on a rerun.
- **Writing the file:** compact JSON, `json.dumps(bundle, separators=(",", ":"), sort_keys=False)`, with LF line ends and one trailing newline, written by the new script, not by `export_bundle`. `export_bundle` writes `indent=2`, and on Windows it writes CRLF because it opens the file without `newline="\n"`. Compact JSON at 60 trees was 116–136 KB in the review's probes, against 345–406 KB at `indent=2`. Budget: under 250 KB; the builder may tune the size and reports it.
- **Calibrator:** `IsotonicRegression(out_of_bounds="clip")` fit on a held-out slice, as in `train_final_with_calibration`.
- **Bundle fields:** `alert_type` is `"lottery"` (the `TakeitBundle` type allows only `lottery` or `silentboom`, and the scorer doesn't branch on it). The `version` string says it is the CI model, such as `"vci-synthetic-1"`. `trained_on_date` is a fixed date, so a rerun gives the same bytes. `metrics_snapshot` holds only the size counts.

### The rows

The same rules as the Phase 4 fixture (`ml/src/takeit/generate_parity_fixture.py` and `docs/superpowers/specs/2026-12-23-remove-raw-uw-data-design.md`, Phase 4):

- exactly the model's `feature_cols`, every key present;
- at most one active column per categorical group, with some rows where all are zero;
- exactly one `ticker_bucket_*` column per row;
- numeric values on the model's split thresholds and one float32 step either side;
- `prob_raw` near an even spread of the isotonic knots, at both knot ends, and on both sides of the knot range (the clip region);
- the `DRIFT_BOUND` row filter, which keeps a row only where the float64 and float32 leaf sums can't push the calibrated value past the tolerance;
- at least 50 rows, seeded and deterministic.

Default: generalize the Phase 4 generator rather than copy it. Everything Phase 2 needs from it lands in Phase 1, so Phase 2 doesn't reopen a file the owner has already approved:

- `generate_one` and the helpers it calls take a `Bundle` and a null-group table as arguments, instead of reading `DATA_DIR` and `NULL_GROUPS` by alert type.
- `_load_bundle` splits in two. One part reads the files. The other is a public constructor that builds a `Bundle` from a model, a calibrator and the exported classifier JSON in memory, and computes `seg_left`, `seg_right` and `slopes` there.
- `Bundle` and `_read_trees` gain the tree fields that the missing-value check reads: `left_children`, `default_left` and `split_indices`.
- **The missing-value check** goes into `_coverage` and `_coverage_gaps`, for both fixtures. It counts how often a fixture row with a missing value at a split goes left, and how often it goes right. A gap is a count of 0 on either side. Phase 1 adds it; the production fixture must still exit 0.
- The production entry point keeps its output: the same bytes for the same bundles (check with a hash).

The new script builds its `Bundle` with that constructor, from the model it just trained, and passes its own null groups.

### Files written

- `ml/tests/fixtures/takeit_ci_model.json`: the classifier JSON, as `build_bundle` returns it.
- `ml/tests/fixtures/takeit_ci_parity_fixture.json`: the same shape as one block of `takeit_parity_fixture.json` (`alert_type`, `bundle_version`, `n_rows`, `rows` of `features`, `expected_prob_raw`, `expected_prob_calibrated`). `bundle_version` equals the model's `version`.
- No joblib is committed. The expected values are computed in the same run that trains the model.
- The script exits 1, and writes nothing, when the coverage checks of `_coverage_gaps` fail (including the missing-value check above).
  - This differs from the production generator, which writes its fixture either way and then exits 1 (`test_main_still_writes_the_fixture_but_exits_1_on_a_gap`).
  - The reason: here the model and the fixture are a pair written in one run. Writing either half after a failed check would leave a model in the tree whose fixture was never accepted.
  - The riser part of `_coverage_gaps` is the check most likely to need tuning. Every riser of a small calibrator is above the `DRIFT_BOUND` cut, so riser rows can only be rows where the float32 and float64 leaf sums agree exactly.
  - If the check can't be met, the builder reports the counts. The builder doesn't loosen the check without the main session's ruling.

### The parity test

- Move the per-block assertions now inside the `describe` into one function. It takes a bundle, a block and a label, so both models run the same checks:
  - the keys equal `feature_cols`;
  - the bundle schema is supported;
  - the versions match;
  - the raw values match within 1e-6 and the calibrated within 1e-5;
  - the `expandOneHotCategoricals` round trip holds;
  - every value lies in [0, 1].
- **New block, "on the CI model":** it reads the two tracked files and never skips. A missing file fails the run with a message naming the file, because a tracked file that's missing was deleted.
- **Real-model block:** it keeps `missingArtifact()` and its skip title for the gitignored bundles.
- Update the header comment and the `takeit-score.ts` header to say that CI runs the made-up model, and that the real-model run stays local.

### Gate

- `scripts/_lib/gate-plan.mjs`: add both new fixture paths to `guarded` as two literal entries, with one RULES row each. The guard in `gate-plan.test.mjs` ("gives every guarded pattern a RULES row") matches pattern strings exactly.
  - `takeit_ci_parity_fixture.json` runs `takeit-score.parity.test.ts`.
  - `takeit_ci_model.json` runs `takeit-score.parity.test.ts` and `takeit-model-sync.test.ts`.
  - Add `takeit-score.parity.test.ts` to the existing `ml/requirements.txt` RULES row, so an XGBoost pin bump runs the version check below.
  - `gate-plan.test.mjs` itself needs no edit to pass; adding table rows there is optional.
- **XGBoost version check:** `api/__tests__/takeit-model-sync.test.ts` asserts that `takeit_ci_model.json`'s `xgb_model.version` equals the `xgboost==` pin in `ml/requirements.txt`. It already reads that pin for the sidecar's per-release fixture rule.
  - Without it, a pin bump leaves the CI model on the old release, and nothing notices. The layout test compares key names only, and a release can change a value's format without adding a key.
  - This has happened once already: the production bundles say `[3, 2, 0]` while the pin reads `3.4.1`.
  - The cost: every future pin bump also regenerates the CI model in the same commit, as it already adds a sidecar fixture.
- `.github/workflows/ci.yml`: add the two new fixture paths, as literal lines, to the `app:` path filter under its existing Take-It comment. `scripts/_lib/ci-split.test.mjs` ("covers every guarded pattern") fails without them, because its `filterCovers` accepts only an equal string or a `<prefix>/**` entry. `ci.yml` is itself guarded, so this change also runs the ci-split and deploy-gate tests.

### Tests

- **The parity test:** as above.
- **An ml test for the new script** (`ml/tests/test_takeit_ci_parity_model.py`):
  - the training-data builder: its shape, its NaN columns and rates, the label's dependence on the named columns, and its seeding (two calls give equal frames). No model is trained;
  - the new coverage check (missing values sent both ways) on hand-built inputs;
  - `main` exiting 1 and writing nothing on a coverage gap, as the existing `test_main_*` tests do for the production generator (R4);
  - **the exporter's layout:** `build_bundle` run on a tiny in-memory model (a few trees, trained in the test) and an `IsotonicRegression`. The test compares its key paths with the committed `takeit_ci_model.json`: the top-level keys, the keys of `isotonic`, and the key set of `xgb_model.learner.gradient_booster.model.trees[0]`. It compares key paths, not bytes, because retraining on a CI runner isn't promised to give the same bytes.
- **An ml test for the generalized generator** (Phase 1, in `ml/tests/test_takeit_generate_parity_fixture.py`):
  - it trains a tiny model in the test and builds a `Bundle` with the new constructor;
  - it runs `generate_one` with a small pool, by a parameter or a monkeypatched `POOL_SIZE`;
  - it asserts the row rules (keys, one-hot groups, ticker bucket, nulls present) and an empty `_coverage_gaps`.
  - Today `generate_parity_fixture.py` is omitted from ml coverage and has no test of its row path. A later edit that, say, drops the null groups would produce a fixture with no NaN rows, and nothing would fail.
  - Budget: under 5 s. The ML Quality Gate already sits at its 20-minute limit. Review 2's probe ran the full `_select` with the 200k pool in 4.9 s.

## Files, in two phases

The generalization is checked on its own (same bytes for the production bundles), and it is the larger part of the owner read. So it ships first.

**Phase 1: generalize the Phase 4 generator.**

- Modified:
  - `ml/src/takeit/generate_parity_fixture.py`: `generate_one` and its helpers take a `Bundle` and a null-group table; the in-memory `Bundle` constructor; the tree fields; the missing-value check;
  - `ml/tests/test_takeit_generate_parity_fixture.py`: the tiny-model test of the row path and the missing-value check, plus any signature updates.
- Check: with the production bundles copied into the worktree's `ml/data/takeit/`, the regenerated `takeit_parity_fixture.json` hashes the same as the committed one.
- Owner read.

**Phase 2: the CI model.**

- New:
  - `ml/src/takeit/generate_ci_parity_model.py`;
  - `ml/tests/fixtures/takeit_ci_model.json`;
  - `ml/tests/fixtures/takeit_ci_parity_fixture.json`;
  - `ml/tests/test_takeit_ci_parity_model.py`.
- Modified:
  - `api/__tests__/takeit-score.parity.test.ts`;
  - `api/__tests__/takeit-model-sync.test.ts` (the version check);
  - `api/_lib/takeit-score.ts` (header comment only);
  - `scripts/_lib/gate-plan.mjs`;
  - `.github/workflows/ci.yml` (the `app:` path filter only);
  - `ml/pyproject.toml`: the new script joins its sibling in `[tool.coverage.run] omit`, so `make review`'s `--cov-fail-under=70` doesn't count it. Its pure parts have their own test.
- Owner read: the new script is under `ml/src/takeit/`.
- Ten files, over the five-file rule, which the owner treats as soft (memory `five-file-phase-rule-soft`). The fixture, the script, the test and the gate rows have to agree in one commit, or the gate is red between commits.

## Data dependencies

None. No database, Blob, env var or migration. The script reads no file except the Python modules it imports.

## Acceptance

1. In a fresh worktree with no `ml/data/`, `npx vitest run api/__tests__/takeit-score.parity.test.ts` reports the CI-model block's tests as passed. Only the real-model block skips.
2. With the production bundles copied into `ml/data/takeit/`, both blocks pass. Regenerating `takeit_parity_fixture.json` with the generalized generator gives the same bytes as the committed one.
3. Each of these scorer mutations fails the CI-model block. The builder runs each, reverts it, and lists it in the report:
   - `<` to `<=` in `walkTree`;
   - ignoring `default_left`: always sending a missing value right, then always left;
   - dropping the base score;
   - interpolating in the wrong segment of `applyIsotonic`: the binary search's `lo` one segment to the right. The riser rows catch this; a `<=` to `<` change in the search moves a value only when it sits exactly on a knot, so it isn't the mutation to use;
   - the two clip returns swapped, the lowest knot's `y` above the range and the highest's below it. A deleted clip goes unseen on flat ends, as "Not covered" says;
   - the ticker bucket off by one: a ticker in `top_tickers` scored as `OTHER`;
   - `Math.fround` dropped from `walkTree`'s comparison (the near-threshold float64 values in `_value_catalog` catch it);
   - `Math.fround` dropped from `applyIsotonic`'s steps.
4. CI's App Tests run on the push shows the CI-model tests as passed.
5. Running the script twice gives byte-identical files.

## Open questions (defaults in force unless the owner says otherwise)

1. **Generalize the Phase 4 generator or write a separate one?** Default: generalize, so both fixtures follow one set of row rules. Cost: a larger diff for the owner to read.
2. **Model size:** default 60 trees at depth 4, compact JSON under 250 KB.
3. **The float-drift gap:** neither block tests it, because `DRIFT_BOUND` keeps those rows out. Fixing the gap is the separate session already suggested (TS sums leaves in float64, XGBoost in float32). Default: leave it to that session.

## Non-goals

- The production bundles stay gitignored and out of CI.
- No change to the scorer's behavior, and no fix for the float-drift gap.
- No change to `ci.yml` beyond the two `app:` filter lines, and none to the sidecar's fixture models (`sidecar/tests/fixtures/takeit/`). Those models lack `isotonic`, `categorical_cols` and `top_tickers`, which the TypeScript scorer needs.
