"""Tests for repair_top_features, the one-off repair of the SHAP flags stored on
past Take-It alert rows.

Mock strategy:
- The database is `FakeDb`, patched in as `psycopg2.connect` (conftest.py replaces
  the driver with a stub that raises, so an unpatched connect fails the run). It
  answers the script's two statements by reading their SQL text: the page SELECT
  applies the filters the text names, and the UPDATE applies its guard only when
  the text carries it, so a guard dropped from the SQL shows as a test failure.
  Writes sit in a pending list until `commit`, so a rolled-back batch writes
  nothing, as in Postgres.
- Blob is `takeit_bundles.load_bundle`, patched with `FakeLoader` for most tests
  (it counts calls), and the `blobs` fixture (`_list_blob` / `_fetch_blob` and the
  ML deps) for the two that go through the real loader.
- The model, calibrator and explainer are small fakes whose numbers can be read
  off the test: P(win) = f1 / 10, calibrated as 0.25 + 0.5 * raw, and each
  feature's SHAP value is its value times a weight. The real `_explain_group`
  runs over them.
"""

from __future__ import annotations

import errno
import json
import logging
import os
import re
import runpy
import sys
from collections.abc import Callable
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
import psycopg2
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import repair_top_features as rtf
import takeit_bundles
import takeit_server
from tests.takeit_fakes import Blobs

pytestmark = pytest.mark.usefixtures("fresh_bundle_state")

LOTTERY = "lottery_finder_fires"
SILENT = "silent_boom_alerts"
FEATURES = ("f1", "f2", "f3")
DEFAULT_FEATURES = {"f1": 3.0, "f2": 2.0, "f3": 1.0}
AUTO: Any = object()  # "work this value out from the row's features"


# ── fakes: the model ───────────────────────────────────────────────────


class FakeBooster:
    def __init__(self) -> None:
        self.params: list[dict[str, Any]] = []

    def set_param(self, params: dict[str, Any]) -> None:
        self.params.append(dict(params))


class FakeModel:
    """P(win) = f1 / 10, a float32 like xgboost's; NaN stays NaN."""

    def __init__(self) -> None:
        self.booster = FakeBooster()
        self.fail: Exception | None = None

    def get_booster(self) -> FakeBooster:
        return self.booster

    def predict_proba(self, frame: Any) -> np.ndarray:
        if self.fail is not None:
            raise self.fail
        win = (frame["f1"].to_numpy() / 10).astype(np.float32)
        return np.column_stack([1 - win, win])


class FakeCalibrator:
    def transform(self, raw: np.ndarray) -> np.ndarray:
        # The shape and dtype `explain_row` hands the real calibrator.
        assert raw.ndim == 1
        assert raw.dtype == np.float64
        return 0.25 + 0.5 * raw


class FakeExplainer:
    def __init__(self, weights: tuple[float, ...]) -> None:
        self.weights = np.array(weights)

    def shap_values(self, frame: Any) -> np.ndarray:
        return frame.to_numpy() * self.weights


def make_bundle(
    weights: tuple[float, ...] = (1.0, -1.0, 0.5), *, calibrator: bool = True
) -> dict[str, Any]:
    bundle: dict[str, Any] = {
        "model": FakeModel(),
        "feature_cols": list(FEATURES),
        "explainer": FakeExplainer(weights),
    }
    if calibrator:
        bundle["calibrator"] = FakeCalibrator()
    return bundle


def flags_from(bundle: dict[str, Any], features: dict | None = None) -> dict:
    """The flags a live fill stores for `features`, as JSON would round-trip them."""
    (result,) = takeit_server._explain_group(
        bundle, [{"alert_id": 0, "features": features or DEFAULT_FEATURES}]
    )
    flags = {"positive": result["top_positive"], "negative": result["top_negative"]}
    return json.loads(json.dumps(flags))


def calibrated(features: dict) -> Decimal:
    """The takeit_prob the fake model and calibrator give `features`."""
    raw = float(np.float32(features["f1"] / 10))
    return Decimal(repr(0.25 + 0.5 * raw))


# Flags of different substance, from bundles whose weights differ. At the default
# features (f1 3.0, f2 2.0, f3 1.0) the default weights give f1 +3.0, f3 +0.5 and
# f2 -2.0.
FLAGS_NAMES_CHANGED = flags_from(make_bundle((-1.0, 1.0, 0.5)))
FLAGS_VALUE_CHANGED = flags_from(make_bundle((1.05, -1.0, 0.5)))  # f1 off by 0.15
FLAGS_DRIFT = flags_from(make_bundle((1.0001, -1.0, 0.5)))  # f1 off by 0.0003


class FakeLoader:
    """`takeit_bundles.load_bundle`, answering from a table and counting calls."""

    def __init__(self) -> None:
        self.bundles: dict[tuple[str, str], dict[str, Any]] = {}
        self.errors: dict[tuple[str, str], Exception] = {}
        self.calls: list[tuple[str, str]] = []

    def add(
        self, alert_type: str, version: str, bundle: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        self.bundles[alert_type, version] = bundle = bundle or make_bundle()
        return bundle

    def __call__(self, alert_type: str, version: str) -> dict[str, Any]:
        key = (alert_type, version)
        self.calls.append(key)
        if key in self.errors:
            raise self.errors[key]
        if key not in self.bundles:
            raise takeit_bundles.BundleNotFoundError(f"no bundle at {key}")
        return self.bundles[key]


# ── fakes: the database ────────────────────────────────────────────────


class OperationalError(Exception):
    """Stand-in for psycopg2.OperationalError (the driver is mocked)."""


class ReadOnlyViolationError(Exception):
    """What Postgres raises for a write in a READ ONLY transaction."""


class FakeCursor:
    def __init__(self, conn: FakeConnection) -> None:
        self.conn = conn
        self.result: list[tuple] = []

    def __enter__(self) -> FakeCursor:
        return self

    def __exit__(self, *_exc: object) -> None:
        return None

    def execute(self, sql: str, params: Any = None) -> None:
        text = " ".join(sql.split())
        db = self.conn.db
        db.statements.append((text, params))
        if text.startswith("SET LOCAL statement_timeout"):
            return
        if text.startswith("SELECT"):
            self.result = db.select(text, params)
        elif text.startswith("UPDATE"):
            self.result = self.conn.update(text, params)
        else:
            raise AssertionError(f"unexpected statement: {text}")

    def fetchall(self) -> list[tuple]:
        return self.result


class FakeConnection:
    def __init__(self, db: FakeDb) -> None:
        self.db = db
        self.readonly = False
        self.pending: list[tuple[str, int, Any]] = []
        self.commits = 0
        self.rollbacks = 0
        self.closed = False

    def cursor(self) -> FakeCursor:
        return FakeCursor(self)

    def commit(self) -> None:
        db = self.db
        db.commits_seen += 1
        if db.fail_commit_at == db.commits_seen:
            # The connection drops while COMMIT is in flight: the server may or may
            # not have committed, and the client is only told that it failed.
            if db.commit_lands:
                self._write_pending()
            self.pending.clear()
            raise OperationalError("connection lost during commit")
        self._write_pending()
        self.commits += 1

    def _write_pending(self) -> None:
        for table, id_, flags in self.pending:
            self.db.tables[table][id_]["flags"] = flags
        self.pending.clear()

    def rollback(self) -> None:
        self.pending.clear()
        self.rollbacks += 1

    def close(self) -> None:
        self.closed = True

    def update(self, text: str, params: Any) -> list[tuple]:
        db = self.db
        if self.readonly:
            raise ReadOnlyViolationError(
                "cannot execute UPDATE in a read-only transaction"
            )
        db.updates_seen += 1
        if db.fail_update_at == db.updates_seen:
            raise OperationalError("connection lost")
        table = re.search(r"UPDATE (\w+) AS t", text).group(1)  # type: ignore[union-attr]
        ids, expected, replacement = params
        db.update_sizes.append(len(ids))
        guarded = "AND t.takeit_top_features = u.expected::jsonb" in text
        written = []
        for id_, was, now in zip(ids, expected, replacement, strict=True):
            row = db.tables[table].get(id_)
            if row is None or (guarded and row["flags"] != json.loads(was)):
                continue
            self.pending.append((table, id_, json.loads(now)))
            written.append((id_,))
        return written


class FakeDb:
    def __init__(self) -> None:
        self.tables: dict[str, dict[int, dict[str, Any]]] = {LOTTERY: {}, SILENT: {}}
        self.statements: list[tuple[str, Any]] = []
        self.connect_calls: list[tuple[str, dict[str, Any]]] = []
        self.connections: list[FakeConnection] = []
        self.updates_seen = 0
        self.update_sizes: list[int] = []
        self.fail_update_at: int | None = None
        self.commits_seen = 0
        self.fail_commit_at: int | None = None
        self.commit_lands = False  # whether the failed commit reached the server
        self.fail_select = False
        self.fail_connect = False

    def connect(self, dsn: str, **kwargs: Any) -> FakeConnection:
        self.connect_calls.append((dsn, kwargs))
        if self.fail_connect:
            raise OperationalError("could not connect to server")
        conn = FakeConnection(self)
        self.connections.append(conn)
        return conn

    def select(self, text: str, params: Any) -> list[tuple]:
        if self.fail_select:
            raise OperationalError("server closed the connection")
        assert "WHERE id > %s" in text
        assert "ORDER BY id" in text
        assert text.endswith("LIMIT %s")
        table = re.search(r"FROM (\w+)", text).group(1)  # type: ignore[union-attr]
        after_id, limit = params
        page = []
        for id_, row in sorted(self.tables[table].items()):
            if id_ <= after_id:
                continue
            if "takeit_top_features IS NOT NULL" in text and row["flags"] is None:
                continue
            if "takeit_features IS NOT NULL" in text and row["features"] is None:
                continue
            if "takeit_model_version IS NOT NULL" in text and row["version"] is None:
                continue
            page.append(
                (
                    id_,
                    row["prob"],
                    json.loads(json.dumps(row["features"])),
                    json.loads(json.dumps(row["flags"])),
                    row["version"],
                )
            )
            if len(page) == limit:
                break
        return page

    def add(
        self,
        table: str,
        id_: int,
        *,
        version: str | None = "v1",
        features: dict | Any | None = AUTO,
        prob: Decimal | Any | None = AUTO,
        flags: dict | Any | None = AUTO,
    ) -> None:
        if features is AUTO:
            features = dict(DEFAULT_FEATURES)
        # A prob and flags can be worked out only from features that are an object;
        # a row with none, or with a list, must say what it stores.
        if (prob is AUTO or flags is AUTO) and not isinstance(features, dict):
            raise ValueError(
                "FakeDb.add: pass prob= and flags= when features is not an object"
            )
        if prob is AUTO:
            prob = calibrated(features)
        if flags is AUTO:
            flags = flags_from(make_bundle(), features)  # what the model gives now
        self.tables[table][id_] = {
            "version": version,
            "features": features,
            "prob": prob,
            "flags": flags,
        }

    def snapshot(self) -> dict[str, dict[str, dict[str, Any]]]:
        # Every key is a str: the JSON round trip turns the integer ids into text.
        return json.loads(json.dumps(self.tables, default=str))

    @property
    def selects(self) -> list[tuple[str, Any]]:
        return [(s, p) for s, p in self.statements if s.startswith("SELECT")]

    @property
    def updates(self) -> list[tuple[str, Any]]:
        return [(s, p) for s, p in self.statements if s.startswith("UPDATE")]


# ── fixtures and helpers ───────────────────────────────────────────────


CT = ZoneInfo("America/Chicago")
# A Monday at 16:00 CT, inside the script's run window: what every test that does
# not test the window sees as "now". 2026-12-19 is a Saturday, 2026-12-21 a Monday.
IN_WINDOW = datetime(2026, 12, 21, 16, 0, tzinfo=CT)

# The real Blob functions, taken before any fixture can replace them.
REAL_LIST_BLOB = takeit_bundles._list_blob
REAL_FETCH_BLOB = takeit_bundles._fetch_blob
# The real clock, likewise.
REAL_NOW_CT: Callable[[], datetime] = rtf._now_ct


def _outside_host(*_args: object, **_kwargs: object) -> Any:
    raise AssertionError("outside host")


@pytest.fixture(autouse=True)
def _environment(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("BLOB_READ_WRITE_TOKEN", "tok")
    monkeypatch.delenv("OMP_NUM_THREADS", raising=False)  # restored at teardown
    monkeypatch.setattr(rtf, "REPO_ROOT", tmp_path)
    monkeypatch.setattr(rtf, "_now_ct", lambda: IN_WINDOW)
    # A test that seeds rows and forgets `loader` or `blobs` would otherwise make a
    # real HTTPS call to Vercel Blob, and the 403 would count as "fails to load",
    # so the test could pass without anyone noticing. `loader` and `blobs` patch
    # over these (autouse fixtures run first).
    monkeypatch.setattr(takeit_bundles, "_list_blob", _outside_host)
    monkeypatch.setattr(takeit_bundles, "_fetch_blob", _outside_host)


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    return tmp_path


@pytest.fixture
def db(monkeypatch: pytest.MonkeyPatch) -> FakeDb:
    fake = FakeDb()
    monkeypatch.setattr(psycopg2, "connect", fake.connect)
    return fake


@pytest.fixture
def loader(monkeypatch: pytest.MonkeyPatch) -> FakeLoader:
    fake = FakeLoader()
    monkeypatch.setattr(takeit_bundles, "load_bundle", fake)
    return fake


def run(*argv: str) -> int:
    return rtf.main(list(argv))


def plan_path(repo: Path) -> Path:
    (path,) = (repo / "docs" / "tmp").glob("takeit-top-features-repair-*/plan.jsonl")
    return path


def read_plan(repo: Path) -> list[dict[str, Any]]:
    return [json.loads(line) for line in plan_path(repo).read_text().splitlines()]


def section(out: str, table: str, version: str) -> str:
    """The report block of one table and version: its header and the three lines
    under it."""
    lines = out.splitlines()
    start = lines.index(f"{table} {version!r}")
    return "\n".join(lines[start : start + 4])


def seed_five_changes(db: FakeDb, loader: FakeLoader) -> None:
    """Five rows of one version whose stored flags all differ in substance."""
    loader.add("lottery", "v1")
    for id_ in range(1, 6):
        db.add(LOTTERY, id_, flags=FLAGS_NAMES_CHANGED)


# ── the pure helpers ───────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("stored", "version"),
    [
        ("v2026-05-23", "v2026-05-23"),
        ("v2026-05-23+backfill-strict-v1", "v2026-05-23"),
        ("v1+a+b", "v1"),
        ("+only-a-tag", ""),
    ],
)
def test_the_version_is_the_stored_value_up_to_its_first_plus(
    stored: str, version: str
) -> None:
    assert rtf.cut_version(stored) == version


def _contributions(*pairs: tuple[str, float]) -> list[dict[str, Any]]:
    return [{"name": n, "shap_value": v, "feature_value": 1.0} for n, v in pairs]


def _flags(pos: list, neg: list) -> dict[str, Any]:
    return {"positive": _contributions(*pos), "negative": _contributions(*neg)}


OLD = _flags([("a", 0.5), ("b", 0.2)], [("c", -0.4)])


@pytest.mark.parametrize(
    ("new", "kind", "difference"),
    [
        pytest.param(OLD, rtf.UNCHANGED, 0.0, id="identical"),
        pytest.param(
            _flags([("a", 0.5009), ("b", 0.2)], [("c", -0.4)]),
            rtf.UNCHANGED,
            9e-4,
            id="drift under the tolerance is left alone",
        ),
        pytest.param(
            _flags([("a", 0.5), ("b", 0.2)], [("c", -0.402)]),
            rtf.VALUES_CHANGED,
            2e-3,
            id="a value off by more than the tolerance",
        ),
        pytest.param(
            _flags([("b", 0.2), ("a", 0.5)], [("c", -0.4)]),
            rtf.NAMES_CHANGED,
            0.0,
            id="the same names in another order",
        ),
        pytest.param(
            _flags([("a", 0.5), ("x", 0.2)], [("c", -0.4)]),
            rtf.NAMES_CHANGED,
            0.0,
            id="a different name",
        ),
        pytest.param(
            _flags([("a", 0.5)], [("c", -0.4)]),
            rtf.NAMES_CHANGED,
            0.0,
            id="fewer positive flags",
        ),
        pytest.param(
            _flags([("a", 0.5), ("b", 0.2)], []),
            rtf.NAMES_CHANGED,
            0.0,
            id="no negative flags",
        ),
    ],
)
def test_compare_flags_tells_a_changed_name_list_from_value_drift(
    new: dict, kind: str, difference: float
) -> None:
    got_kind, got_difference = rtf.compare_flags(OLD, new)
    assert got_kind == kind
    assert got_difference == pytest.approx(difference)


@pytest.mark.parametrize(
    "stored",
    [
        pytest.param(None, id="not stored"),
        pytest.param([], id="a list"),
        pytest.param({"positive": OLD["positive"]}, id="no negative key"),
        pytest.param({"positive": "x", "negative": []}, id="a string for a list"),
        pytest.param(
            _flags([("a", "high"), ("b", 0.2)], [("c", -0.4)]),
            id="a shap_value that is not a number",
        ),
        pytest.param(
            {"positive": [{"shap_value": 0.5}], "negative": []},
            id="an entry with no name",
        ),
        pytest.param({"positive": ["a"], "negative": []}, id="an entry that is text"),
    ],
)
def test_a_stored_value_that_is_not_flags_counts_as_a_changed_name_list(
    stored: object,
) -> None:
    assert rtf.compare_flags(stored, OLD)[0] == rtf.NAMES_CHANGED


def test_the_constants_are_the_brief_s() -> None:
    assert rtf.PAGE_SIZE == 5_000
    assert rtf.UPDATE_BATCH == 500
    assert rtf.PROB_TOLERANCE == 1e-4
    assert rtf.VALUE_TOLERANCE == 1e-3
    assert rtf.MODEL_THREADS == 4
    assert rtf.TABLES == {"lottery": LOTTERY, "silentboom": SILENT}


# ── the dry run ────────────────────────────────────────────────────────


def test_a_dry_run_plans_the_substantive_changes_and_counts_the_rest(
    db: FakeDb, loader: FakeLoader, repo: Path, capsys: pytest.CaptureFixture
) -> None:
    loader.add("lottery", "v1")
    db.add(LOTTERY, 1)  # flags as the model gives them now
    db.add(LOTTERY, 2, flags=FLAGS_NAMES_CHANGED)
    db.add(LOTTERY, 3, flags=FLAGS_VALUE_CHANGED)
    db.add(LOTTERY, 4, flags=FLAGS_DRIFT)
    db.add(LOTTERY, 5, prob=Decimal("0.9"), flags=FLAGS_NAMES_CHANGED)  # not its prob
    db.add(LOTTERY, 6, prob=None, flags=FLAGS_NAMES_CHANGED)  # nothing to pair with

    assert run() == 0

    assert [(p["table"], p["id"]) for p in read_plan(repo)] == [
        (LOTTERY, 2),
        (LOTTERY, 3),
    ]
    out = capsys.readouterr().out
    block = section(out, LOTTERY, "v1")
    assert "read 6" in block
    assert "unpaired 2" in block
    assert "names/order changed 1" in block
    assert "values changed 1" in block
    assert "unchanged 2" in block
    assert float(re.search(r"largest drift ([0-9.e+-]+)", block).group(1)) == (  # type: ignore[union-attr]
        pytest.approx(3e-4, rel=0.05)
    )
    assert "plan: 2 rows" in out


def test_a_row_whose_stored_features_do_not_give_its_prob_is_never_planned(
    db: FakeDb, loader: FakeLoader, repo: Path
) -> None:
    """A row `backfill_takeit.py` re-scored: its stored prob is not the one its
    stored features produce, so its flags would explain the wrong vector. Off by
    more than 1e-4 is unpaired, off by less is paired."""
    loader.add("lottery", "v1")
    exact = calibrated(DEFAULT_FEATURES)
    db.add(LOTTERY, 1, prob=exact + Decimal("0.00009"), flags=FLAGS_NAMES_CHANGED)
    db.add(LOTTERY, 2, prob=exact + Decimal("0.00011"), flags=FLAGS_NAMES_CHANGED)
    db.add(LOTTERY, 3, prob=exact - Decimal("0.00011"), flags=FLAGS_NAMES_CHANGED)

    assert run() == 0

    assert [p["id"] for p in read_plan(repo)] == [1]


def _with_value(flags: dict, side: str, index: int, value: Any) -> dict:
    """A copy of `flags` whose `index`th `side` entry carries another feature_value."""
    changed = json.loads(json.dumps(flags))
    changed[side][index]["feature_value"] = value
    return changed


# FLAGS_NAMES_CHANGED flags f2 (2.0) and f3 (1.0) as positive and f1 (3.0) as negative.
@pytest.mark.parametrize(
    ("features", "flags"),
    [
        pytest.param(
            DEFAULT_FEATURES,
            _with_value(FLAGS_NAMES_CHANGED, "positive", 0, 5.0),
            id="another number in a positive flag",
        ),
        pytest.param(
            DEFAULT_FEATURES,
            _with_value(FLAGS_NAMES_CHANGED, "negative", 0, 4.0),
            id="another number in a negative flag",
        ),
        pytest.param(
            DEFAULT_FEATURES,
            _with_value(FLAGS_NAMES_CHANGED, "positive", 1, None),
            id="null where the features hold a number",
        ),
        pytest.param(
            {**DEFAULT_FEATURES, "f2": None},
            FLAGS_NAMES_CHANGED,
            id="a number where the features hold null",
        ),
        pytest.param(
            {"f1": 3.0, "f3": 1.0},
            FLAGS_NAMES_CHANGED,
            id="a number where the features lack the name",
        ),
        pytest.param(
            DEFAULT_FEATURES,
            _with_value(FLAGS_NAMES_CHANGED, "positive", 0, "2.0"),
            id="text where the features hold a number",
        ),
    ],
)
def test_a_row_whose_flags_explain_another_vector_is_counted_and_never_planned(
    features: dict,
    flags: dict,
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    capsys: pytest.CaptureFixture,
) -> None:
    """`backfill_takeit.py` stored the prob and the flags of a re-derived vector X
    and left the stored features V alone. Isotonic calibration has flat stretches,
    so X and V can calibrate to the same prob and the row passes the pairing check
    (the fake model reads f1 only, which these rows share). The feature values the
    flags carry are X's, not V's, and the version string does not tell the row apart:
    the backfill stores the plain bundle version."""
    loader.add("lottery", "v1")
    db.add(LOTTERY, 1, features=features, flags=flags)
    db.add(LOTTERY, 2, flags=FLAGS_NAMES_CHANGED)  # a genuine row, for contrast

    assert run() == 0

    assert [p["id"] for p in read_plan(repo)] == [2]
    block = section(capsys.readouterr().out, LOTTERY, "v1")
    assert "read 2" in block
    assert "unpaired 0" in block  # it paired: the pairing check alone cannot see it
    assert "other vector 1" in block
    assert "names/order changed 1" in block


def test_a_genuine_row_with_int_float_and_null_feature_values_still_pairs_and_plans(
    db: FakeDb, loader: FakeLoader, repo: Path, capsys: pytest.CaptureFixture
) -> None:
    """The cron stores `float(V[name])`, or null for a null or absent value: an int
    in the stored features matches the float in its flag, and null matches null."""
    loader.add("lottery", "v1")
    old_weights = make_bundle((-1.0, 1.0, 0.5))
    ints = {
        "f1": 3,
        "f2": 2,
        "f3": 1,
    }  # JSON integers, as the cron's payload holds them
    db.add(LOTTERY, 1, features=ints, flags=flags_from(old_weights, ints))
    only_f2 = {
        "positive": [{"name": "f2", "shap_value": 0.5, "feature_value": None}],
        "negative": [],
    }
    db.add(LOTTERY, 2, features={"f1": 3.0, "f2": None, "f3": 1.0}, flags=only_f2)
    db.add(LOTTERY, 3, features={"f1": 3.0, "f3": 1.0}, flags=only_f2)  # f2 absent

    assert run() == 0

    assert [p["id"] for p in read_plan(repo)] == [1, 2, 3]
    block = section(capsys.readouterr().out, LOTTERY, "v1")
    assert "other vector 0" in block
    assert "names/order changed 3" in block


@pytest.mark.parametrize(
    ("stored", "actual", "agree"),
    [
        pytest.param(None, None, True, id="null and null"),
        pytest.param(None, 1.0, False, id="null and a number"),
        pytest.param(1.0, None, False, id="a number and null"),
        pytest.param(3, 3.0, True, id="an int and the same float"),
        pytest.param(0.1 + 0.2, 0.3, True, id="floats a rounding step apart"),
        pytest.param(1.0, 1.0 + 1e-6, False, id="floats a millionth apart"),
        pytest.param(0.0, 1e-12, False, id="zero is not near zero (no absolute floor)"),
        pytest.param(True, 1, False, id="a boolean is not a number"),
        pytest.param("3.0", 3.0, False, id="text"),
        pytest.param(float("nan"), float("nan"), False, id="NaN"),
        pytest.param(float("inf"), float("inf"), False, id="infinity"),
        pytest.param(10**400, 10**400, False, id="an integer no float holds"),
    ],
)
def test_values_agree_follows_the_way_the_cron_stores_a_feature_value(
    stored: object, actual: object, agree: bool
) -> None:
    assert rtf.values_agree(stored, actual) is agree


@pytest.mark.parametrize(
    "stored",
    [
        pytest.param({}, id="an empty object"),
        pytest.param([], id="a list"),
        pytest.param({"positive": "x", "negative": []}, id="a string for a list"),
        pytest.param({"positive": []}, id="no negative list"),
        pytest.param(["f1"], id="a list of names"),
        pytest.param(
            {"positive": ["f1"], "negative": []}, id="an entry that is not an object"
        ),
        pytest.param(
            {
                "positive": [
                    {"name": "f1", "shap_value": "high", "feature_value": 3.0}
                ],
                "negative": [],
            },
            id="a shap_value that is not a number",
        ),
        pytest.param(
            {
                "positive": [
                    {"name": "f1", "shap_value": float("nan"), "feature_value": 3.0}
                ],
                "negative": [],
            },
            id="a NaN shap_value",
        ),
        pytest.param(
            {
                "positive": [{"name": "f1", "shap_value": None, "feature_value": 3.0}],
                "negative": [],
            },
            id="a null shap_value",
        ),
        pytest.param(
            {
                "positive": [
                    {"name": "f1", "shap_value": 10**400, "feature_value": 3.0}
                ],
                "negative": [],
            },
            id="a shap_value no float holds",
        ),
    ],
)
def test_a_stored_value_that_is_not_flags_is_counted_and_never_planned(
    stored: object,
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    capsys: pytest.CaptureFixture,
) -> None:
    """Planning it would only fail later: `check_plan` refuses an `old` that is not
    flags, and it would do so after the owner's go. And one such row must not take
    its version down with it: an integer no float holds once raised OverflowError
    inside the scoring of the page, which skipped every row of the version as
    "fails to load"."""
    loader.add("lottery", "v1")
    db.add(LOTTERY, 1, flags=stored)
    db.add(LOTTERY, 2, flags=FLAGS_NAMES_CHANGED)

    assert run() == 0

    assert [p["id"] for p in read_plan(repo)] == [2]
    assert rtf.check_plan(plan_path(repo)) == {LOTTERY: 1}  # the plan applies
    block = section(capsys.readouterr().out, LOTTERY, "v1")
    assert "stored value not flags 1" in block
    assert "unpaired 0" in block
    assert "fails to load 0" in block  # the version still ran
    assert "names/order changed 1" in block


def test_a_row_whose_recomputed_prob_is_not_a_number_is_unpaired(
    db: FakeDb, loader: FakeLoader, repo: Path, capsys: pytest.CaptureFixture
) -> None:
    """A null f1 makes the fake model's prob NaN. NaN compares false against
    everything, so a check written `not diff > tolerance` would pair the row."""
    loader.add("lottery", "v1")
    features = {"f1": None, "f2": 2.0, "f3": 1.0}
    db.add(
        LOTTERY, 1, features=features, prob=Decimal("0.4"), flags=FLAGS_NAMES_CHANGED
    )

    assert run() == 0

    assert read_plan(repo) == []
    assert "unpaired 1" in section(capsys.readouterr().out, LOTTERY, "v1")


def test_stored_features_the_endpoint_would_refuse_are_unpaired_not_a_crash(
    db: FakeDb, loader: FakeLoader, repo: Path, capsys: pytest.CaptureFixture
) -> None:
    loader.add("lottery", "v1")
    prob = Decimal("0.4")
    old = FLAGS_NAMES_CHANGED
    db.add(LOTTERY, 1, features=[1.0, 2.0], prob=prob, flags=old)
    db.add(LOTTERY, 2, features={"f1": "high"}, prob=prob, flags=old)
    db.add(LOTTERY, 3, features={"f1": float("inf")}, prob=prob, flags=old)

    assert run() == 0

    assert read_plan(repo) == []
    assert "unpaired 3" in section(capsys.readouterr().out, LOTTERY, "v1")


def test_the_plan_holds_the_stored_and_the_recomputed_flags_per_row(
    db: FakeDb, loader: FakeLoader, repo: Path
) -> None:
    bundle = loader.add("lottery", "v1")
    other = loader.add("silentboom", "v2", make_bundle((2.0, -1.0, 0.5)))
    # The stored version carries the backfill tag; the model is the one before it.
    db.add(LOTTERY, 7, version="v1+backfill-strict-v1", flags=FLAGS_NAMES_CHANGED)
    db.add(SILENT, 9, version="v2", flags=FLAGS_NAMES_CHANGED)

    assert run() == 0

    first, second = read_plan(repo)
    assert set(first) == {"table", "id", "version", "old", "new"}
    assert first["table"] == LOTTERY
    assert first["id"] == 7
    assert first["version"] == "v1"
    assert first["old"] == FLAGS_NAMES_CHANGED
    assert first["new"] == flags_from(bundle)
    assert set(first["new"]) == {"positive", "negative"}
    assert (second["table"], second["id"], second["version"]) == (SILENT, 9, "v2")
    assert second["new"] == flags_from(other)  # explained by its own model
    assert second["new"] != first["new"]
    # Both tables map to their own alert type in the loader.
    assert sorted(loader.calls) == [("lottery", "v1"), ("silentboom", "v2")]


def test_the_plan_lands_under_docs_tmp_by_date_and_leaves_no_partial_file(
    db: FakeDb, loader: FakeLoader, repo: Path
) -> None:
    loader.add("lottery", "v1")
    db.add(LOTTERY, 1, flags=FLAGS_NAMES_CHANGED)

    assert run() == 0

    path = plan_path(repo)
    assert re.fullmatch(
        r"takeit-top-features-repair-\d{4}-\d{2}-\d{2}", path.parent.name
    )
    assert path.parent.parent == repo / "docs" / "tmp"
    assert sorted(p.name for p in path.parent.iterdir()) == ["plan.jsonl"]


def test_a_dry_run_with_nothing_to_rewrite_still_writes_an_empty_plan(
    db: FakeDb, loader: FakeLoader, repo: Path
) -> None:
    loader.add("lottery", "v1")
    db.add(LOTTERY, 1)

    assert run() == 0

    assert plan_path(repo).read_text() == ""


def test_a_dry_run_refuses_to_replace_a_plan_file_that_exists(
    db: FakeDb, loader: FakeLoader, repo: Path, capsys: pytest.CaptureFixture
) -> None:
    """The plan is the backup `--undo-file` restores from: a second dry run on the
    same day must not overwrite it, and must not read the database first."""
    name = f"takeit-top-features-repair-{date.today().isoformat()}"
    existing = repo / "docs" / "tmp" / name / "plan.jsonl"
    existing.parent.mkdir(parents=True)
    existing.write_text("keep me\n")

    assert run() == 2

    assert existing.read_text() == "keep me\n"
    assert db.connect_calls == []
    assert "plan.jsonl" in capsys.readouterr().err


def _plan_appears_during_the_run(monkeypatch: pytest.MonkeyPatch, repo: Path) -> Path:
    """Make a plan.jsonl appear after the dry run's own check and before it
    publishes: another run, or the owner, finishing first. Returns its path."""
    name = f"takeit-top-features-repair-{date.today().isoformat()}"
    rival = repo / "docs" / "tmp" / name / "plan.jsonl"
    real = rtf.run_dry

    def racing(conn: Any, plan: Any) -> Any:
        result = real(conn, plan)
        rival.write_text("keep me\n")
        return result

    monkeypatch.setattr(rtf, "run_dry", racing)
    return rival


def test_a_plan_that_appears_during_a_dry_run_is_never_overwritten(
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    capsys: pytest.CaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The check for an existing plan and the publish are two steps. The publish
    must itself refuse to replace a file, because that file may be the only backup
    of an apply."""
    loader.add("lottery", "v1")
    db.add(LOTTERY, 1, flags=FLAGS_NAMES_CHANGED)
    rival = _plan_appears_during_the_run(monkeypatch, repo)

    assert run() == 2

    assert rival.read_text() == "keep me\n"
    (partial,) = rival.parent.glob("plan.jsonl.*.partial")
    assert str(os.getpid()) in partial.name  # each process has its own partial
    assert json.loads(partial.read_text())["id"] == 1  # this run's work is kept
    captured = capsys.readouterr()
    assert str(partial) in captured.err  # and the message names it
    # The counts of the run that lost the race are not lost with its plan.
    assert "names/order changed 1" in section(captured.out, LOTTERY, "v1")


@pytest.mark.parametrize(
    "error",
    [OSError(errno.EPERM, "operation not permitted"), NotImplementedError("no links")],
    ids=["EPERM", "NotImplementedError"],
)
def test_without_hard_links_the_plan_is_still_published_and_never_overwrites(
    error: Exception,
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    capsys: pytest.CaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Some volumes have no hard links. The fallback claims the name with an
    exclusive create before it moves the plan in, so it cannot overwrite either."""

    def no_links(*_args: object, **_kwargs: object) -> None:
        raise error

    monkeypatch.setattr(os, "link", no_links)
    loader.add("lottery", "v1")
    db.add(LOTTERY, 1, flags=FLAGS_NAMES_CHANGED)

    assert run() == 0

    assert [p["id"] for p in read_plan(repo)] == [1]
    assert sorted(p.name for p in plan_path(repo).parent.iterdir()) == ["plan.jsonl"]

    # The same volume, a plan that appears during a second run's read.
    plan_path(repo).unlink()
    rival = _plan_appears_during_the_run(monkeypatch, repo)
    capsys.readouterr()

    assert run() == 2

    assert rival.read_text() == "keep me\n"
    assert str(next(rival.parent.glob("plan.jsonl.*.partial"))) in (
        capsys.readouterr().err
    )


def test_a_move_that_fails_after_the_claim_leaves_no_empty_plan_behind(
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    capsys: pytest.CaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The fallback claims `plan.jsonl` (an empty file) before it moves the plan in.
    If the move fails, the claim must go: the next dry run would refuse to start
    over it, and an apply of it would say "nothing to write" and exit 0."""

    def no_links(*_args: object, **_kwargs: object) -> None:
        raise OSError(errno.EPERM, "operation not permitted")

    def no_move(*_args: object, **_kwargs: object) -> None:
        raise OSError(errno.EACCES, "access denied")

    real_replace = os.replace
    monkeypatch.setattr(os, "link", no_links)
    monkeypatch.setattr(os, "replace", no_move)
    loader.add("lottery", "v1")
    db.add(LOTTERY, 1, flags=FLAGS_NAMES_CHANGED)
    folder = (
        repo / "docs" / "tmp" / f"takeit-top-features-repair-{date.today().isoformat()}"
    )

    assert run() == 1

    assert not (folder / "plan.jsonl").exists()
    (partial,) = folder.glob("plan.jsonl.*.partial")
    assert json.loads(partial.read_text())["id"] == 1  # the real plan is still there
    err = capsys.readouterr().err
    assert f"still at {partial}" in err  # and the error says where
    assert "access denied" in err

    monkeypatch.setattr(os, "replace", real_replace)  # the volume recovers

    assert run() == 0  # the failed run did not block the next one

    assert [p["id"] for p in read_plan(repo)] == [1]


def test_a_dry_run_ends_by_telling_the_owner_to_copy_the_plan_out_of_the_repo(
    db: FakeDb, loader: FakeLoader, repo: Path, capsys: pytest.CaptureFixture
) -> None:
    """The plan is the only backup an undo has, and it sits in a gitignored folder
    that `git worktree remove` deletes with the checkout."""
    loader.add("lottery", "v1")
    db.add(LOTTERY, 1, flags=FLAGS_NAMES_CHANGED)

    assert run() == 0

    last = capsys.readouterr().out.strip().splitlines()[-1]
    assert str(plan_path(repo)) in last
    assert "copy" in last
    assert "outside the repo" in last


def test_a_dry_run_reads_stored_features_only_on_a_read_only_connection(
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(
        "DATABASE_URL",
        "postgresql://u:pw@host/db?sslmode=require&channel_binding=require",
    )
    loader.add("lottery", "v1")
    db.add(LOTTERY, 1, flags=FLAGS_NAMES_CHANGED)

    assert run() == 0

    dsn, kwargs = db.connect_calls[0]
    assert dsn == "postgresql://u:pw@host/db"  # the query string is cut, as db.py does
    assert kwargs["sslmode"] == "require"
    (conn,) = db.connections
    assert conn.readonly is True
    assert conn.closed
    assert db.updates == []
    # Every page: a bound on a hung statement, then the read, and the read
    # transaction ended before the page is scored.
    kinds = [text.split()[0] for text, _ in db.statements]
    assert kinds == ["SET", "SELECT"] * 2  # one short page for each table
    assert conn.rollbacks == 2
    select = db.selects[0][0]
    assert select.startswith(
        "SELECT id, takeit_prob, takeit_features, takeit_top_features, "
        "takeit_model_version FROM"
    )
    assert "etf" not in select  # never the re-derived ETF columns


def test_the_page_select_asks_only_for_rows_that_have_flags_features_and_a_version(
    db: FakeDb, loader: FakeLoader, repo: Path, capsys: pytest.CaptureFixture
) -> None:
    loader.add("lottery", "v1")
    db.add(LOTTERY, 1, flags=FLAGS_NAMES_CHANGED)
    db.add(LOTTERY, 2, flags=None)  # not filled yet: the cron's job, not ours
    db.add(LOTTERY, 3, features=None, prob=Decimal("0.4"), flags=FLAGS_NAMES_CHANGED)
    db.add(LOTTERY, 4, version=None, flags=FLAGS_NAMES_CHANGED)

    assert run() == 0

    assert [p["id"] for p in read_plan(repo)] == [1]
    assert "read 1" in section(capsys.readouterr().out, LOTTERY, "v1")


def test_rows_are_read_in_keyset_pages_by_id_in_both_tables(
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(rtf, "PAGE_SIZE", 2)
    loader.add("lottery", "v1")
    loader.add("silentboom", "v1")
    for id_ in (10, 20, 30, 40, 50):
        db.add(LOTTERY, id_, flags=FLAGS_NAMES_CHANGED)
    db.add(SILENT, 5, flags=FLAGS_NAMES_CHANGED)

    assert run() == 0

    assert [p for s, p in db.selects if f"FROM {LOTTERY}" in s] == [
        (0, 2),
        (20, 2),
        (40, 2),
    ]  # the last page is short, so there is no empty one after it
    assert [p for s, p in db.selects if f"FROM {SILENT}" in s] == [(0, 2)]
    assert db.connections[0].rollbacks == len(db.selects)  # no page holds a transaction
    assert [(p["table"], p["id"]) for p in read_plan(repo)] == [
        *((LOTTERY, i) for i in (10, 20, 30, 40, 50)),
        (SILENT, 5),
    ]


def test_each_version_is_loaded_once_per_run_however_many_pages_name_it(
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The loader's cache holds four bundles; a run's pages can interleave more
    versions than that, so the script keeps what it loaded."""
    monkeypatch.setattr(rtf, "PAGE_SIZE", 2)
    for version in ("v1", "v2", "v3"):
        loader.add("lottery", version)
    # Interleaved: every page names two of the three versions.
    for id_, version in enumerate(["v1", "v2", "v3", "v1", "v2", "v3", "v1"], 1):
        db.add(LOTTERY, id_, version=version, flags=FLAGS_NAMES_CHANGED)

    assert run() == 0

    assert sorted(loader.calls) == [
        ("lottery", "v1"),
        ("lottery", "v2"),
        ("lottery", "v3"),
    ]
    assert len(read_plan(repo)) == 7


def test_rows_of_a_version_with_no_model_file_are_skipped_and_counted(
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    capsys: pytest.CaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(rtf, "PAGE_SIZE", 2)
    loader.add("lottery", "v1")  # v9 has none: the loader raises BundleNotFoundError
    db.add(LOTTERY, 1, version="v9", flags=FLAGS_NAMES_CHANGED)
    db.add(LOTTERY, 2, version="v1", flags=FLAGS_NAMES_CHANGED)
    db.add(LOTTERY, 3, version="v9", flags=FLAGS_NAMES_CHANGED)
    db.add(LOTTERY, 4, version="v9", flags=FLAGS_NAMES_CHANGED)

    assert run() == 0

    assert [p["id"] for p in read_plan(repo)] == [2]
    out = capsys.readouterr().out
    assert "no model file 3" in section(out, LOTTERY, "v9")
    assert "no model file 0" in section(out, LOTTERY, "v1")
    assert loader.calls.count(("lottery", "v9")) == 1


def test_rows_of_a_version_that_fails_to_load_are_skipped_counted_and_logged_once(
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    capsys: pytest.CaptureFixture,
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(rtf, "PAGE_SIZE", 2)
    loader.add("lottery", "v1")
    loader.errors["lottery", "v2"] = ValueError("cannot unpickle")
    # A failure the loader still remembers from earlier in the process.
    loader.errors["lottery", "v3"] = takeit_bundles.CachedFailureError(
        ("lottery", "v3")
    )
    for id_, version in enumerate(["v2", "v3", "v2", "v3", "v2", "v1"], 1):
        db.add(LOTTERY, id_, version=version, flags=FLAGS_NAMES_CHANGED)

    with caplog.at_level(logging.INFO):
        assert run() == 0

    assert [p["id"] for p in read_plan(repo)] == [6]
    out = capsys.readouterr().out
    assert "fails to load 3" in section(out, LOTTERY, "v2")
    assert "fails to load 2" in section(out, LOTTERY, "v3")
    assert sorted(loader.calls) == [
        ("lottery", "v1"),
        ("lottery", "v2"),
        ("lottery", "v3"),
    ]
    for version in ("v2", "v3"):
        errors = [
            r
            for r in caplog.records
            if r.levelno >= logging.ERROR and f"lottery@{version}" in r.getMessage()
        ]
        assert len(errors) == 1, version


def test_a_bundle_without_a_calibrator_fails_to_load(
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    capsys: pytest.CaptureFixture,
    caplog: pytest.LogCaptureFixture,
) -> None:
    loader.add("lottery", "v1", make_bundle(calibrator=False))
    db.add(LOTTERY, 1, flags=FLAGS_NAMES_CHANGED)

    assert run() == 0

    assert read_plan(repo) == []
    assert "fails to load 1" in section(capsys.readouterr().out, LOTTERY, "v1")
    # Named at load, not found later as a KeyError in the pairing check.
    assert any("no calibrator" in r.getMessage() for r in caplog.records)


def test_a_model_that_raises_on_its_rows_fails_to_load_and_the_others_still_run(
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    capsys: pytest.CaptureFixture,
    caplog: pytest.LogCaptureFixture,
) -> None:
    broken = loader.add("lottery", "v1")
    broken["model"].fail = RuntimeError("feature_names mismatch")
    loader.add("lottery", "v2")
    db.add(LOTTERY, 1, version="v1", flags=FLAGS_NAMES_CHANGED)
    db.add(LOTTERY, 2, version="v2", flags=FLAGS_NAMES_CHANGED)

    assert run() == 0

    assert [p["id"] for p in read_plan(repo)] == [2]
    out = capsys.readouterr().out
    assert "fails to load 1" in section(out, LOTTERY, "v1")
    assert "read 1" in section(out, LOTTERY, "v1")
    assert "unpaired 0" in section(out, LOTTERY, "v1")  # not counted twice
    assert any("feature_names mismatch" in r.getMessage() for r in caplog.records)


@pytest.mark.parametrize(
    "stored",
    ["bad version", "+only-a-tag", "v" * 65, "v1\n", "v1/../x"],
)
def test_a_cut_version_the_cron_would_not_send_is_skipped_without_a_load(
    stored: str,
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    capsys: pytest.CaptureFixture,
) -> None:
    db.add(LOTTERY, 1, version=stored, flags=FLAGS_NAMES_CHANGED)

    assert run() == 0

    assert loader.calls == []
    assert read_plan(repo) == []
    block = section(capsys.readouterr().out, LOTTERY, rtf.cut_version(stored)[:80])
    assert "invalid version 1" in block


def test_the_dry_run_limits_model_threads_to_four(
    db: FakeDb, loader: FakeLoader, repo: Path
) -> None:
    bundle = loader.add("lottery", "v1")
    db.add(LOTTERY, 1, flags=FLAGS_NAMES_CHANGED)

    assert run() == 0

    assert bundle["model"].booster.params == [{"nthread": 4}]
    assert os.environ["OMP_NUM_THREADS"] == "4"


@pytest.fixture(scope="module")
def real_bundle() -> dict[str, Any]:
    """A real XGBoost model, isotonic calibrator and SHAP explainer, as the trainer
    makes them (`n_jobs=-1`), on a few hundred rows of noise."""
    import shap
    import xgboost
    from sklearn.isotonic import IsotonicRegression

    rng = np.random.default_rng(7)
    frame = pd.DataFrame(rng.normal(size=(300, 3)), columns=list(FEATURES))
    won = frame["f1"] + 0.5 * frame["f2"] + rng.normal(scale=0.5, size=300) > 0
    model = xgboost.XGBClassifier(n_estimators=8, max_depth=2, n_jobs=-1)
    model.fit(frame, won.astype(int))
    calibrator = IsotonicRegression(out_of_bounds="clip")
    calibrator.fit(model.predict_proba(frame)[:, 1], won.astype(int))
    return {
        "model": model,
        "calibrator": calibrator,
        "feature_cols": list(FEATURES),
        "explainer": shap.TreeExplainer(model),
    }


def test_the_pairing_check_and_the_flags_hold_for_a_real_model(
    db: FakeDb, loader: FakeLoader, repo: Path, real_bundle: dict[str, Any]
) -> None:
    """The fakes could drift from the libraries: with a real XGBClassifier,
    IsotonicRegression and TreeExplainer, the batched pairing check agrees with
    `explain_row`'s one-row recipe, the flags go through JSON, and the booster is
    limited to four threads (the same Booster the explainer reads)."""
    loader.add("lottery", "v1", real_bundle)
    rows = [
        {"f1": 0.4, "f2": -1.0, "f3": 0.2},
        {"f1": -1.5, "f2": 0.3, "f3": None},  # a null feature: NaN to XGBoost
        {"f1": 2.0, "f2": 1.0, "f3": -0.5},
    ]
    for id_, features in enumerate(rows, 1):
        one_row = pd.DataFrame(
            [[features.get(c, np.nan) for c in FEATURES]], columns=list(FEATURES)
        ).astype(float)
        raw = float(real_bundle["model"].predict_proba(one_row)[0, 1])
        prob = float(real_bundle["calibrator"].transform(np.array([raw]))[0])
        db.add(
            LOTTERY,
            id_,
            features=features,
            prob=Decimal(repr(prob)),
            # What a live fill stored for these features, under another model.
            flags=flags_from(make_bundle((-1.0, 1.0, 0.5)), features),
        )

    assert run() == 0

    plan = read_plan(repo)
    assert [p["id"] for p in plan] == [1, 2, 3]  # all paired, all explained
    for entry, features in zip(plan, rows, strict=True):
        assert entry["new"] == flags_from(real_bundle, features)
    config = json.loads(real_bundle["model"].get_booster().save_config())
    assert int(config["learner"]["generic_param"]["nthread"]) == 4


def test_a_missing_model_file_and_an_unloadable_one_through_the_real_loader(
    db: FakeDb,
    blobs: Blobs,
    repo: Path,
    capsys: pytest.CaptureFixture,
) -> None:
    broken = blobs.add("lottery", "v2")
    blobs.unloadable.add(broken)  # joblib.load raises: the file will not unpickle
    db.add(LOTTERY, 1, version="v1", flags=FLAGS_NAMES_CHANGED)  # nothing in Blob
    db.add(LOTTERY, 2, version="v2", flags=FLAGS_NAMES_CHANGED)

    assert run() == 0

    out = capsys.readouterr().out
    assert "no model file 1" in section(out, LOTTERY, "v1")
    assert "fails to load 1" in section(out, LOTTERY, "v2")
    assert read_plan(repo) == []


def test_a_failed_read_aborts_the_dry_run_and_leaves_no_plan(
    db: FakeDb, loader: FakeLoader, repo: Path, capsys: pytest.CaptureFixture
) -> None:
    loader.add("lottery", "v1")
    db.add(LOTTERY, 1, flags=FLAGS_NAMES_CHANGED)
    db.fail_select = True

    assert run() == 1

    # No plan, and no partial of one either: it holds an incomplete plan, which
    # nothing can use and a reader could mistake for the real one.
    assert not list((repo / "docs" / "tmp").glob("*/plan.jsonl*"))
    assert "OperationalError" in capsys.readouterr().err
    assert db.connections[0].closed


def test_a_database_that_cannot_be_reached_ends_a_dry_run_without_a_plan(
    db: FakeDb, repo: Path, capsys: pytest.CaptureFixture
) -> None:
    db.fail_connect = True

    assert run() == 1

    assert not list((repo / "docs" / "tmp").glob("*/plan.jsonl"))
    assert "OperationalError" in capsys.readouterr().err


def test_a_database_that_cannot_be_reached_ends_an_apply_with_nothing_written(
    db: FakeDb, repo: Path, capsys: pytest.CaptureFixture
) -> None:
    path = repo / "plan.jsonl"
    path.write_text(json.dumps(GOOD_PLAN_ROW) + "\n")
    db.fail_connect = True

    assert run("--apply", "--plan-file", str(path)) == 1

    assert db.statements == []
    assert "OperationalError" in capsys.readouterr().err


@pytest.mark.parametrize("missing", ["DATABASE_URL", "BLOB_READ_WRITE_TOKEN"])
def test_a_dry_run_names_the_environment_variable_it_lacks(
    missing: str,
    db: FakeDb,
    repo: Path,
    capsys: pytest.CaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv(missing)

    assert run() == 2

    assert missing in capsys.readouterr().err
    assert db.connect_calls == []


# ── apply ──────────────────────────────────────────────────────────────


def dry_run_then_plan(repo: Path) -> str:
    assert run() == 0
    return str(plan_path(repo))


def test_apply_writes_exactly_the_plan_s_rows_in_guarded_batches_of_flags_only(
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    capsys: pytest.CaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seed_five_changes(db, loader)
    db.add(LOTTERY, 6)  # current flags: not in the plan
    plan = dry_run_then_plan(repo)
    expected = {p["id"]: p["new"] for p in read_plan(repo)}
    before = db.snapshot()
    monkeypatch.setattr(rtf, "UPDATE_BATCH", 2)
    capsys.readouterr()

    assert run("--apply", "--plan-file", plan) == 0

    assert db.update_sizes == [2, 2, 1]
    assert [c.commits for c in db.connections[1:]] == [3]
    # Each batch: the bound on a hung statement first, then its one UPDATE.
    apply_statements = [text.split()[0] for text, _ in db.statements[-6:]]
    assert apply_statements == ["SET", "UPDATE"] * 3
    for id_ in range(1, 6):
        assert db.tables[LOTTERY][id_]["flags"] == expected[id_]
    # Only the flags column of the planned rows changes: the prob, the features and
    # the version of every row, and row 6 whole, are as they were.
    after = db.snapshot()
    assert after[LOTTERY]["6"] == before[LOTTERY]["6"]
    for id_ in range(1, 7):
        for column in ("prob", "features", "version"):
            assert after[LOTTERY][str(id_)][column] == before[LOTTERY][str(id_)][column]
    for text, _ in db.updates:
        assert "SET takeit_top_features = u.replacement::jsonb" in text
        assert "takeit_prob" not in text
        assert "AND t.takeit_top_features = u.expected::jsonb" in text  # the guard
        assert "RETURNING t.id" in text
    assert db.connections[1].readonly is False
    assert db.connections[1].closed
    assert "5 written" in capsys.readouterr().out


def test_apply_needs_no_blob_token_and_loads_no_model(
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seed_five_changes(db, loader)
    plan = dry_run_then_plan(repo)
    loader.calls.clear()
    monkeypatch.delenv("BLOB_READ_WRITE_TOKEN")

    assert run("--apply", "--plan-file", plan) == 0

    assert loader.calls == []


def test_apply_leaves_a_row_that_changed_since_the_dry_run_and_counts_it(
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    capsys: pytest.CaptureFixture,
) -> None:
    seed_five_changes(db, loader)
    plan = dry_run_then_plan(repo)
    # The cron (or anyone) rewrote row 3 after the dry run.
    changed = _flags([("z", 0.9)], [])
    db.tables[LOTTERY][3]["flags"] = changed
    capsys.readouterr()

    assert run("--apply", "--plan-file", plan) == 0

    assert db.tables[LOTTERY][3]["flags"] == changed
    planned = {p["id"]: p["new"] for p in read_plan(repo)}
    for id_ in (1, 2, 4, 5):
        assert db.tables[LOTTERY][id_]["flags"] == planned[id_]
    out = capsys.readouterr().out
    assert "4 written" in out
    assert "1 skipped" in out
    assert "changed since the dry run" in out


def test_a_database_error_mid_apply_reports_what_was_written_and_stops(
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    capsys: pytest.CaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seed_five_changes(db, loader)
    plan = dry_run_then_plan(repo)
    planned = {p["id"]: p["new"] for p in read_plan(repo)}
    monkeypatch.setattr(rtf, "UPDATE_BATCH", 2)
    db.fail_update_at = 2  # the second batch: ids 3 and 4
    capsys.readouterr()

    assert run("--apply", "--plan-file", plan) == 1

    assert db.updates_seen == 2  # the third batch was never tried
    for id_ in (1, 2):
        assert db.tables[LOTTERY][id_]["flags"] == planned[id_]
    for id_ in (3, 4, 5):
        assert db.tables[LOTTERY][id_]["flags"] == FLAGS_NAMES_CHANGED
    conn = db.connections[1]
    assert conn.commits == 1
    assert conn.rollbacks >= 1
    assert conn.closed
    captured = capsys.readouterr()
    assert "OperationalError" in captured.err
    assert "2 rows written" in captured.err
    assert "3 rows not written" in captured.err
    assert "stopped" in captured.err
    assert "rolled back" in captured.err  # the statement failed: nothing was sent


@pytest.mark.parametrize(
    ("lands", "rows_after", "written_again", "skipped_again"),
    [
        pytest.param(True, 4, 1, 4, id="the commit had reached the server"),
        pytest.param(False, 2, 3, 2, id="the commit was lost"),
    ],
)
def test_a_connection_that_drops_during_a_commit_leaves_that_batch_s_outcome_unknown(
    lands: bool,
    rows_after: int,
    written_again: int,
    skipped_again: int,
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    capsys: pytest.CaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A failed COMMIT may already have committed, so "rolled back" would be a lie.
    The report says the outcome is unknown and to run the apply again, which the
    guard makes safe: rows already written are skipped, the others written."""
    seed_five_changes(db, loader)
    plan = dry_run_then_plan(repo)
    planned = {p["id"]: p["new"] for p in read_plan(repo)}
    monkeypatch.setattr(rtf, "UPDATE_BATCH", 2)
    db.fail_commit_at = 2  # the second batch: ids 3 and 4
    db.commit_lands = lands
    capsys.readouterr()

    assert run("--apply", "--plan-file", plan) == 1

    captured = capsys.readouterr()
    assert "batch 2" in captured.err
    assert "OperationalError" in captured.err
    assert "outcome is unknown" in captured.err
    assert "2 rows written" in captured.err  # batch 1: confirmed
    assert "3 rows not confirmed" in captured.err  # batch 2 and the batch never tried
    assert "run the same command again" in captured.err
    assert "rolled back" not in captured.err
    assert db.updates_seen == 2  # the third batch was never tried
    written = [i for i in range(1, 6) if db.tables[LOTTERY][i]["flags"] == planned[i]]
    assert len(written) == rows_after

    db.fail_commit_at = None
    assert run("--apply", "--plan-file", plan) == 0

    for id_ in range(1, 6):
        assert db.tables[LOTTERY][id_]["flags"] == planned[id_]
    out = capsys.readouterr().out
    assert f"{written_again} written" in out
    assert f"{skipped_again} skipped" in out


def test_an_undo_that_loses_a_commit_says_to_run_the_undo_again(
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    capsys: pytest.CaptureFixture,
) -> None:
    seed_five_changes(db, loader)
    plan = dry_run_then_plan(repo)
    assert run("--apply", "--plan-file", plan) == 0
    db.fail_commit_at = db.commits_seen + 1
    capsys.readouterr()

    assert run("--undo-file", plan) == 1

    err = capsys.readouterr().err
    assert "outcome is unknown" in err
    assert "run the same command again" in err
    assert "already restored" in err


def _flaky_second_read(
    monkeypatch: pytest.MonkeyPatch, error: BaseException
) -> list[Path]:
    """Make the plan's second read (the one that feeds the batches) fail after
    two rows, with `error`. The first read, the check, is the real one."""
    real = rtf._iter_plan
    reads: list[Path] = []

    def flaky(path: Path) -> Any:
        reads.append(path)
        for number, item in enumerate(real(path)):
            if len(reads) == 2 and number == 2:
                raise error
            yield item

    monkeypatch.setattr(rtf, "_iter_plan", flaky)
    return reads


def test_a_plan_that_cannot_be_read_mid_apply_still_reports_what_was_committed(
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    capsys: pytest.CaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seed_five_changes(db, loader)
    plan = dry_run_then_plan(repo)
    planned = {p["id"]: p["new"] for p in read_plan(repo)}
    monkeypatch.setattr(rtf, "UPDATE_BATCH", 2)
    _flaky_second_read(monkeypatch, OSError("the disk went away"))
    capsys.readouterr()

    assert run("--apply", "--plan-file", plan) == 1

    captured = capsys.readouterr()
    assert "2 written" in captured.out  # the report still prints
    assert "OSError" in captured.err
    assert "the disk went away" in captured.err
    assert "3 rows not written" in captured.err
    assert db.connections[1].closed
    assert [db.tables[LOTTERY][i]["flags"] == planned[i] for i in range(1, 6)] == [
        True,
        True,
        False,
        False,
        False,
    ]


def test_an_interrupt_mid_apply_still_reports_what_was_committed_and_propagates(
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    capsys: pytest.CaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seed_five_changes(db, loader)
    plan = dry_run_then_plan(repo)
    monkeypatch.setattr(rtf, "UPDATE_BATCH", 2)
    _flaky_second_read(monkeypatch, KeyboardInterrupt())
    capsys.readouterr()

    with pytest.raises(KeyboardInterrupt):
        run("--apply", "--plan-file", plan)

    captured = capsys.readouterr()
    assert "2 written" in captured.out
    assert "KeyboardInterrupt" in captured.err
    assert db.connections[1].closed


GOOD_PLAN_ROW = {"table": LOTTERY, "id": 1, "version": "v1", "old": OLD, "new": OLD}
SECOND_PLAN_ROW = {**GOOD_PLAN_ROW, "id": 2}


def _new_with(**entry_values: Any) -> dict[str, Any]:
    """A `new` with one positive entry: a valid one with `entry_values` laid over it."""
    entry = {"name": "f1", "shap_value": 0.5, "feature_value": 1.0, **entry_values}
    return {"positive": [entry], "negative": []}


BAD_PLAN_LINES = {
    "invalid JSON": "{not json",
    "not an object": "[1, 2]",
    "a missing key": json.dumps(
        {k: v for k, v in SECOND_PLAN_ROW.items() if k != "new"}
    ),
    "an unknown table": json.dumps({**SECOND_PLAN_ROW, "table": "users"}),
    "a boolean id": json.dumps({**SECOND_PLAN_ROW, "id": False}),
    "a string id": json.dumps({**SECOND_PLAN_ROW, "id": "2"}),
    "a version that is not text": json.dumps({**SECOND_PLAN_ROW, "version": 5}),
    "old is not an object": json.dumps({**SECOND_PLAN_ROW, "old": []}),
    "new has no negative list": json.dumps(
        {**SECOND_PLAN_ROW, "new": {"positive": []}}
    ),
    # `new` is what an apply writes: its entries must be the stored shape, so that
    # a hand-edited or corrupted plan cannot put anything else into the column.
    "new has an entry that is text": json.dumps(
        {**SECOND_PLAN_ROW, "new": {"positive": ["f1"], "negative": []}}
    ),
    "new has an entry with no name": json.dumps(
        {**SECOND_PLAN_ROW, "new": {"positive": [{"shap_value": 0.5}], "negative": []}}
    ),
    "new has a shap_value that is text": json.dumps(
        {
            **SECOND_PLAN_ROW,
            "new": {
                "positive": [],
                "negative": [{"name": "f1", "shap_value": "low"}],
            },
        }
    ),
    "new has a boolean shap_value": json.dumps(
        {
            **SECOND_PLAN_ROW,
            "new": {"positive": [{"name": "f1", "shap_value": True}], "negative": []},
        }
    ),
    # Python's json accepts NaN and Infinity tokens and integers of any length, and
    # the write would refuse them (`allow_nan=False`) or overflow on them, only
    # after earlier batches had committed. The plan check refuses them up front.
    "new has a null shap_value": json.dumps(
        {**SECOND_PLAN_ROW, "new": _new_with(shap_value=None)}
    ),
    "new has a NaN shap_value": json.dumps(
        {**SECOND_PLAN_ROW, "new": _new_with(shap_value=float("nan"))}
    ),
    "new has an infinite shap_value": json.dumps(
        {**SECOND_PLAN_ROW, "new": _new_with(shap_value=float("inf"))}
    ),
    "new has a shap_value no float holds": json.dumps(
        {**SECOND_PLAN_ROW, "new": _new_with(shap_value=10**400)}
    ),
    "new has a text feature_value": json.dumps(
        {**SECOND_PLAN_ROW, "new": _new_with(feature_value="high")}
    ),
    "new has a boolean feature_value": json.dumps(
        {**SECOND_PLAN_ROW, "new": _new_with(feature_value=True)}
    ),
    "new has an infinite feature_value": json.dumps(
        {**SECOND_PLAN_ROW, "new": _new_with(feature_value=float("inf"))}
    ),
    "new has a feature_value no float holds": json.dumps(
        {**SECOND_PLAN_ROW, "new": _new_with(feature_value=10**400)}
    ),
    # A BIGINT column: Postgres would refuse the whole batch of it at write time.
    "an id beyond bigint": json.dumps({**SECOND_PLAN_ROW, "id": 2**63}),
}


@pytest.mark.parametrize("bad", BAD_PLAN_LINES.values(), ids=BAD_PLAN_LINES.keys())
def test_a_malformed_plan_is_refused_before_anything_is_written(
    bad: str, db: FakeDb, repo: Path, capsys: pytest.CaptureFixture
) -> None:
    path = repo / "plan.jsonl"
    path.write_text(json.dumps(GOOD_PLAN_ROW) + "\n" + bad + "\n")

    assert run("--apply", "--plan-file", str(path)) == 2

    assert db.connect_calls == []
    assert f"{path}:2:" in capsys.readouterr().err  # names the file and the line


def test_a_plan_whose_new_has_null_or_absent_feature_values_is_accepted(
    repo: Path,
) -> None:
    """A null feature_value is what the cron stores for a null feature, and a
    hand-built entry may leave the key out: neither is a reason to refuse."""
    rows = [
        {**GOOD_PLAN_ROW, "id": 1, "new": _new_with(feature_value=None)},
        {
            **GOOD_PLAN_ROW,
            "id": 2,
            "new": {"positive": [{"name": "f1", "shap_value": 1}], "negative": []},
        },
        {**GOOD_PLAN_ROW, "id": 2**63 - 1},  # the largest BIGINT
    ]
    path = repo / "plan.jsonl"
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))

    assert rtf.check_plan(path) == {LOTTERY: 3}


def test_a_plan_that_names_a_row_twice_is_refused(
    db: FakeDb, repo: Path, capsys: pytest.CaptureFixture
) -> None:
    line = json.dumps(GOOD_PLAN_ROW)
    path = repo / "plan.jsonl"
    path.write_text(f"{line}\n{line}\n")

    assert run("--apply", "--plan-file", str(path)) == 2

    assert db.connect_calls == []
    assert "twice" in capsys.readouterr().err


def test_a_plan_file_that_does_not_exist_is_refused(
    db: FakeDb, repo: Path, capsys: pytest.CaptureFixture
) -> None:
    assert run("--apply", "--plan-file", str(repo / "nope.jsonl")) == 2

    assert db.connect_calls == []
    assert "nope.jsonl" in capsys.readouterr().err


def test_an_empty_plan_applies_without_touching_the_database(
    db: FakeDb, repo: Path, capsys: pytest.CaptureFixture
) -> None:
    path = repo / "plan.jsonl"
    path.write_text("")

    assert run("--apply", "--plan-file", str(path)) == 0

    assert db.connect_calls == []
    assert "no rows" in capsys.readouterr().out


# ── undo ───────────────────────────────────────────────────────────────


def test_undo_restores_the_flags_the_plan_replaced(
    db: FakeDb, loader: FakeLoader, repo: Path, capsys: pytest.CaptureFixture
) -> None:
    seed_five_changes(db, loader)
    plan = dry_run_then_plan(repo)
    before = db.snapshot()
    assert run("--apply", "--plan-file", plan) == 0
    assert db.snapshot() != before
    plan_text = Path(plan).read_text()
    capsys.readouterr()

    assert run("--undo-file", plan) == 0

    assert db.snapshot() == before
    assert Path(plan).read_text() == plan_text  # the backup is read, never changed
    for text, _ in db.updates[-1:]:
        assert "AND t.takeit_top_features = u.expected::jsonb" in text
        assert "takeit_prob" not in text
    assert "5 restored" in capsys.readouterr().out


def test_undo_leaves_a_row_that_changed_since_the_apply_and_counts_it(
    db: FakeDb, loader: FakeLoader, repo: Path, capsys: pytest.CaptureFixture
) -> None:
    seed_five_changes(db, loader)
    plan = dry_run_then_plan(repo)
    assert run("--apply", "--plan-file", plan) == 0
    changed = _flags([("z", 0.9)], [])
    db.tables[LOTTERY][2]["flags"] = changed  # changed after the apply
    capsys.readouterr()

    assert run("--undo-file", plan) == 0

    assert db.tables[LOTTERY][2]["flags"] == changed
    for id_ in (1, 3, 4, 5):
        assert db.tables[LOTTERY][id_]["flags"] == FLAGS_NAMES_CHANGED
    out = capsys.readouterr().out
    assert "4 restored" in out
    assert "1 skipped" in out
    assert "changed since the apply" in out


def test_undo_of_a_plan_that_was_never_applied_writes_nothing(
    db: FakeDb, loader: FakeLoader, repo: Path, capsys: pytest.CaptureFixture
) -> None:
    seed_five_changes(db, loader)
    plan = dry_run_then_plan(repo)
    before = db.snapshot()
    capsys.readouterr()

    assert run("--undo-file", plan) == 0

    assert db.snapshot() == before
    out = capsys.readouterr().out
    assert "0 restored" in out
    assert "5 skipped" in out


def test_undo_refuses_a_malformed_plan_before_connecting(
    db: FakeDb, repo: Path, capsys: pytest.CaptureFixture
) -> None:
    path = repo / "plan.jsonl"
    path.write_text("{not json\n")

    assert run("--undo-file", str(path)) == 2

    assert db.connect_calls == []
    assert f"{path}:1:" in capsys.readouterr().err


# ── the command line ───────────────────────────────────────────────────


@pytest.mark.parametrize(
    "argv",
    [
        ["--apply"],
        ["--plan-file", "plan.jsonl"],
        ["--apply", "--plan-file", "p.jsonl", "--undo-file", "p.jsonl"],
        ["--undo-file", "p.jsonl", "--plan-file", "p.jsonl"],
    ],
)
def test_a_misused_flag_combination_is_a_usage_error(
    argv: list[str], db: FakeDb
) -> None:
    with pytest.raises(SystemExit) as exit_info:
        run(*argv)

    assert exit_info.value.code == 2
    assert db.connect_calls == []


def test_run_as_a_script_it_exits_with_what_main_returns(
    db: FakeDb, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`python sidecar/src/repair_top_features.py` ends in `sys.exit(main())`."""
    monkeypatch.setattr(sys, "argv", ["repair_top_features.py", "--apply"])

    with pytest.raises(SystemExit) as exit_info:
        runpy.run_path(rtf.__file__, run_name="__main__")

    assert exit_info.value.code == 2  # argparse: --apply needs --plan-file
    assert db.connect_calls == []


# ── the run window ─────────────────────────────────────────────────────

MONDAY = (2026, 12, 21)
SATURDAY = (2026, 12, 19)
SUNDAY = (2026, 12, 20)


def _ct(day: tuple[int, int, int], hour: int, minute: int) -> datetime:
    return datetime(*day, hour, minute, tzinfo=CT)


@pytest.mark.parametrize(
    ("when", "allowed"),
    [
        pytest.param(_ct(MONDAY, 15, 29), False, id="weekday 15:29"),
        pytest.param(_ct(MONDAY, 15, 30), True, id="weekday 15:30"),
        pytest.param(_ct(MONDAY, 17, 59), True, id="weekday 17:59"),
        pytest.param(_ct(MONDAY, 18, 0), False, id="weekday 18:00"),
        pytest.param(_ct(MONDAY, 10, 0), False, id="weekday morning, market hours"),
        pytest.param(_ct(MONDAY, 5, 0), False, id="weekday 05:00, the weekend start"),
        pytest.param(_ct(SATURDAY, 4, 59), False, id="Saturday 04:59"),
        pytest.param(_ct(SATURDAY, 5, 0), True, id="Saturday 05:00"),
        pytest.param(_ct(SATURDAY, 17, 59), True, id="Saturday 17:59"),
        pytest.param(_ct(SATURDAY, 18, 0), False, id="Saturday 18:00"),
        pytest.param(_ct(SUNDAY, 10, 0), True, id="Sunday 10:00"),
        pytest.param(_ct(SUNDAY, 18, 0), False, id="Sunday 18:00"),
    ],
)
def test_the_script_runs_only_inside_its_window(
    when: datetime,
    allowed: bool,
    db: FakeDb,
    loader: FakeLoader,
    repo: Path,
    capsys: pytest.CaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Weekday 15:30 to 18:00 CT or weekend 05:00 to 18:00 CT: never in market
    hours, never while Neon sleeps (18:00 to 05:00). The start is inclusive and
    18:00 is not, the clock is read once, and a refusal does nothing else."""
    reads: list[datetime] = []

    def clock() -> datetime:
        reads.append(when)
        return when

    monkeypatch.setattr(rtf, "_now_ct", clock)

    assert run() == (0 if allowed else 2)

    assert len(reads) == 1
    if allowed:
        assert db.connect_calls  # it got as far as the database
        return
    assert db.connect_calls == []
    assert not (repo / "docs").exists()  # no plan folder either
    err = capsys.readouterr().err
    assert when.strftime("%A %H:%M") in err  # says what it saw
    assert "weekday 15:30-18:00 CT" in err
    assert "weekend day 05:00-18:00 CT" in err


@pytest.mark.parametrize("mode", ["dry run", "apply", "undo"])
def test_the_window_holds_for_a_dry_run_an_apply_and_an_undo(
    mode: str,
    db: FakeDb,
    repo: Path,
    capsys: pytest.CaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = repo / "plan.jsonl"
    path.write_text(json.dumps(GOOD_PLAN_ROW) + "\n")
    argv = {
        "dry run": [],
        "apply": ["--apply", "--plan-file", str(path)],
        "undo": ["--undo-file", str(path)],
    }[mode]
    monkeypatch.setattr(rtf, "_now_ct", lambda: _ct(SATURDAY, 18, 0))

    assert run(*argv) == 2

    assert db.connect_calls == []
    assert db.statements == []
    assert path.read_text() == json.dumps(GOOD_PLAN_ROW) + "\n"
    assert "weekend day 05:00-18:00 CT" in capsys.readouterr().err


def test_the_window_is_checked_before_the_environment(
    db: FakeDb,
    capsys: pytest.CaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("DATABASE_URL")
    monkeypatch.setattr(rtf, "_now_ct", lambda: _ct(MONDAY, 10, 0))

    assert run() == 2

    err = capsys.readouterr().err
    assert "weekday 15:30-18:00 CT" in err
    assert "DATABASE_URL" not in err


def test_the_window_is_checked_after_the_flags(
    db: FakeDb, capsys: pytest.CaptureFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A misused flag is a usage error whatever the time: `--help` and a typo
    answer at any hour. The clock is outside the window, so that a window check run
    first would return the refusal instead of letting argparse exit."""
    monkeypatch.setattr(rtf, "_now_ct", lambda: _ct(SATURDAY, 18, 0))

    with pytest.raises(SystemExit) as exit_info:
        run("--apply")

    assert exit_info.value.code == 2
    err = capsys.readouterr().err
    assert "--apply needs --plan-file" in err  # argparse's message, not the refusal
    assert "refusing to run" not in err


def test_the_clock_is_read_in_chicago_time() -> None:
    now = REAL_NOW_CT()

    assert now.tzinfo is not None
    assert getattr(now.tzinfo, "key", None) == "America/Chicago"
    assert abs((now - datetime.now(CT)).total_seconds()) < 5


# ── no outside host ────────────────────────────────────────────────────


def test_a_test_without_loader_or_blobs_reaches_the_guard_not_the_network(
    db: FakeDb,
    repo: Path,
    capsys: pytest.CaptureFixture,
    caplog: pytest.LogCaptureFixture,
) -> None:
    # First, before anything can call out: the real functions are not in place.
    assert takeit_bundles._list_blob is not REAL_LIST_BLOB
    assert takeit_bundles._fetch_blob is not REAL_FETCH_BLOB
    with pytest.raises(AssertionError, match="outside host"):
        takeit_bundles._list_blob("prefix", "token")
    with pytest.raises(AssertionError, match="outside host"):
        takeit_bundles._fetch_blob("https://example.invalid/x", "token")

    # And the script's own path reaches the guard: the load fails, loudly in the log.
    db.add(LOTTERY, 1, flags=FLAGS_NAMES_CHANGED)

    assert run() == 0

    assert "fails to load 1" in section(capsys.readouterr().out, LOTTERY, "v1")
    assert any("outside host" in r.getMessage() for r in caplog.records)
