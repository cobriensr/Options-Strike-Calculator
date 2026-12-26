# Take-It float32 scoring Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** make `predictTakeitScore` compute XGBoost's margin bit for bit and sklearn's
calibration bit for bit, and make the parity fixtures and tests prove it.

**Architecture:** the scorer emulates float32 with `Math.fround` after every operation,
in XGBoost's and scipy's order (Task 1). The fixture generator emulates the same recipe in
numpy, records XGBoost's own margin on every row, and reports a mismatch as a gap; the
parity test then asserts the margin exactly (Task 2).

**Tech Stack:** TypeScript (Vitest), Python 3.14 (numpy, pandas, xgboost 3.4.1,
scikit-learn 1.8.0, pytest).

**Spec:** `docs/superpowers/specs/2026-12-26-takeit-float32-scoring-design.md` (approved
2026-12-26). Read its "Design" section before your task; this plan does not repeat it.

## Global Constraints

- Constants: `DRIFT_BOUND = 1.2e-7`, `CAL_BUDGET = 5e-6` (unchanged),
  `PARITY_TOLERANCE_RAW = 1.2e-7`, `PARITY_TOLERANCE_CAL = 1e-5` (unchanged), sigmoid clamp
  `Math.fround(88.7)`.
- Error messages, exact text: `logit not finite: <value>`, `base_score <p> out of (0, 1)`,
  `base_score <p> gives no finite logit` (`<p>` is the parsed `base_score`, printed as
  today's message prints it).
- Every new or changed expected value in a test comes from an oracle its comment names
  (XGBoost, sklearn/scipy, or a numpy float32 chain written from the spec), with how to
  regenerate it. Never from the scorer.
- Python transcendentals: `math.log` / `math.exp` on a Python float, then `np.float32(...)`.
  Never numpy's float32 `log` or `exp`.
- `ScoreResult`, `walkTree`, `assertBundleCompat`, `featuresFromRow`,
  `TAKEIT_GATE_EXEMPT_MIN_PROB` and `api/_lib/takeit-detect.ts` do not change.
- `ml/data/takeit/` holds the gitignored production bundles: never commit a file from it,
  and never print a production model value (base score, leaf, knot, margin, probability).
  Counts and differences only.
- Trade math, owner read: commit on `fix/takeit-float32-scoring`, never push.
- Python: `F:/dev/strike-calculator/ml/.venv/Scripts/python`, run from the worktree root.

## Review Focus

- A margin exactly at the clamp, `-Math.fround(88.7)`: XGBoost's clamped value
  `3.006635794144578e-39`, the same as any margin below it (Task 1, Step 1).
- `base_score` `0.5` with one leaf of `0`: the base is `-0`, the margin `0`, and `prob_raw`
  exactly `0.5` (Task 1, Step 1).
- The Python sigmoid emulation at margins -1000 and 1000 gives `3.006635794144578e-39` and
  `1.0`, the values XGBoost and the TypeScript scorer give (Task 2, Step 1).
- A margin mismatch on a pool row that is never written still produces the gap: the check
  covers the whole pool, not only the fixture rows (Task 2, Step 1).

---

### Task 1: The scorer computes in float32

**Files:**

- Modify: `api/_lib/takeit-score.ts` (`predictTakeitScore`, `inverseSigmoid`, `sigmoid`,
  `applyIsotonic`, the file header)
- Test: `api/__tests__/takeit-score.test.ts`

**Interfaces:**

- Produces: `export function predictTakeitMargin(bundle: TakeitBundle, features: ReadonlyArray<number | null>): number`
  in `api/_lib/takeit-score.ts`. It throws today's feature-length `Error` and the
  `BundleSchemaError`s in Global Constraints. `predictTakeitScore` calls it. Task 2's parity
  test imports it.

- [ ] **Step 0: Copy the bundles into the worktree**

Copy `lottery_classifier.joblib`, `lottery_classifier.json`, `silentboom_classifier.joblib`
and `silentboom_classifier.json` from `F:/dev/strike-calculator/ml/data/takeit/` to the
worktree's `ml/data/takeit/`. Check `git status --short` shows nothing under `ml/data/`.

- [ ] **Step 1: Write the failing tests** in `api/__tests__/takeit-score.test.ts`

Write a scratch oracle (numpy float32 for margins, sklearn `IsotonicRegression` or scipy
`interp1d` with float32 knots for calibration) outside the repo, and search it for the
values below. Each comment says how to regenerate its numbers.

- `describe('predictTakeitMargin')`:
  - `it.each` of 3+ hand-built bundles with non-float32-exact leaves (for example 0.1, 0.2,
    0.3) and a `base_score` where `Math.log(p / (1 - p))` and the spec's formula differ:
    `expect(predictTakeitMargin(bundle, features)).toBe(<oracle margin>)`. Choose the cases
    so each of these fails at least one: float64 sum (today's); float32 sum without
    `fround(leaf)`; base added after the trees; today's base formula.
  - `it('starts at -0 for base_score 0.5 and returns exactly the leaf')`: base `'0.5'`, one
    `leaf(0)`: `predictTakeitMargin` is `0` and `predictTakeitScore(...).prob_raw` is `0.5`.
  - Overflow: replace the two "leaves summing past ±MAX_VALUE" cases in the
    `logit not finite` table with `[leaf(3e38), leaf(3e38)]` → `'Infinity'` and
    `[leaf(-3e38), leaf(-3e38)]` → `'-Infinity'`. Keep the empty-`split_conditions` NaN case.
- `base_score` error table: add `['[0.99999999]', 'base_score 0.99999999 out of (0, 1)']`
  and one value that rounds to 0 in float32, and a separate case
  `'1e-40'` → `'base_score 1e-40 gives no finite logit'`.
- Sigmoid, through `predictTakeitScore` with `base_score '0.5'` and one leaf-only tree whose
  leaf is the margin (each is float32-exact, so the margin equals it):
  `-1000` and `-88.92089080810547` → `prob_raw` `3.006635794144578e-39`;
  `-Math.fround(88.7)` → `3.006635794144578e-39`; `-88.22089385986328` →
  `4.8545911374806087e-39`; `-50.22089385986328` → `1.546474966877347e-22`;
  `999.7791137695312` → `1`. Rename `saturates to exactly 0 or 1 for huge logits, never NaN`
  to `saturates the way XGBoost does, never NaN`; its low case expects the subnormal and its
  calibrated values stay `0.75` / `0.125`. Add 2+ ordinary margins, pinned bit for bit,
  where `Math.fround(sigmoid64(m))` and the float32 chain differ.
- `applyIsotonic`:
  - In `matches a numpy float32 oracle bit for bit on non-dyadic knots`, the x = 0.16 case
    expects `0.27000001072883606`; re-derive the other four from sklearn (they should not
    move). Rewrite the block's comment: the oracle is now sklearn/scipy.
  - Add: knots where scipy's result on an interior knot is not that knot's `y` (pin it);
    a spline whose last segment is a riser, so an input at or above the top knot is not
    `ys.at(-1)` (pin it); a one-knot spline returns `Math.fround(ys[0])`. Each of today's
    order, today's segment choice and today's top clip must fail one of these.
  - The dyadic, float32, NaN and shared-x cases keep their expected values.
- Re-derive any other pinned value that moves from the oracle and update its comment: the
  `makeBundle` table's `ln 3` cases (the plan review's scratch port gives
  `0.7500000596046448`), the hard-coded `0.75` in
  `scores non-numeric row values from untyped JSON as missing`, and
  `treats base_score as a probability and converts it to a logit`.

- [ ] **Step 2: Run the tests and see the new ones fail**

Run: `npx vitest run api/__tests__/takeit-score.test.ts`
Expected: FAIL on `predictTakeitMargin` not exported, the sigmoid, base and isotonic cases.

- [ ] **Step 3: Implement the scorer changes in `api/_lib/takeit-score.ts`**

As the spec's "The scorer" section says: `predictTakeitMargin` (base from `p32`, range check
on `p32`, non-finite base check, base-first `m = fround(m + fround(leaf))`, finite check);
XGBoost's clamped sigmoid (leave out `+ 1e-16f`, with a one-line comment why); scipy-exact
`applyIsotonic` with the one-knot case and the `range === 0 → y0` guard. Remove
`inverseSigmoid` and the float64 `sigmoid` (nothing else uses them). Rewrite the file
header's "Prediction" block and `applyIsotonic`'s doc comment. The header's parity sentence
("raw probability within 1e-6, calibrated within 1e-5") becomes one that names
`PARITY_TOLERANCE_RAW` and `PARITY_TOLERANCE_CAL` in the parity test instead of numbers,
so Task 2's tolerance change does not leave it stale.

- [ ] **Step 4: Run the tests and the parity file**

Run: `npx vitest run api/__tests__/takeit-score.test.ts api/__tests__/takeit-score.parity.test.ts`
Expected: PASS, and the real-model parity block listed as run, not skipped.

- [ ] **Step 5: Prove the mutations**

For each mutation named in Step 1 (four margin, the missing clamp, `fround(sigmoid64)`,
today's isotonic order, today's segment choice, today's top clip), apply it to the scorer,
run `npx vitest run api/__tests__/takeit-score.test.ts`, record which test fails, and revert.
List them in the report.

- [ ] **Step 6: Gate and commit**

Run: `npm run review` (from PowerShell at `F:`). Expected: exit 0.

```bash
git add -- api/_lib/takeit-score.ts api/__tests__/takeit-score.test.ts && git commit -m "fix(takeit): Score in float32 the way XGBoost and sklearn do"
```

### Task 2: Fixtures record XGBoost's margin, and the parity check asserts it

**Files:**

- Modify: `ml/src/takeit/generate_parity_fixture.py` (`_ts_style_raw`, `generate_one`,
  `bundle_from_parts`, `DRIFT_BOUND` and its comment, the module docstring). `_score` does
  not change: its `agree` rule calls `_ts_style_raw` as today.
- Modify: `ml/src/takeit/generate_ci_parity_model.py` (module docstring only: the
  exit-status list)
- Test: `ml/tests/test_takeit_generate_parity_fixture.py`
- Regenerate: `ml/tests/fixtures/takeit_parity_fixture.json`,
  `ml/tests/fixtures/takeit_ci_parity_fixture.json`
- Modify: `api/__tests__/takeit-score.parity.test.ts`,
  `api/__tests__/takeit-parity-fixture-shape.test.ts`

**Interfaces:**

- Consumes: `predictTakeitMargin` from Task 1.
- Produces, in `generate_parity_fixture.py`:
  - `_xgb_margin(bundle: Bundle, frame: pd.DataFrame) -> np.ndarray` (float32, XGBoost's
    `predict(output_margin=True)`);
  - `_ts_style_margin(bundle: Bundle, frame: pd.DataFrame) -> np.ndarray` (float32);
  - `_ts_style_sigmoid(margin: np.ndarray) -> np.ndarray` (float32, XGBoost's clamped
    sigmoid);
  - `_ts_style_raw(bundle: Bundle, frame: pd.DataFrame) -> np.ndarray` (float32,
    `_ts_style_sigmoid(_ts_style_margin(...))`);
  - each fixture row gains `"expected_margin": float`, written after `"features"`.

- [ ] **Step 1: Write the failing Python tests**

In `ml/tests/test_takeit_generate_parity_fixture.py`, on the `tiny_parts` / `tiny_run`
model. "The tiny frame" below is `_tiny_frame(3000, seed=7)[0]`, the 3,000 rows the model
was trained and calibrated on.

- `test_the_scorer_margin_matches_xgboost_on_every_row`: `_ts_style_margin` equals
  `_xgb_margin` (`np.array_equal`) on the tiny frame.
- `test_the_scorer_raw_is_within_two_float32_steps_of_xgboost`: on the tiny frame, at most
  0.5% of rows differ from `predict_proba` (`(diff != 0).mean() <= 0.005`), and
  `np.abs(diff).max() <= 1.2e-7`. The bound allows for glibc's `expf` on CI's Linux, which
  differs from the emulation on about 0.06% of inputs (measured 2026-12-26 in WSL Ubuntu,
  glibc 2.39), against about 0.01% for Windows' `expf`.
- `test_the_sigmoid_emulation_clamps_as_xgboost_does`: `_ts_style_sigmoid` of margins
  `-1000.0` and `1000.0` gives `3.006635794144578e-39` and `1.0` exactly.
- `test_steady_uses_the_new_drift_bound`: a made-up bundle with one segment of slope 50 and
  one of slope 30; a probability inside the first is not steady, inside the second is.
- `test_a_float64_calibrator_is_refused`: `bundle_from_parts` with a calibrator fitted on
  float64 input raises `ValueError` whose message names float32. The dtype check runs
  before the knot check, so the knot message cannot fire first.
- `test_a_margin_mismatch_is_reported_as_one_gap`: monkeypatch `gen._xgb_margin` so that,
  only when its frame has more than `_POOL` rows, it adds one float32 step (`np.nextafter`)
  to row 0 of its result. Then
  `generate_one(bundle, _NULL_GROUPS, 0, pool_size=_POOL)` returns exactly one gap, and it
  starts with `f"{alert_type}: 1 of {_POOL + n_rows} rows checked"` (`n_rows` from the
  returned block) and contains `"the scorer's margin differs from XGBoost's"`. Row 0 is a
  pool row and the total counts the pool, so a check that ran only on the written rows
  fails this test.
- `test_every_row_carries_xgboosts_margin` (on `tiny_run`): each row's `expected_margin`
  equals `_xgb_margin` for its features, and
  `test_the_tiny_model_fixture_meets_every_coverage_check` still passes (no margin gap).

Run: `F:/dev/strike-calculator/ml/.venv/Scripts/python -m pytest ml/tests/test_takeit_generate_parity_fixture.py -q`
Expected: FAIL on the missing helpers and field.

- [ ] **Step 2: Implement the generator changes**

As the spec's "The fixture generator" section says. `generate_one` keeps the pool as a
named array, calls `_xgb_margin` once on `np.vstack([pool, chosen])`, compares it with
`_ts_style_margin` on the same rows, takes the written rows' `expected_margin` from the
tail of that one result, and appends the gap
`f"{n} of {total} rows checked (pool and fixture): the scorer's margin differs from XGBoost's"`,
where `total = len(pool) + len(chosen)`, to the list `_coverage_gaps` returns, printed as
the other gaps are. `bundle_from_parts` refuses a calibrator whose `X_thresholds_` or
`y_thresholds_` dtype is not `float32`, before its knot check. Update both modules'
docstrings: the drift paragraph, the exit-status lists, and the generator docstring's
opening "to 1e-6 raw".

Run: the pytest command above, plus `ml/tests/test_takeit_ci_parity_model.py`.
Expected: PASS.

- [ ] **Step 3: Write the failing TypeScript checks**

- `takeit-score.parity.test.ts`: add `expected_margin: number` to `ParityRow`; in
  `registerParityTests` add `it('margin matches XGBoost exactly for all … rows')`
  comparing `predictTakeitMargin(bundle, features) === row.expected_margin`, reporting the
  first five mismatches like the raw test; the one-hot test also asserts the margin;
  `PARITY_TOLERANCE_RAW = 1.2e-7`; rewrite the comment above the tolerances per the spec,
  and the file header's "match Python's to 1e-6" line.
- `takeit-parity-fixture-shape.test.ts`: add `expected_margin: number` to `ParityRow`. Add
  a `describe.each` over both fixture files (`takeit_parity_fixture.json`'s two blocks and
  `takeit_ci_parity_fixture.json`'s one block) with
  `it('gives every row a finite expected_margin')` and
  `it('holds expected_prob_raw within two float32 steps of the sigmoid of expected_margin')`.
  Write the clamped float32 sigmoid inline in the test (its own oracle, not an import from
  the scorer); bound `1.2e-7`. The production-only row rules stay as they are.

Run: `npx vitest run api/__tests__/takeit-score.parity.test.ts api/__tests__/takeit-parity-fixture-shape.test.ts`
Expected: FAIL on the margin and shape checks, because today's fixtures have no
`expected_margin`.

- [ ] **Step 4: Regenerate both fixtures**

Run: `F:/dev/strike-calculator/ml/.venv/Scripts/python -m ml.src.takeit.generate_parity_fixture`
then `F:/dev/strike-calculator/ml/.venv/Scripts/python -m ml.src.takeit.generate_ci_parity_model`.
Expected: both exit 0; `git status --short` shows the two fixture files changed and
`ml/tests/fixtures/takeit_ci_model.json` unchanged. Report, per block, the row count and
how many rows sit on a riser with slope above 5 (the old steep threshold).

- [ ] **Step 5: Run the TypeScript checks on the new fixtures**

Run: the vitest command in Step 3.
Expected: PASS, both parity blocks run (the real-model block not skipped).

- [ ] **Step 6: Lint the Python, gate and commit**

`npm run review` only seals `ml/**`; CI's ML Quality Gate runs ruff and the whole ml suite.
From `ml/`, with `F:/dev/strike-calculator/ml/.venv/Scripts/python` as `python`:
`python -m ruff format --check .`, `python -m ruff check src/ tests/`, then
`python -m pytest --cov --cov-fail-under=70 -q`. Expected: all pass. Then run
`npm run review` (from PowerShell at `F:`). Expected: exit 0.

```bash
git add -- ml/src/takeit/generate_parity_fixture.py ml/src/takeit/generate_ci_parity_model.py ml/tests/test_takeit_generate_parity_fixture.py ml/tests/fixtures/takeit_parity_fixture.json ml/tests/fixtures/takeit_ci_parity_fixture.json api/__tests__/takeit-score.parity.test.ts api/__tests__/takeit-parity-fixture-shape.test.ts && git commit -m "test(takeit): Record XGBoost's margin in the parity fixtures and match it exactly"
```

## After each task, and after both (the controller, not the implementer)

- Each task: Strict review (`code-reviewer` on Sonnet) of its commit range; every fix is
  reviewed again until the verdict is `pass`. Fixes are new commits on the branch.
- Both tasks done: a whole-branch review on Opus, its one fix wave, then the owner read of
  the whole diff (`api/_lib/takeit-score.ts` and `ml/src/takeit/` are trade math). No push
  before the owner's yes.
- Shipping, per the spec's "Shipping" section: push so the Vercel deploy lands after 15:05
  CT on a trading day, or on a non-trading day; check CI (App Tests ran the parity file,
  ML Quality Gate green) and the Vercel deploy; then an As-built note in the spec with the
  commits, the deploy time in CT, the first session scored by the new code and the fixture
  row counts.
