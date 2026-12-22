"""A real XGBoost model loads and explains as its golden file says.

Every other Take-It test fakes XGBoost and SHAP, so none of them notices a new
release that loads a model differently or explains it differently. This one uses
the real packages (the `blob_store` fixture replaces only Vercel Blob) on the
fixture models in tests/fixtures/takeit, each written by one XGBoost release:

- `xgb-<version>_classifier.json` is a classifier document as the uploader
  puts it in Blob, its model written by XGBoost <version>.
- `xgb-<version>_golden.json` holds SHAP values and top-3 names for 20 rows,
  written by the stack in its `golden_stack`.

The test loads each document through `takeit_bundles.load_bundle` and explains
the golden rows with the installed XGBoost and SHAP. An upgrade that changes a
SHAP value by more than 1e-6, or the top-3 names of a row, fails here, in CI,
and not in the sidecar's boot or in production. Fixtures are added with a new
XGBoost, never replaced: the old ones prove the new release still loads what an
older one wrote. How they are written: tests/fixtures/takeit/generate_fixture.py.
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

import takeit_bundles
import takeit_server
from tests.takeit_fakes import Blobs

FIXTURES = sorted(
    (Path(__file__).parent / "fixtures" / "takeit").glob("xgb-*_classifier.json")
)


def test_there_is_at_least_one_fixture() -> None:
    # An empty parametrize list below would only skip.
    assert FIXTURES


@pytest.mark.parametrize("fixture", FIXTURES, ids=lambda p: p.name)
def test_a_real_model_loads_and_explains_as_its_golden_file(
    blob_store: Blobs, fresh_bundle_state: None, fixture: Path
) -> None:
    import xgboost  # the real package: this test asks for no module fakes

    doc = json.loads(fixture.read_bytes())
    golden = json.loads(
        fixture.with_name(fixture.name.replace("_classifier", "_golden")).read_bytes()
    )
    # The three labels of the XGBoost that wrote the model must agree: the version
    # rule looks fixtures up by file name, and the golden file says who wrote it.
    writer = ".".join(map(str, doc["xgb_model"]["version"]))
    assert fixture.name == f"xgb-{writer}_classifier.json", (
        f"{fixture.name} holds a model written by xgboost {writer}"
    )
    assert golden["writer_xgboost"] == writer, (
        f"the golden file says xgboost {golden['writer_xgboost']} wrote the "
        f"model, the model says {writer}"
    )
    blob_store.put(
        f"takeit/{doc['alert_type']}_classifier_{doc['version']}.json",
        fixture.read_bytes(),
    )

    bundle = takeit_bundles.load_bundle(doc["alert_type"], doc["version"])

    assert isinstance(bundle["model"], xgboost.Booster)
    frame = pd.DataFrame(
        [r["features"] for r in golden["rows"]], columns=doc["feature_cols"]
    ).astype(float)
    # Never hand-edit a fixture to make this pass: the old ones are the proof.
    drifted = (
        f"the golden values come from {golden['golden_stack']}: if this stack was "
        "upgraded on purpose, write a new fixture and golden with "
        "tests/fixtures/takeit/generate_fixture.py, and never hand-edit an "
        "existing one"
    )
    np.testing.assert_allclose(
        np.asarray(bundle["explainer"].shap_values(frame)),
        [r["shap_values"] for r in golden["rows"]],
        rtol=0,
        atol=1e-6,
        err_msg=drifted,
    )
    np.testing.assert_allclose(
        float(np.ravel(bundle["explainer"].expected_value)[0]),
        golden["expected_value"],
        rtol=0,
        atol=1e-6,
        err_msg=drifted,
    )
    rows = [
        {"alert_id": i, "features": r["features"]} for i, r in enumerate(golden["rows"])
    ]
    for got, want in zip(
        takeit_server._explain_group(bundle, rows), golden["rows"], strict=True
    ):
        assert [f["name"] for f in got["top_positive"]] == want["top_positive"]
        assert [f["name"] for f in got["top_negative"]] == want["top_negative"]
