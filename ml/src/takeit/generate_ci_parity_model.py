"""Phase 2 of the Take-It parity check in CI: a small made-up model, committed.

`api/__tests__/takeit-score.parity.test.ts` checks the TypeScript scorer against
Python's own scores. The production bundles it needs are gitignored, so CI and
every fresh worktree used to skip that check. This script trains a small XGBoost
model on random numbers and writes it, with its expected scores, to two tracked
files. The parity test scores them on every run.

* `ml/tests/fixtures/takeit_ci_model.json`: the classifier JSON as
  `export_model.build_bundle` returns it, the exporter production bundles go
  through, so the file has the production layout;
* `ml/tests/fixtures/takeit_ci_parity_fixture.json`: the rows and their expected
  values, in the shape of one block of `takeit_parity_fixture.json`. The rows
  come from `generate_parity_fixture.generate_one`, so they follow the same row
  rules. The expected values come from `model.predict(output_margin=True)`,
  `model.predict_proba`, then `calibrator.transform`, in the run that trained the
  model. No joblib is kept.

Nothing here is real. The features are `num_00` to `num_11`, two categorical
groups `cat_a` and `cat_b`, and a `ticker` with four top tickers plus `OTHER`;
the one-hot columns come from the `pd.get_dummies` call `train.prepare_features`
makes. The label depends on two columns that go missing, two numeric columns, a
level of each categorical group and two top-ticker buckets, plus noise, and its
rate is about 35% so that the base score is not 0.5. No file is read: the data
is a seeded draw. XGBoost runs with `n_jobs=1`, because it does not promise the
same trees across thread counts and a rerun must give the same bytes.

The files are written as compact JSON with LF line ends and one trailing
newline. `export_bundle` writes `indent=2`, and on Windows CRLF, so it is not
used.

Exit status: 0, or 1 when the fixture rows fail one of `_coverage_gaps`' checks:
no row near the first knot, none near the last, rows near fewer than half of the
knots that got a target, no row below the first knot, none above the last, rows
inside fewer than half of the risers that got a target, no row that sends a
missing value left at a split, or none that sends it right; or when the scorer's
margin differs from XGBoost's on any row of the pool or the fixture
(`generate_one` checks it). Unlike the production generator, a gap writes
NEITHER file: the model and the fixture are a pair made in one run, and a model
without an accepted fixture must not reach the tree. The gaps print on stderr.

The row generator's printed lines and gap strings name this model by its
`alert_type`, "lottery" (for example "[parity-fixture] lottery: 82 rows"), so
they are not about the production lottery bundle.

When the `xgboost==` pin in `ml/requirements.txt` moves, rerun this script in the
same commit: `api/__tests__/takeit-model-sync.test.ts` fails while the committed
model was written by another release.

CLI, from the repo root:
    ml/.venv/Scripts/python -m ml.src.takeit.generate_ci_parity_model
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Final, cast

import numpy as np
import pandas as pd
import xgboost as xgb
from sklearn.isotonic import IsotonicRegression

from . import generate_parity_fixture as gen
from .export_model import build_bundle

OUT_DIR = Path("ml/tests/fixtures")
MODEL_FILE: Final = "takeit_ci_model.json"
FIXTURE_FILE: Final = "takeit_ci_parity_fixture.json"

# `alert_type` must be one the bundle schema allows, and the scorer does not
# branch on it. The version says what this is.
ALERT_TYPE: Final = "lottery"
VERSION: Final = "vci-synthetic-1"
# Fixed, so that a rerun gives the same bytes.
TRAINED_ON: Final = "2026-12-25"

DATA_SEED: Final = 20261225
N_ROWS: Final = 6000
# The tail of the rows is held out for the calibrator, as in
# `train.train_final_with_calibration`.
HOLDOUT_FRAC: Final = 0.20
# Seeds the fixture's row draw (`generate_one`'s `seed_index`); the production
# fixture uses 0 and 1 with its own bundles.
ROW_SEED_INDEX: Final = 0

NUMERIC_COLS: Final = tuple(f"num_{i:02d}" for i in range(12))
# Four numeric columns go missing in about 15% of rows. `num_00` reads as high
# when missing and `num_01` as low (see `_label_logit`), so the trees learn a
# missing value sent right at one and left at the other.
NAN_COLS: Final = ("num_00", "num_01", "num_02", "num_03")
NAN_RATE: Final = 0.15
CATEGORICAL_LEVELS: Final = {
    "cat_a": ("l0", "l1", "l2"),
    "cat_b": ("m0", "m1", "m2"),
}
TOP_TICKERS: Final = ("AAA", "BBB", "CCC", "DDD")
OTHER_SYMBOLS: Final = ("EEE", "FFF", "GGG")

# The fixture rows go missing in the columns the data does. Columns listed
# together are missing together, at the share of rows given.
NULL_GROUPS: Final = (
    gen.NullGroup(("num_00", "num_01"), 0.3),
    gen.NullGroup(("num_02",), 0.25),
    gen.NullGroup(("num_03",), 0.2),
)

# The trainer's pinned release, `binary:logistic` and `hist` as in
# `XGB_PARAMS` in `takeit/config.py`, and a smaller model: 60 trees, depth 4.
# Without `n_jobs=1` a rerun can differ.
XGB_PARAMS: Final = {
    "n_estimators": 60,
    "max_depth": 4,
    "learning_rate": 0.1,
    "objective": "binary:logistic",
    "eval_metric": "logloss",
    "tree_method": "hist",
    "n_jobs": 1,
    "random_state": 0,
}


# Tuned so that the label rate is about 35%: XGBoost sets `base_score` to the
# label mean, and at 0.5 the base logit is 0 and a dropped base score goes unseen.
LABEL_INTERCEPT: Final = -1.95


def _label_logit(frame: pd.DataFrame) -> pd.Series:
    """The label's log-odds. A missing `num_00` counts as +1.5 and a missing
    `num_01` as -1.5, so a missing value has an effect the trees can learn."""
    return cast(
        pd.Series,
        LABEL_INTERCEPT
        + 1.3 * frame["num_00"].fillna(1.5)
        + 1.1 * frame["num_01"].fillna(-1.5)
        + 0.9 * frame["num_04"]
        - 0.8 * frame["num_05"]
        + 0.9 * (frame["cat_a"] == "l1")
        + 0.7 * (frame["cat_b"] == "m2")
        + 1.0 * (frame["ticker_bucket"] == "AAA")
        + 0.8 * (frame["ticker_bucket"] == "DDD"),
    )


def build_training_data(
    n_rows: int = N_ROWS, seed: int = DATA_SEED
) -> tuple[pd.DataFrame, np.ndarray]:
    """Made-up training rows: the feature matrix `prepare_features` would give,
    and the label. A seeded draw, so the same arguments give the same rows."""
    rng = np.random.default_rng(seed)
    frame = pd.DataFrame(
        rng.normal(size=(n_rows, len(NUMERIC_COLS))), columns=list(NUMERIC_COLS)
    )
    for col in NAN_COLS:
        frame.loc[rng.random(n_rows) < NAN_RATE, col] = np.nan
    for col, levels in CATEGORICAL_LEVELS.items():
        frame[col] = pd.Categorical(
            rng.choice(levels, size=n_rows), categories=list(levels)
        )
    symbol = pd.Series(rng.choice([*TOP_TICKERS, *OTHER_SYMBOLS], size=n_rows))
    frame["ticker_bucket"] = symbol.where(symbol.isin(TOP_TICKERS), other="OTHER")

    # The same call `prepare_features` makes: no dropped level, no NaN column.
    cat_cols = [*CATEGORICAL_LEVELS, "ticker_bucket"]
    logit = _label_logit(frame) + rng.normal(0.0, 0.5, size=n_rows)
    y = (rng.random(n_rows) < 1.0 / (1.0 + np.exp(-logit))).astype(int)
    X = pd.get_dummies(frame, columns=cat_cols, drop_first=False, dummy_na=False)
    return X.astype(float), y


def train(
    X: pd.DataFrame, y: np.ndarray
) -> tuple[xgb.XGBClassifier, IsotonicRegression, int]:
    """The model on the head of the rows, the calibrator on the held-out tail,
    and the size of the head."""
    cut = int(len(y) * (1 - HOLDOUT_FRAC))
    model = xgb.XGBClassifier(**XGB_PARAMS)
    model.fit(X.iloc[:cut], y[:cut])
    calibrator = IsotonicRegression(out_of_bounds="clip")
    calibrator.fit(model.predict_proba(X.iloc[cut:])[:, 1], y[cut:])
    return model, calibrator, cut


def generate(
    n_rows: int = N_ROWS, pool_size: int = gen.POOL_SIZE
) -> tuple[dict, dict, list[str]]:
    """Train the model and build its fixture block.

    Returns the exported classifier dict, the fixture block and the coverage
    gaps. Writes nothing.
    """
    X, y = build_training_data(n_rows)
    model, calibrator, cut = train(X, y)
    exported = build_bundle(
        {
            "model": model,
            "calibrator": calibrator,
            "feature_cols": list(X.columns),
            "top_tickers": list(TOP_TICKERS),
            "categorical_cols": list(CATEGORICAL_LEVELS),
            "alert_type": ALERT_TYPE,
            "trained_on_date": TRAINED_ON,
        },
        metrics={"n_train_rows": cut, "n_calibration_rows": len(y) - cut},
        version=VERSION,
    )
    bundle = gen.bundle_from_parts(model, calibrator, exported)
    block, gaps = gen.generate_one(bundle, NULL_GROUPS, ROW_SEED_INDEX, pool_size)
    return exported, block, gaps


def _compact(payload: dict) -> str:
    """Compact JSON, one trailing newline."""
    return json.dumps(payload, separators=(",", ":"), sort_keys=False) + "\n"


def main() -> int:
    """Write the model and its fixture. Returns 1, and writes neither, on a gap."""
    exported, block, gaps = generate()
    if gaps:
        print(
            f"[ci-parity-model] {len(gaps)} gap(s), nothing written: "
            + "; ".join(gaps),
            file=sys.stderr,
        )
        return 1
    # Both texts exist before either file does.
    texts = {MODEL_FILE: _compact(exported), FIXTURE_FILE: _compact(block)}
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for name, text in texts.items():
        path = OUT_DIR / name
        # LF on every platform, as .gitattributes stores *.json.
        path.write_text(text, encoding="utf-8", newline="\n")
        print(f"[ci-parity-model] wrote {path} ({len(text.encode('utf-8'))} bytes)")
    print(
        f"[ci-parity-model] version={block['bundle_version']}, n={block['n_rows']} rows"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
