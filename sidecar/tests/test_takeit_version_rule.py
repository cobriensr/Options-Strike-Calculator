"""The sidecar's XGBoost is never older than the one that trains the models.

`ml/requirements.txt` pins the XGBoost that writes the classifier JSON. XGBoost
reads a file written by an older release and promises nothing for one written by
a newer release, so the sidecar may run a newer XGBoost than the trainer, never
an older one. The second test holds the other half: a fixture model written by
the trainer's XGBoost must be in tests/fixtures/takeit, where
test_takeit_real_model.py loads it with the installed one.

CI runs this when ml/requirements.txt changes (the `sidecar` filter in
.github/workflows/ci.yml).
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest
from packaging.version import Version

REPO = Path(__file__).resolve().parents[2]
ML_REQUIREMENTS = REPO / "ml" / "requirements.txt"
FIXTURES = Path(__file__).parent / "fixtures" / "takeit"


def trainer_xgboost(path: Path) -> str:
    """The version `path` pins as `xgboost==<version>`."""
    match = re.search(
        r"^xgboost==(\S+)", path.read_text(encoding="utf-8"), re.MULTILINE
    )
    assert match, f"{path.name}: no `xgboost==<version>` line found"
    return match.group(1)


def test_the_sidecar_runs_an_xgboost_at_least_as_new_as_the_trainers() -> None:
    import xgboost  # the real package: this test asks for no module fakes

    pin = trainer_xgboost(ML_REQUIREMENTS)
    assert Version(pin) <= Version(xgboost.__version__), (
        f"ml/requirements.txt pins xgboost=={pin}, newer than the sidecar's "
        f"{xgboost.__version__}: raise the sidecar first"
    )


def test_a_fixture_written_by_the_trainers_xgboost_exists() -> None:
    pin = trainer_xgboost(ML_REQUIREMENTS)
    assert (FIXTURES / f"xgb-{pin}_classifier.json").is_file(), (
        f"no tests/fixtures/takeit/xgb-{pin}_classifier.json: write one with "
        f"tests/fixtures/takeit/generate_fixture.py before ml/ pins xgboost=={pin}"
    )


def test_a_requirements_file_without_an_xgboost_pin_fails_naming_the_file(
    tmp_path: Path,
) -> None:
    unpinned = tmp_path / "requirements.txt"
    unpinned.write_text("numpy==2.5.5\nxgboost>=2.1\n", encoding="utf-8")
    with pytest.raises(AssertionError, match=r"requirements\.txt: no `xgboost=="):
        trainer_xgboost(unpinned)
