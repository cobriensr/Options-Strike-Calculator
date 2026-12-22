"""Writes the fixture models and golden SHAP values that the real-model test reads.

CI never runs this file: pytest collects only `test_*.py`, and the fixtures it
writes are committed. Run it by hand, when XGBoost or SHAP moves. A new XGBoost
release adds a fixture (`write`, then `golden`); a new SHAP release, or a new
Python or NumPy that moves the SHAP values by more than the test's 1e-6, needs
`golden` again on each fixture. A fixture is added, never replaced: the older
ones prove that the new release still loads what an older one wrote.

Two subcommands. `write` runs in a venv that has the XGBoost release that should
write the fixture; `golden` runs in the sidecar's venv. Paths are placeholders:
`<scratch>` is a folder outside the repo, `<worktree>` the checkout.

`write` makes the classifier document, `xgb-<xgboost version>_classifier.json`,
with the XGBoost of the venv it runs in. It needs xgboost, scikit-learn, numpy
and pandas, and no shap. To write the 3.2.0 fixture, in a scratch venv:

    uv venv --python 3.12 <scratch>/xgb320
    uv pip install xgboost==3.2.0 scikit-learn==1.8.0 numpy pandas
    <scratch>/xgb320/Scripts/python \\
        <worktree>/sidecar/tests/fixtures/takeit/generate_fixture.py \\
        write --out <worktree>/sidecar/tests/fixtures/takeit

(`uv pip install` installs into the venv named by `VIRTUAL_ENV`, or the activated
one.) For the fixture of the version the sidecar pins, run the same `write` with
the sidecar's own venv:

    <worktree>/sidecar/.venv/Scripts/python \\
        <worktree>/sidecar/tests/fixtures/takeit/generate_fixture.py \\
        write --out <worktree>/sidecar/tests/fixtures/takeit

`golden` makes `xgb-<version>_golden.json` beside a fixture: SHAP values and
top-3 names for 20 rows, from the stack installed in the sidecar's venv. It
refuses to run unless that stack is the one sidecar/requirements.txt pins. It
loads the fixture through `takeit_bundles.load_bundle`, as the sidecar does, so
a fixture the loader refuses fails here. Run it on each fixture:

    <worktree>/sidecar/.venv/Scripts/python \\
        <worktree>/sidecar/tests/fixtures/takeit/generate_fixture.py \\
        golden --fixture <worktree>/sidecar/tests/fixtures/takeit/xgb-3.2.0_classifier.json

On macOS or Linux the interpreter is `.venv/bin/python`.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path
from unittest import mock

import numpy as np
import pandas as pd

SEED = 20261221
FEATURES = [f"f{i}" for i in range(8)]
TRAIN_ROWS = 3000
POOL_ROWS = 2000
GOLDEN_ROWS = 20
NAN_SHARE = 0.2
# The tie rule. Within each sign the gaps between the first four values, and each
# of the first three values from 0, are at least this: so the top-3 names stay
# the same when a platform moves a SHAP value by the test's 1e-6.
TIE_GAP = 1e-3
TOP_K = 3

SIDECAR = Path(__file__).resolve().parents[3]


def _draw(rng: np.random.Generator, rows: int) -> tuple[np.ndarray, np.ndarray]:
    """`rows` rows of the 8 features: the complete values, and the same values with
    about NAN_SHARE of them missing."""
    complete = rng.normal(size=(rows, len(FEATURES)))
    masked = np.where(rng.random(complete.shape) < NAN_SHARE, np.nan, complete)
    return complete, masked


def write(out: Path) -> Path:
    """Train a small classifier and write its document into `out`."""
    import xgboost
    from xgboost import XGBClassifier

    path = out / f"xgb-{xgboost.__version__}_classifier.json"
    if path.exists():
        sys.exit(f"{path.name} exists: fixtures are added, never replaced")

    rng = np.random.default_rng(SEED)
    complete, masked = _draw(rng, TRAIN_ROWS)
    # A nonlinear rule plus noise, so that every feature but the last two matters.
    score = (
        np.sin(2 * complete[:, 0])
        + complete[:, 1] * complete[:, 2]
        + 0.8 * (complete[:, 3] > 0.5)
        - 0.6 * np.abs(complete[:, 4])
        + 0.5 * complete[:, 5]
    )
    labels = (score + rng.normal(scale=0.5, size=TRAIN_ROWS) > 0).astype(int)

    model = XGBClassifier(
        n_estimators=50,
        max_depth=4,
        learning_rate=0.1,
        random_state=SEED,
        tree_method="hist",
    )
    # A named DataFrame: the booster then carries the feature names, which the
    # loader compares with `feature_cols`.
    model.fit(pd.DataFrame(masked, columns=FEATURES), labels)
    doc = {
        "version": f"vfixture-{xgboost.__version__}",
        "alert_type": "lottery",
        "xgb_json_schema": "2.1",
        "feature_cols": FEATURES,
        "xgb_model": json.loads(model.get_booster().save_raw(raw_format="json")),
    }
    path.write_bytes(json.dumps(doc, separators=(",", ":")).encode("utf-8") + b"\n")
    return path


def _pinned(name: str) -> str:
    """The version sidecar/requirements.txt pins for `name`."""
    text = (SIDECAR / "requirements.txt").read_text(encoding="utf-8")
    match = re.search(rf"^{name}==(\S+)", text, re.MULTILINE)
    if match is None:
        sys.exit(f"sidecar/requirements.txt: no `{name}==<version>` line")
    return match.group(1)


def _top_names(values: np.ndarray, names: list[str]) -> tuple[list[str], list[str]]:
    """The names `takeit_server._explain_group` reports for one row: the first
    TOP_K of an argsort, descending kept when above 0, ascending when below 0."""
    order = np.argsort(values)
    positive = [names[j] for j in order[::-1][:TOP_K] if values[j] > 0]
    negative = [names[j] for j in order[:TOP_K] if values[j] < 0]
    return positive, negative


def _passes_tie_rule(values: np.ndarray) -> bool:
    ranked = np.sort(values)
    for side in (ranked[::-1][: TOP_K + 1], ranked[: TOP_K + 1]):
        if np.min(np.abs(np.diff(side))) < TIE_GAP:
            return False
        if np.min(np.abs(side[:TOP_K])) < TIE_GAP:
            return False
    return True


def golden(fixture: Path) -> Path:
    """Write the golden file of `fixture`, from the stack installed here."""
    import shap
    import xgboost

    installed = {"xgboost": xgboost.__version__, "shap": shap.__version__}
    for name, version in installed.items():
        if version != _pinned(name):
            sys.exit(
                f"{name} {version} is installed, sidecar/requirements.txt pins "
                f"{_pinned(name)}: run this in the sidecar's venv"
            )

    sys.path.insert(0, str(SIDECAR / "src"))
    import takeit_bundles

    body = fixture.read_bytes()
    doc = json.loads(body)
    path = f"takeit/{doc['alert_type']}_classifier_{doc['version']}.json"
    writer = ".".join(str(part) for part in doc["xgb_model"]["version"])
    if fixture.name != f"xgb-{writer}_classifier.json":
        sys.exit(f"{fixture.name} was written by xgboost {writer}: rename it")

    # The loader itself, with Blob replaced by this one file: no network.
    with (
        mock.patch.object(
            takeit_bundles, "_list_blob", lambda *_: [{"pathname": path, "url": path}]
        ),
        mock.patch.object(takeit_bundles, "_fetch_blob", lambda *_: body),
        mock.patch.dict(os.environ, {"BLOB_READ_WRITE_TOKEN": "fixture"}),
    ):
        bundle = takeit_bundles.load_bundle(doc["alert_type"], doc["version"])
    explainer = bundle["explainer"]
    names: list[str] = bundle["feature_cols"]

    _, pool = _draw(np.random.default_rng([SEED, 1]), POOL_ROWS)
    shap_values = np.asarray(explainer.shap_values(pd.DataFrame(pool, columns=names)))

    passing = [
        (features, values)
        for features, values in zip(pool, shap_values, strict=True)
        if _passes_tie_rule(values)
    ]
    if len(passing) < GOLDEN_ROWS:
        sys.exit(
            f"only {len(passing)} of {POOL_ROWS} rows pass the tie rule, "
            f"{GOLDEN_ROWS} are needed"
        )
    rows = []
    for features, values in passing[:GOLDEN_ROWS]:
        positive, negative = _top_names(values, names)
        rows.append(
            {
                "features": {
                    name: None if np.isnan(v) else float(v)
                    for name, v in zip(names, features, strict=True)
                },
                "shap_values": [float(v) for v in values],
                "top_positive": positive,
                "top_negative": negative,
            }
        )

    head = {
        "writer_xgboost": writer,
        "golden_stack": installed,
        "expected_value": float(np.ravel(explainer.expected_value)[0]),
    }
    text = (
        "{\n"
        + "".join(f" {json.dumps(k)}: {json.dumps(v)},\n" for k, v in head.items())
        + ' "rows": [\n'
        + ",\n".join("  " + json.dumps(row, separators=(",", ":")) for row in rows)
        + "\n ]\n}\n"
    )
    out = fixture.with_name(fixture.name.replace("_classifier", "_golden"))
    out.write_bytes(text.encode("utf-8"))
    print(
        f"{out.name}: {len(passing)} of {POOL_ROWS} pool rows pass the tie rule; "
        f"kept the first {len(rows)}"
    )
    return out


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    commands = parser.add_subparsers(dest="command", required=True)
    write_cmd = commands.add_parser("write", help="write a fixture classifier")
    write_cmd.add_argument("--out", type=Path, required=True)
    golden_cmd = commands.add_parser("golden", help="write a fixture's golden file")
    golden_cmd.add_argument("--fixture", type=Path, required=True)
    args = parser.parse_args()
    if args.command == "write":
        print(write(args.out).name)
    else:
        golden(args.fixture)


if __name__ == "__main__":
    main()
