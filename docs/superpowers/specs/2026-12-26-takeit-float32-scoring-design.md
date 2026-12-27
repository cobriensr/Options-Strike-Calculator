# Take-It scorer: float32 arithmetic that matches XGBoost — design

**Status:** approved by the owner 2026-12-26 ("Approve as written"; Phase 2 kept as one
phase). Adversarial spec review done the same day (verdict revise, nothing blocking; its
fixes are in). Trade math: the owner reads the diff before it ships. Owner read approved and
shipped 2026-12-27 (see "As built").

**Goal:** make the live TypeScript Take-It scorer compute the same probability XGBoost and
sklearn compute for the same model and row, by doing its arithmetic in float32 in the same
order they do, and tighten the parity check so it proves that.

## Why

The live Take-It score is computed in TypeScript (`predictTakeitScore` in
`api/_lib/takeit-score.ts`), not by XGBoost. `scoreLottery` and `scoreSilentBoom` in
`api/_lib/takeit-detect.ts` call it and store `prob_calibrated` as `takeit_prob` on
`lottery_finder_fires` and `silent_boom_alerts`. That number is shown on every fire, colours
the badge (`src/components/TakeItScore/takeit-prob-class.ts`: 0.55 and 0.70), exempts a gated
Silent Boom alert at `TAKEIT_GATE_EXEMPT_MIN_PROB` (0.70), and feeds the `minTakeitProb`
filters in the Lottery Finder and Silent Boom feeds.

Today the scorer adds the tree outputs in float64 while XGBoost adds them in float32, and
its calibration step does its float32 operations in a different order from scipy, which
sklearn's calibrator calls. So the live score is not quite the model's score. Measured on
made-up rows (below), the gap is at most about 0.00064 in calibrated probability (lottery)
and 0.0002 (silent boom). That is small, but a fire within that distance of 0.55 or 0.70
can land on the wrong side, and the parity check had to be built around the gap: it keeps
fixture rows off the steepest parts of the calibrator (`DRIFT_BOUND`), so those parts are
the least tested.

## Goals

1. The tree sum (the margin) is bit-identical to XGBoost's `predict(output_margin=True)`.
2. The calibration step is bit-identical to sklearn's `IsotonicRegression.transform` for any
   float32 input.
3. The raw probability matches XGBoost's `predict_proba` to within 2 float32 steps; the last
   difference comes from the C runtime's `expf`, which JavaScript cannot reproduce.
4. The parity check asserts goal 1 exactly on every fixture row and holds raw probability to
   the 2-step bound, and its fixtures can include rows on the steep risers.
5. Comments that say the gap cannot be closed are corrected.

## Non-goals

- Past rows. Stored `takeit_prob` values keep the score they were shown with (owner
  decision, 2026-12-25: "New fires only"). No backfill, no re-score, and
  `scripts/backfill_takeit.py` stays blocked (owner, 2026-12-20).
- The model, the bundle format, `ml/src/takeit/export_model.py`, the sidecar (it computes
  SHAP values only) and the feature pipeline. No model is retrained.
- Bit-exact raw probability. See "Why raw probability can't be exact".
- A column or flag marking which scorer computed a row (open question 3).

## Anti-goals

- A live score that depends on a network call. Scoring stays in-process in TypeScript.
- A parity check that passes because its tolerance or fixture rules were loosened. Every
  tolerance in this change gets tighter or stays the same.
- A scorer that matches the committed CI model and drifts on a real model. Both fixtures are
  regenerated and both must pass.

## Owner decisions

- 2026-12-25, past scores: "New fires only (Recommended)". Past rows keep their stored
  scores; the cut-over is the deploy (record it in an As-built note).
- 2026-12-25, approach: "Emulate 32-bit in TS (Recommended)".

## Approaches

The three offered on 2026-12-25, in the words shown:

1. **Emulate 32-bit in TS (picked).** "The scorer emulates XGBoost's 32-bit tree sum, base
   score and sigmoid, plus scipy's calibration order. The parity check keeps its tolerance
   and a tighter guard, so it can test the steep stretches. Both fixtures are regenerated.
   Only new fires are affected." `Math.fround` rounds a double to the nearest float32, so
   every float32 operation can be written as a double operation followed by `fround`. For
   `+ - * /` this is exact emulation: the double result of two float32 operands rounds to
   the same float32 as the float32 operation would.
2. **Score in the sidecar.** "Live scores come from real XGBoost on the Railway sidecar. An
   exact match, but every fire's score then depends on a network call to Railway, a bigger
   change with new failure modes."
3. **Leave it as is.** "Keep today's scorer and its gap of up to about 0.00064. Only
   correct the DRIFT_BOUND comment that says no scorer change can help."

## What the code does today

All in `api/_lib/takeit-score.ts`, read 2026-12-26:

- `predictTakeitScore`: `parseBaseScore` reads `base_score`, `inverseSigmoid` turns it into a
  logit as `Math.log(p / (1 - p))` in float64, `logit += walkTree(...)` adds each tree's leaf
  in float64, a finite check throws `BundleSchemaError('logit not finite: …')`, then
  `probRaw = Math.fround(sigmoid(logit))` with a float64 two-branch `sigmoid`, then
  `applyIsotonic`.
- `walkTree` already compares `Math.fround(value) < Math.fround(threshold)`, routes a missing
  value by `default_left`, and throws on a non-zero `split_type`. It returns the leaf from
  `split_conditions` as a float64 parsed from the JSON. Nothing about the walk changes.
- `applyIsotonic` rounds the input and knots to float32, clips with `xf <= x0f` / `xf >= xnf`
  (returning `ys[0]` or `ys.at(-1)` directly), binary-searches with
  `Math.fround(xs[mid]) <= xf`, then computes `dx`, `range`, `t = dx / range`, `dy`,
  `inc = t * dy` and `y0 + inc`, each wrapped in `Math.fround`. Its doc comment says
  np.interp "is the same semantics"; its inline comment already admits the order differs
  from scipy.

sklearn 1.8.0 and scipy 1.17.1 in `ml/.venv`, read 2026-12-26:

- `IsotonicRegression._transform` casts the input to `X_thresholds_.dtype` (float32 for our
  calibrators), clips it to `[X_min_, X_max_]` when `out_of_bounds == "clip"`, calls `f_`, and
  casts the result back to that dtype.
- `f_` is `scipy.interpolate.interp1d(X, y, kind="linear")`. With float32 knots it uses
  `_call_linear`, not the `np.interp` path (that one is taken only for float64 or int
  knots): `i = searchsorted(x, x_new)` (side `left`), `i = clip(i, 1, len(x) - 1)`,
  `lo = i - 1`, `hi = i`, `slope = (y_hi - y_lo) / (x_hi - x_lo)`,
  `y_new = slope * (x_new - x_lo) + y_lo`, all on float32 arrays.

That differs from today's `applyIsotonic` in three ways: the operation order; the segment an
input exactly on an interior knot `x_k` uses (scipy takes `k-1..k`, so it computes `y_k` by
interpolation, while today's search takes `k..k+1` and returns `y_k` itself); and an input at
or above the top knot (scipy interpolates on the last segment at `x_max`, today returns
`ys.at(-1)`). On today's two production calibrators the last two give the same bits
(checked 2026-12-26: every interior on-knot input and the top clip return the knot's own
`y`), but a refit need not.

XGBoost 3.4.1, measured 2026-12-26 by loading a one-tree model with edited leaves:

- the sigmoid is clamped: every margin at or below about -88.7 gives the same raw
  probability, `3.006635794144578e-39` (a float32 subnormal), where today's scorer gives 0.
  Margins of -88.22089385986328 and -50.22089385986328 give `4.8545911374806087e-39` and
  `1.546474966877347e-22`, and a margin of 999.7791137695312 gives 1. (Each margin is the
  edited leaf plus that model's base; a spec-review probe got the same values from a
  zero-tree booster given those margins.)

## The probe (2026-12-25)

A read-only probe compared XGBoost 3.4.1 (Windows build) with candidate TypeScript formulas
on 400,000 made-up rows per production model, drawn by `generate_parity_fixture`'s own row
sampler (`_Space.sample`), plus exhaustive sweeps of each calibrator's steep risers. Node
v24.22.1, sklearn 1.8.0, scipy 1.17.1, numpy 2.4.4. Its scripts are not committed. Counts and
differences only; no production values are recorded here.

**Margin: bit-exact on all 400,000 rows of both models** with this recipe:

- `p32 = fround(p)`, then `base = -fround(Math.log(fround(fround(1 / p32) - 1)))`. This is
  XGBoost's `-logf(1.0f / base_score - 1.0f)` with the `logf` done in double and rounded
  once.
- Start the sum at `base`, then for each tree in order `m = fround(m + fround(leaf))`. Every
  leaf is rounded to float32 first: none of the leaf strings in either bundle is exactly a
  float32 when parsed as a double.

The alternatives each failed on many rows: `fround(Math.log(fround(p / fround(1 - p))))`
(168,990 / 133,557 exact), today's `Math.log(p / (1 - p))` (exact on lottery by
coincidence, 238,462 on silent boom), trees first and base last (28,154 / 30,646), and raw
double leaves (144,944 / 158,723). A prefix test (the first k trees, k = 1..299, on 5,000
rows) confirmed the order.

Caveat: across 3,600 random float32 base scores the base formula matched XGBoost on 3,595;
the other 5 are one float32 step off, because Windows' `logf` is not always correctly
rounded. A future refit can land on such a base (roughly 1 in 700). Phase 2's generator
check reports it.

**Sigmoid:** `fround(1 / fround(1 + fround(Math.exp(fround(-m)))))` gives XGBoost's raw
probability exactly on 399,980 (lottery) and 399,974 (silent boom) of 400,000 rows; the rest
are 1 or 2 float32 steps off, at most 5.96e-8. XGBoost's own form (clamp, then
`1 / (expf(x) + 1 + 1e-16f)`) gives the same counts. A float32 two-branch form is worse.

**Why raw probability can't be exact:** XGBoost on Windows calls the C runtime's `expf`
(UCRT), which differs from a correctly rounded float32 exp on about 33–36 of 400,000 inputs.
Calling `ucrtbase.dll`'s `expf` through ctypes reproduced XGBoost on all 400,000; V8 has no
way to call it. V8 implements `Math.exp` itself, so the TypeScript result is the same on the
Windows dev box and on Vercel's Linux. XGBoost's own result on Linux (glibc `expf`) was not
measured.

**Isotonic in scipy's order** (`slope = fround(dy / range)`, then
`fround(fround(slope * dx) + y0)`) matched sklearn on 2,001,400 (lottery) and 2,000,440
(silent boom) edge and uniform inputs, none differing. Today's order differs on 336 and 705
of them, and on 7,909 and 11,059 inputs of the riser sweep.

**All of it together:** calibrated probability exact on 399,999 rows (the other off by
8.1e-6, lottery) and on all 400,000 (silent boom). In the exhaustive riser sweep (every
margin that lands on a steep riser: 257,139 lottery, 572,454 silent boom) the worst
difference is 2.67e-5 and 2.75e-5, with one margin per model over 1e-5.

**Today, for comparison:** worst calibrated difference 4.5e-4 (lottery, 237 rows over 1e-5)
and 2.08e-4 (silent boom, 938 rows over 1e-5) on the 400,000 rows; 6.4e-4 and 7.4e-5 in the
sweep. The worst raw difference is 4.17e-7 and 4.40e-7, inside today's `DRIFT_BOUND`.

**For the Python side:** emulate `expf` as `np.float32(math.exp(float(x)))`. numpy's own
float32 `exp` matched XGBoost on only 319,231 and 299,883 rows.

## Design

### The scorer (`api/_lib/takeit-score.ts`)

- **New export `predictTakeitMargin(bundle, features): number`.** It holds today's
  feature-length check, computes the base and the float32 sum by the probe's recipe, and
  throws `BundleSchemaError` when the margin is not finite (keep the message text
  `logit not finite: <value>`; it is what the tests and any logs match). `predictTakeitScore`
  calls it. `ScoreResult` is unchanged, so `takeit-detect.ts` does not change.
- **Base score.** `inverseSigmoid` is replaced by the base formula above. The range check
  runs on `p32`, so a `base_score` that rounds to 0 or 1 in float32 (for example
  `[0.99999999]`) throws `base_score <p> out of (0, 1)` instead of giving an infinite base.
  The message keeps printing the parsed `p`, so today's five error cases keep their text.
  A `base_score` that rounds to a float32 subnormal (for example `1e-40`) passes that check
  but overflows `1 / p32`, so the base comes out infinite: throw
  `base_score <p> gives no finite logit` when the base is not finite. No real export can
  produce either case; both fail closed.
- **Sigmoid.** XGBoost's form: `x = Math.min(-m, Math.fround(88.7))`,
  `e = Math.fround(Math.exp(x))`, `probRaw = Math.fround(1 / Math.fround(e + 1))`. XGBoost's
  `+ 1e-16f` is left out with a one-line comment: added to a float32 at or above 1 it always
  rounds away. The float64 `sigmoid` helper goes.
- **`applyIsotonic`** follows scipy exactly: round the input to float32; NaN returns NaN (as
  today); clip to `[x0f, xnf]` (clip, then interpolate, never return a knot's `y` directly);
  find `i` = the first index with `fround(xs[i]) >= xf`, clamped to `1..n-1`; then
  `range = fround(x1 - x0)`, `dy = fround(y1 - y0)`, `slope = fround(dy / range)`,
  `dx = fround(xf - x0)`, `result = fround(fround(slope * dx) + y0)`. Two cases differ from
  scipy's arithmetic on purpose:
  - **A one-knot spline** returns `fround(ys[0])` for any non-NaN input, as sklearn's
    `_build_f` does when there is one `y` (the clamp range `1..n-1` would be empty). The
    bundle schema refuses fewer than 2 knots, but `applyIsotonic` is exported and tested
    directly.
  - **A segment whose two knots share an x** (`range === 0`) returns `y0`. scipy would
    return NaN (`Infinity * 0`), but sklearn never writes two knots with the same x, so this
    only matters for a hand-built spline. It keeps today's `x1 === x0` guard and the values
    today's shared-x tests pin (0.125 at x = 0.25, 0.625 at x = 0.625; checked 2026-12-26
    against this rule).

  The empty-spline (input returned unchanged) and knot-count-mismatch behaviour stays. The
  doc comment and the file header's "Prediction" block are rewritten to say what each step
  does in float32 and why.

- Everything else in the file is unchanged: `walkTree`, `assertBundleCompat`,
  `parseBaseScore`, `featuresFromRow`, `TAKEIT_GATE_EXEMPT_MIN_PROB`.

### The fixture generator (`ml/src/takeit/generate_parity_fixture.py`)

- **`_ts_style_raw`** becomes the scorer's float32 recipe in numpy: base as above (with
  `math.log`), the leaf sum in `np.float32` in tree order starting from the base, and the
  clamped sigmoid with `np.float32(math.exp(...))`. Split it so the margin is its own
  function (`_ts_style_margin`) and the raw probability is computed from it. The `agree`
  rule in `_score` keeps its shape: a row may sit on a steep riser only if this raw equals
  XGBoost's exactly.
- **`DRIFT_BOUND` drops from `1e-6` to `1.2e-7`**: two float32 steps at the top of [0.5, 1)
  (2 × 2⁻²⁴ ≈ 1.19e-7), twice the 5.96e-8 the probe measured. `CAL_BUDGET` stays `5e-6`. A
  riser now counts as steep only above a slope of about 42 (it was 5). That alone moves few
  risers: most are steeper than 42 (the spec review counted 84 of 86 lottery risers, 22 of
  26 silent boom, 14 of 26 on the CI model). What lets rows onto the steep risers is the
  `agree` rule: the new recipe matches XGBoost's raw on about 99.99% of rows, where the old
  `_ts_style_raw` matched 27.5% (lottery) and 13.7% (silent boom) of 20,000. Rewrite the
  constant's comment and the module docstring's `DRIFT_BOUND` paragraph: the margin matches
  exactly, the remaining drift is `expf`'s, and delete "no scorer change removes it".
- **Each fixture row gains `expected_margin`**: XGBoost's `predict(output_margin=True)` for
  the row, written as `float()` of the float32 (it round-trips through JSON exactly).
- **A margin check, reported as a gap.** XGBoost's margins come from one helper,
  `_xgb_margin(bundle, frame)` (`predict(output_margin=True)`), which also fills
  `expected_margin`. `generate_one` compares `_ts_style_margin` with `_xgb_margin` on every
  pool row and every row it writes, and on any mismatch adds one entry to the gaps list it
  already returns from `_coverage_gaps`, naming the count over the pool plus the written
  rows, for example
  `3 of 200082 rows checked (pool and fixture): the scorer's margin differs from XGBoost's`.
  Both scripts then
  handle it as they handle a gap today: `generate_parity_fixture.main` writes the file,
  prints the gap and exits 1; `generate_ci_parity_model.main` writes nothing and exits 1.
  Add the new gap to the exit-status lists in both modules' docstrings. A mismatch means the
  1-in-700 base-score case or a recipe bug. If it fires on a real model, exact margin parity
  is not possible for it without changing the bundle (open question 1).
- **A calibrator dtype check.** `_load_bundle` and `bundle_from_parts` refuse a calibrator
  whose `X_thresholds_` or `y_thresholds_` is not float32 (`ValueError`, like the knot
  checks): a float64 calibrator takes scipy's `np.interp` path, which the scorer does not
  emulate.
- `generate_ci_parity_model.py` needs no code change beyond its docstring: it builds its
  block through `generate_one` and already exits 1 on any gap. Re-running it must leave
  `takeit_ci_model.json` byte-identical (the spec review rebuilt it byte-identical on
  Windows); only the fixture changes.

### The parity check (`api/__tests__/takeit-score.parity.test.ts`)

- A new test in `registerParityTests`: for every row,
  `predictTakeitMargin(bundle, features) === row.expected_margin`, reporting the first five
  mismatches as the raw and calibrated tests do. No tolerance.
- `PARITY_TOLERANCE_RAW` drops from `1e-6` to `1.2e-7`, the same value as `DRIFT_BOUND`.
  `PARITY_TOLERANCE_CAL` stays `1e-5`. The comment above them is rewritten: the margin is
  exact, raw differs only where the C runtime's `expf` does, and the generator keeps a row on
  a steep riser only where raw matches exactly.
- The one-hot test (`scores a fixture row identically when inactive one-hots arrive…`) also
  asserts the margin is exact.
- `api/__tests__/takeit-parity-fixture-shape.test.ts`: `expected_margin` is a finite number
  on every row of every block, and `expected_prob_raw` equals the clamped float32 sigmoid of
  `expected_margin` within 2 float32 steps (a fixture whose two columns disagree is a broken
  generator, whatever the scorer does).

## Phases

Each phase leaves `main` green. Phase 1 ships against today's fixtures: the spec review ran
this recipe as a scratch scorer on all 247 rows of today's committed fixtures (82 CI, 82
lottery, 83 silent boom), and margin, raw and calibrated matched exactly on every row,
where today's scorer's raw matched on 46, 34 and 32 of them.

Copy the gitignored bundles from the main checkout's `ml/data/takeit/` into the worktree
before Phase 1 starts, so the real-model parity block runs in both phases. Commit only the
fixture, never a bundle.

### Phase 1: the scorer

Files: `api/_lib/takeit-score.ts`, `api/__tests__/takeit-score.test.ts`.

Tests first. Every new or changed expected value comes from an oracle the comment beside it
names, never from the scorer: XGBoost itself for the sigmoid at extreme margins (the values
in "What the code does today"); sklearn's `IsotonicRegression.transform`, or scipy's
`interp1d`, for the calibration cases; a numpy float32 chain written from this spec for the
margin cases. Each comment says how to regenerate its numbers.

- **Margin, bit for bit.** A bundle whose leaves are not float32-exact (say 0.1, 0.2, 0.3)
  and whose `base_score` is one where `Math.log(p / (1 - p))` and the XGBoost formula differ.
  Pin `predictTakeitMargin` exactly. Each of these must make at least one case fail: the sum
  in float64 (today's); float32 sum with unrounded leaves; base added last; today's base
  formula. Prove each mutation by running it.
- **Float32 overflow.** Replace the two "leaves summing past ±MAX_VALUE" cases (`1e308` is
  already infinite in float32, so they no longer test a sum) with two leaves of `3e38`: finite
  in float32, their float32 sum is infinite, their float64 sum is not. Keep the NaN case.
- **Base range in float32.** Add `[0.99999999]` and a value that rounds to 0 in float32 to the
  `base_score` out-of-range cases, and `1e-40` (a float32 subnormal) as the
  `gives no finite logit` case.
- **Sigmoid.** Margins -1000 and -88.92089080810547 give `3.006635794144578e-39`;
  -88.22089385986328 gives `4.8545911374806087e-39`; -50.22089385986328 gives
  `1.546474966877347e-22`; 999.7791137695312 gives 1 (the XGBoost values measured on
  2026-12-26). The "saturates to exactly 0 or 1" test becomes "saturates the way XGBoost
  does": its low case is the subnormal, its calibrated values still clip to the spline ends.
  Pin a few ordinary margins bit for bit where today's `fround(sigmoid64(m))` and the float32
  chain differ, so that mutation fails.
- **Isotonic in scipy's order.** The five non-dyadic cases in the describe block
  `matches a numpy float32 oracle bit for bit` are re-derived from sklearn; the x = 0.16
  case becomes `0.27000001072883606` (sklearn's value, already quoted in the test's
  comment). Add knots, found by search, where scipy's result on an interior knot is not
  that knot's `y`, and a last segment that is a riser so the top clip is not `ys.at(-1)`;
  pin both. Each of today's order, today's segment choice and today's top clip must fail a
  case.
- Every other pinned value in the file that moves (the `makeBundle` cases built on `ln 3`,
  the base-score-as-probability case) is re-derived from the oracle with its comment updated;
  a value that does not move keeps its test as it is.
- The `walkTree`, `assertBundleCompat`, `featuresFromRow` and NaN tests do not change; the
  shared-x cases keep their values through the `range === 0` guard. Add a one-knot spline
  case (returns `fround(ys[0])`).

Acceptance: `npm run review` passes, including today's parity test on both fixtures at
today's tolerances, with the real-model block run, not skipped (its tests show as passed in
the vitest output); each named mutation was run and failed a test; Strict review passes.

### Phase 2: fixtures and the parity check

Files: `ml/src/takeit/generate_parity_fixture.py`,
`ml/tests/test_takeit_generate_parity_fixture.py`,
`ml/tests/fixtures/takeit_parity_fixture.json`,
`ml/tests/fixtures/takeit_ci_parity_fixture.json`,
`api/__tests__/takeit-score.parity.test.ts`,
`api/__tests__/takeit-parity-fixture-shape.test.ts`, and the module docstring of
`ml/src/takeit/generate_ci_parity_model.py` (its exit-status docstring). Seven files, over
the five-per-phase guide, which the owner treats as soft; two are generated fixtures, and
they change together because the fixture format and its readers must agree.

- Python tests, all on the tiny model the tests already train, so they run in CI:
  - `_ts_style_margin` equals `_xgb_margin` bit for bit on every row;
  - `_ts_style_raw` equals `predict_proba` on all but a few rows and is never more than 2
    float32 steps off;
  - `_steady` at the new `DRIFT_BOUND` marks a segment of slope 50 steep and one of slope 30
    not;
  - a calibrator with float64 thresholds is refused;
  - the margin gap, tested at the `generate_one` level: monkeypatch `_xgb_margin` to add one
    float32 step to one row's margin (this leaves `predict_proba`, and so the `agree` rule,
    untouched), then assert the gaps list holds exactly that margin entry, naming 1 row, and
    no coverage entry;
  - every written row carries `expected_margin`, equal to `_xgb_margin` for it.
- Regenerate the production fixture with
  `ml/.venv/Scripts/python -m ml.src.takeit.generate_parity_fixture`, run from the worktree
  root. It reads the bundles copied before Phase 1; commit only the fixture. Then regenerate the CI fixture with
  `generate_ci_parity_model` and confirm `takeit_ci_model.json` did not change. Both runs
  must exit 0: no coverage gap, no margin mismatch. Report how many fixture rows now sit on
  a riser steep enough that the old rule would have excluded them.
- The TypeScript changes in "The parity check" above.

Acceptance: both parity blocks pass locally (the real-model block runs only where the
bundles are); CI runs the CI-model block on Linux and passes; `npm run review` passes; the
ML Quality Gate passes in CI; Strict review passes.

## Shipping

- One owner read covering both phases, then one push: Phase 2's exact margins against
  XGBoost are the evidence that Phase 1 is right (open question 4). Hold the branch until
  the owner says yes.
- Push so the deploy lands after 15:05 CT, or on a non-trading day, so no session has scores
  from both versions. The detect crons keep scoring fires until 5 minutes after the close
  (`isMarketHours` in `api/_lib/cron-helpers.ts`, `afterCloseMin = 5`). Pushing changes `api/` and redeploys Vercel only; nothing
  under `ml/src/takeit/` is a Railway watch path (`nightly/README.md` lists them), and no
  sidecar file changes.
- After the push: CI green (App Tests running the parity file, ML Quality Gate), Vercel
  deploy ready. Then an As-built note here: the commits, the deploy time in CT, the first
  session scored by the new code, and the fixture row counts.
- What moves for the owner: new fires' `takeit_prob` moves by at most about 0.00064
  (lottery) and 0.0002 (silent boom), almost always far less, towards the model's own value.
  Silent boom is the one with the 0.70 gate exemption, so a gated alert within 0.0002 of
  0.70 can change sides.
  For example, a lottery fire the old scorer put at 0.6996 might now read 0.7002, the
  model's own value, and turn deep green. Past fires do not change, so a fire scored on
  either side of the cut-over is not comparable to the fourth decimal; nothing downstream
  reads that far (`ml/src/takeit_drift_monitor.py` tracks AUC and reliability).
- If it is wrong: a scorer bug would move every new score, possibly by a lot, and would show
  as a parity failure in CI before Vercel promotes the build (the Deploy Gate). A subtler bug
  that the parity rows miss would bias new scores slightly; reverting the push restores
  today's scorer, and the rows scored in between keep their values (no backfill).

## As built (2026-12-27)

- 14 commits, 18c7c5ae2..035010b31: the spec and the plan; Phase 1, the scorer
  (504667da0..b18b115c3); Phase 2, the generator, fixtures and parity check
  (cb96731e7..d4ec409e5); then the final review's fixes (deb5f990d..035010b31). The owner read
  covered the whole diff and was approved before the push.
- Pushed to `main` Sunday 2026-12-27. CI run 52163051676 was green: App Tests (the parity file
  on the CI model), the ML Quality Gate on Linux, and the Deploy Gate. The Vercel production
  deploy completed at 14:16 CT.
- Cut-over: the deploy, on a non-trading day. The first session scored by the new code is
  Monday 2026-12-28. Fires scored before it keep the old scorer's values (no backfill, owner
  decision).
- Fixtures: 82 rows in each block (lottery, silent boom, and the CI model; silent boom had 83
  before). On 200,082 rows checked per block (pool and fixture), the scorer's margin differs
  from XGBoost's on 0. `takeit_ci_model.json` is byte-identical to before.
- Beyond the design:
  - `bundle_from_parts` compares knot-list lengths before `np.allclose`. Without the check,
    lists of different lengths raised numpy's broadcast error, and a one-knot list passed
    against many. This bug predates the change.
  - `predictTakeitScore` throws `BundleSchemaError` on a calibrated probability that is not
    finite, which gives a null score and a Sentry event. Today's bundles can't reach it.
  - The generator lists a margin mismatch as its first gap and names the likely cause.

## Open questions (defaults in bold)

1. **A refit whose base score hits the 1-in-700 `logf` case.** The margin check fails and
   the fixture can't be generated cleanly. **Default: handle it when it happens**, by adding
   the margin-scale base to the bundle in `export_model.py` (a bundle format change), not
   now.
2. **XGBoost on Linux.** Measured 2026-12-26 in WSL Ubuntu with glibc 2.39 (the glibc of
   CI's Ubuntu 24.04 runners): glibc's `logf` gives the same base as the scorer's formula
   for both models the Python tests use (the tiny test model and the CI model), so their
   exact margin checks hold on Linux. glibc's `expf` differs from a double exp rounded to
   float32 on about 0.06% of inputs (Windows' on about 0.01%), which the Python raw-
   probability test's bound allows for. A future test model could still get a base that
   glibc rounds differently. The ML Quality Gate is not part of the Deploy Gate (it needs
   only changes, app and e2e), so that would show as a red ML job on `main` after the
   push, not hold the deploy. **Default: fix it then.** The fix touches the margin check in
   `generate_one` as well as the tests, so it is an owner read again. The TypeScript parity
   test is unaffected: its expected margins were computed on Windows and stored, and V8
   computes `Math.log` and `Math.exp` itself (the plan review found V8's `Math.exp` and
   Python's `math.exp`, rounded to float32, differ on 0 of 2,000,000 inputs). That last
   point is checked where it matters: App Tests run the parity file on Linux inside the
   Deploy Gate, so a V8 difference on Linux would keep the build off production.
3. **Marking which scorer computed a row.** **Default: no marker**; the change is under
   0.001, and the As-built note records the cut-over. (R7: no new constant or column for
   one use.)
4. **One owner read or two.** **Default: one, after Phase 2.** Two reads would let Phase 1
   ship a day earlier, without the exact-margin evidence.
5. **`PARITY_TOLERANCE_CAL`.** **Default: keep 1e-5.** Calibration is now exact, so rows
   that match on raw match on calibrated too; the tolerance only matters on the few `expf`
   rows, which the generator keeps off steep risers. The bit-exact unit tests catch an
   ordering slip that a tolerance would not.

## Constants

| Name                   | Where                         | Today  | New                                    |
| ---------------------- | ----------------------------- | ------ | -------------------------------------- |
| `DRIFT_BOUND`          | `generate_parity_fixture.py`  | `1e-6` | `1.2e-7`                               |
| `CAL_BUDGET`           | `generate_parity_fixture.py`  | `5e-6` | unchanged                              |
| `PARITY_TOLERANCE_RAW` | `takeit-score.parity.test.ts` | `1e-6` | `1.2e-7`                               |
| `PARITY_TOLERANCE_CAL` | `takeit-score.parity.test.ts` | `1e-5` | unchanged                              |
| sigmoid clamp          | `takeit-score.ts`             | none   | `Math.fround(88.7)`, XGBoost's `88.7f` |

## Left to the builder

The exact tests' bundle values, knots and margins (found by search against the oracles
above); helper names inside the files beyond `predictTakeitMargin` and `_ts_style_margin`;
how the margin-mismatch warning is worded; and whether `_steady`'s steep test is
restated in the comment as a slope.
