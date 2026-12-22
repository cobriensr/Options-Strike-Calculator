"""The three lists of supported `xgb_json_schema` values agree.

Three files decide which classifier JSON a reader accepts: the writer
(`SUPPORTED_XGB_JSON_SCHEMA` in ml/src/takeit/export_model.py), Vercel's scorer
(`SUPPORTED_XGB_JSON_SCHEMAS` in api/_lib/takeit-score.ts) and the sidecar
(`takeit_bundles.SUPPORTED_XGB_JSON_SCHEMAS`). They are three files in two
languages, deployed apart, so nothing imports one from another. This test reads
the other two files as text and fails when they drift: a reader that accepts a
file the others refuse would explain, or score, a model its siblings cannot use.
CI runs it when either file changes (the `sidecar` filter in
.github/workflows/ci.yml).
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

import takeit_bundles

REPO = Path(__file__).resolve().parents[2]
TS_FILE = REPO / "api" / "_lib" / "takeit-score.ts"
ML_FILE = REPO / "ml" / "src" / "takeit" / "export_model.py"

_TS_SET = re.compile(r"SUPPORTED_XGB_JSON_SCHEMAS[^=]*=\s*new Set\(\[([^\]]*)\]\)")
_ML_VALUE = re.compile(r'^SUPPORTED_XGB_JSON_SCHEMA\s*=\s*"([^"]+)"', re.MULTILINE)
_QUOTED = re.compile(r"""['"]([^'"]*)['"]""")


def ts_schemas(path: Path) -> set[str]:
    """The quoted strings of the `new Set([...])` that `path` assigns to
    SUPPORTED_XGB_JSON_SCHEMAS."""
    match = _TS_SET.search(path.read_text(encoding="utf-8"))
    assert match, f"{path.name}: no `SUPPORTED_XGB_JSON_SCHEMAS = new Set([...])` found"
    return set(_QUOTED.findall(match.group(1)))


def ml_schema(path: Path) -> str:
    """The string `path` assigns to SUPPORTED_XGB_JSON_SCHEMA."""
    match = _ML_VALUE.search(path.read_text(encoding="utf-8"))
    assert match, f'{path.name}: no `SUPPORTED_XGB_JSON_SCHEMA = "..."` found'
    return match.group(1)


def test_vercels_scorer_accepts_the_schemas_the_sidecar_accepts() -> None:
    assert ts_schemas(TS_FILE) == set(takeit_bundles.SUPPORTED_XGB_JSON_SCHEMAS)


def test_the_schema_the_writer_stamps_is_one_the_sidecar_accepts() -> None:
    assert ml_schema(ML_FILE) in takeit_bundles.SUPPORTED_XGB_JSON_SCHEMAS


def test_a_ts_file_without_the_set_fails_naming_the_file(tmp_path: Path) -> None:
    moved = tmp_path / "takeit-score.ts"
    moved.write_text("export const SCHEMAS = ['2.1'];\n", encoding="utf-8")
    with pytest.raises(AssertionError, match=r"takeit-score\.ts: no "):
        ts_schemas(moved)


def test_an_ml_file_without_the_constant_fails_naming_the_file(tmp_path: Path) -> None:
    moved = tmp_path / "export_model.py"
    moved.write_text("SCHEMA = '2.1'\n", encoding="utf-8")
    with pytest.raises(AssertionError, match=r"export_model\.py: no "):
        ml_schema(moved)


def test_a_ts_set_of_two_schemas_reads_as_two(tmp_path: Path) -> None:
    two = tmp_path / "takeit-score.ts"
    two.write_text(
        "const SUPPORTED_XGB_JSON_SCHEMAS: ReadonlySet<string> =\n"
        "  new Set([\"2.1\", '2.2']);\n",
        encoding="utf-8",
    )
    assert ts_schemas(two) == {"2.1", "2.2"}
