"""The column-level guard: no model input is known only after 10:00 CT.

phase2_early.py and clustering.py decide at 10:00 CT, so every column they
read must hold what was known by then: a value cut at 10:00 CT (a `_10ct`
column), the previous trading day's value (`prev_day_*`), or a column that
cannot move after the open. Three sets of columns must never be a model input:

  - POST_CUT_COLUMNS: data from after 10:00 CT (end-of-day builds, the T3/T4
    checkpoints, the AM-window aggregates, the day's last ladder);
  - RETIRED_COLUMNS: morning values whose source stopped;
  - OUTCOME_COLUMNS: the results and labels the loaders join in.

The tests read the columns each model selects from a frame holding every
column of the three sets, not a copy of its feature lists, so a new list that
pulls a forbidden column in fails here whatever name it goes by. The cluster
profile and the heatmap in save_plots describe a morning cluster, so they must
not read a post-cut or retired column either; they read a frame by name, so a
spy on the frame catches them. Spec:
docs/superpowers/specs/2026-11-26-ml-morning-features-design.md, "ML constants
and the guard".
"""

import inspect
import re
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

import clustering
import phase2_early
from utils import (
    DARK_POOL_10CT_FEATURES,
    DARK_POOL_FEATURES,
    GREEK_10CT_FEATURES,
    GREEK_FEATURES_CORE,
    IV_PCR_FEATURES,
    OUTCOME_COLUMNS,
    PCR_10CT_FEATURES,
    POST_CUT_COLUMNS,
    REALIZED_VOL_PREV_DAY_FEATURES,
    RETIRED_COLUMNS,
    STRIKE_10CT_FEATURES,
    VOL_SURFACE_FEATURES,
    VOL_SURFACE_PREV_DAY_FEATURES,
)

MIGRATIONS = Path(__file__).resolve().parents[2] / "api" / "_lib" / "db-migrations.ts"

MODEL_INPUTS = {
    "phase2_early": phase2_early.INPUT_COLUMNS,
    "clustering": clustering.INPUT_COLUMNS,
}

FORBIDDEN = POST_CUT_COLUMNS | RETIRED_COLUMNS | OUTCOME_COLUMNS

MORNING_GROUPS = (
    PCR_10CT_FEATURES,
    GREEK_10CT_FEATURES,
    STRIKE_10CT_FEATURES,
    DARK_POOL_10CT_FEATURES,
    REALIZED_VOL_PREV_DAY_FEATURES,
    VOL_SURFACE_PREV_DAY_FEATURES,
)

# The one new column that is text, so it is in no numeric group: both models
# read it as their categorical charm pattern.
MORNING_CATEGORICAL = "charm_pattern_10ct"

# The groups each model reads. The guard alone would pass a model that read
# none of them, so this pins the switch: each model reads the morning twin of
# every group it read before. Clustering has no strike or realized-vol group
# today and gains none.
MODEL_MORNING_READS = {
    "phase2_early": (
        PCR_10CT_FEATURES,
        GREEK_10CT_FEATURES,
        STRIKE_10CT_FEATURES,
        DARK_POOL_10CT_FEATURES,
        REALIZED_VOL_PREV_DAY_FEATURES,
        VOL_SURFACE_PREV_DAY_FEATURES,
    ),
    "clustering": (
        PCR_10CT_FEATURES,
        GREEK_10CT_FEATURES,
        DARK_POOL_10CT_FEATURES,
        VOL_SURFACE_PREV_DAY_FEATURES,
    ),
}

# Columns in a morning group that existed before the 23 morning-safe ones and
# are known by 10:00 CT without a `_10ct` twin:
#   - pcr_open (the first PCR reading, bounded to the cut) and pcr_trend_t1_t2
#     (T1 to T2) are morning values;
#   - agg_net_gamma, dte0_net_charm and dte0_charm_pct are read from the day's
#     last greek snapshot, but on every multi-snapshot date that snapshot
#     equals the one at 10:00 CT (values stop moving by 09:15 CT), so they are
#     allowed by name (spec, "Read changes in place").
MORNING_SAFE_BY_NAME = frozenset(
    {
        "pcr_open",
        "pcr_trend_t1_t2",
        "agg_net_gamma",
        "dte0_net_charm",
        "dte0_charm_pct",
    }
)

# The hard-coded families of POST_CUT_COLUMNS that the T3/T4 name pattern does
# not reach: the AM NOPE window (09:30-11:30 ET), the T1-to-T4 GEX slope, and
# the last 0DTE ladder of the day.
NAMED_POST_CUT = (
    "nope_am_mean",
    "nope_am_sign_flips",
    "nope_am_cum_delta",
    "gex_oi_slope",
    "gamma_wall_above_mag",
    "gamma_wall_below_mag",
    "neg_gamma_nearest_mag",
    "gamma_0dte_allexp_agree",
)

# Text columns, with the values a frame gives them. A column not listed here
# gets numbers.
TEXT_VALUES = {
    "charm_pattern": ["all_negative", "all_positive", "mixed"],
    "charm_pattern_10ct": ["all_negative", "all_positive", "mixed"],
    "regime_zone": ["low", "normal", "high"],
    "prev_day_direction": ["up", "down", "flat"],
    "prev_day_range_cat": ["narrow", "average", "wide"],
    "recommended_structure": ["IRON CONDOR", "PUT CREDIT SPREAD"],
    "range_category": ["narrow", "normal", "wide"],
    "settlement_direction": ["up", "down", "flat"],
    "label_confidence": ["HIGH", "MODERATE"],
}


# ── Reading the migrations ──────────────────────────────────────────────────


def _training_features_statements() -> list[str]:
    """Every SQL template in db-migrations.ts that names training_features."""
    text = MIGRATIONS.read_text(encoding="utf-8")
    # An odd count means a stray backtick, which pairs every later template
    # wrongly. Fail loudly rather than read garbage.
    assert text.count("`") % 2 == 0
    return [s for s in re.findall(r"`([^`]*)`", text) if "training_features" in s]


def _checkpoint_columns() -> list[str]:
    """The `*_t3` and `*_t4` columns of training_features, from its migrations."""
    return sorted(
        {
            name
            for statement in _training_features_statements()
            for name in re.findall(r"\b[a-z0-9_]+_t[34]\b", statement)
        }
    )


def _columns_added_by_migration_214() -> set[str]:
    """The 23 columns migration #214 adds, from its ALTER TABLE statement."""
    statements = [s for s in _training_features_statements() if "pcr_max_10ct" in s]
    assert len(statements) == 1
    return set(re.findall(r"ADD COLUMN IF NOT EXISTS\s+(\w+)", statements[0]))


# ── A frame holding every column that matters ───────────────────────────────


def _full_frame(n: int = 40) -> pd.DataFrame:
    """Every forbidden column, every morning column and every model input.

    A model that selects a column outside its INPUT_COLUMNS has it to select.
    `day_open` is in too: it is known at the open, so it is not forbidden, and
    no model reads it.
    """
    rng = np.random.default_rng(11)
    names = dict.fromkeys(
        [
            *FORBIDDEN,
            "day_open",
            *(c for group in MORNING_GROUPS for c in group),
            *phase2_early.INPUT_COLUMNS,
            *clustering.INPUT_COLUMNS,
        ]
    )
    data: dict[str, object] = {
        name: (
            rng.choice(TEXT_VALUES[name], n)
            if name in TEXT_VALUES
            else rng.standard_normal(n)
        )
        for name in names
    }
    return pd.DataFrame(
        data, index=pd.date_range("2026-01-02", periods=n, freq="B", name="date")
    )


# ── The guard ───────────────────────────────────────────────────────────────


@pytest.mark.parametrize("model", MODEL_INPUTS)
def test_no_model_input_is_post_cut_retired_or_outcome(model):
    leaked = sorted(set(MODEL_INPUTS[model]) & FORBIDDEN)

    assert leaked == []


@pytest.mark.parametrize("model", MODEL_INPUTS)
def test_no_model_input_is_listed_twice(model):
    """A column named twice would be selected twice and weigh double."""
    inputs = MODEL_INPUTS[model]

    assert len(inputs) == len(set(inputs))


def test_prepare_features_selects_only_input_columns():
    frame = _full_frame()

    X, numeric_cols, categorical_cols = phase2_early.prepare_features(frame)

    # prepare_features keeps each source column under its own name: the
    # one-hot encoding is a later pipeline step. So an output column's source
    # is itself.
    sources = set(phase2_early.INPUT_COLUMNS)
    assert sorted(set(X.columns) - sources) == []
    assert sorted(set(numeric_cols + categorical_cols) - sources) == []
    # The frame holds every input, so each one is selected: INPUT_COLUMNS is
    # what the model reads, no more.
    assert set(X.columns) == sources


def test_preprocess_selects_only_input_columns():
    frame = _full_frame()

    _, _, df_feat = clustering.preprocess(frame)

    # A numeric column is its own source. A one-hot column is
    # `dummy_prefix(source) + "_" + value`, so it maps to its categorical.
    categoricals = [
        c
        for c in clustering.INPUT_COLUMNS
        if c == clustering.CHARM_PATTERN_COL or c in clustering.CATEGORICAL_FEATURES
    ]
    source_of = {c: c for c in clustering.INPUT_COLUMNS if c not in categoricals}
    for cat_col in categoricals:
        prefix = clustering.dummy_prefix(cat_col) + "_"
        for value in frame[cat_col].unique():
            source_of[f"{prefix}{value}"] = cat_col
    stray = sorted(set(df_feat.columns) - set(source_of))
    assert stray == []
    assert {source_of[c] for c in df_feat.columns} == set(clustering.INPUT_COLUMNS)


@pytest.mark.parametrize("model", MODEL_MORNING_READS)
def test_each_model_reads_the_morning_twin_of_every_group_it_read(model):
    inputs = MODEL_INPUTS[model]

    read = [c for group in MODEL_MORNING_READS[model] for c in group]

    assert [c for c in read if c not in inputs] == []
    assert MORNING_CATEGORICAL in inputs


@pytest.mark.parametrize(
    ("cat_col", "prefix"),
    [
        ("charm_pattern_10ct", "charm_10ct"),
        ("charm_pattern", "charm"),
        ("regime_zone", "regime"),
    ],
)
def test_dummy_prefix_drops_pattern_and_zone(cat_col, prefix):
    assert clustering.dummy_prefix(cat_col) == prefix


# ── The sets cover what they name ───────────────────────────────────────────


def test_post_cut_columns_cover_the_named_families():
    checkpoints = _checkpoint_columns()

    # A parse that found nothing, or only one migration's columns, must not pass.
    assert {"mt_ncp_t3", "nope_t4"} <= set(checkpoints)
    assert sorted(set(checkpoints) - POST_CUT_COLUMNS) == []
    assert sorted(set(NAMED_POST_CUT) - POST_CUT_COLUMNS) == []


def test_every_old_end_of_day_group_member_is_classified():
    """A column of the old groups is post-cut, retired, or morning-safe by name."""
    old = [
        *DARK_POOL_FEATURES,
        *VOL_SURFACE_FEATURES,
        *IV_PCR_FEATURES,
        *GREEK_FEATURES_CORE,
    ]

    unclassified = [
        c
        for c in old
        if c not in POST_CUT_COLUMNS | RETIRED_COLUMNS | MORNING_SAFE_BY_NAME
    ]

    assert unclassified == []
    assert MORNING_SAFE_BY_NAME.isdisjoint(FORBIDDEN)


def test_the_morning_groups_hold_exactly_the_columns_migration_214_added():
    added = _columns_added_by_migration_214()

    morning = {c for group in MORNING_GROUPS for c in group} | {MORNING_CATEGORICAL}

    assert len(added) == 23
    assert morning - MORNING_SAFE_BY_NAME == added


def test_every_new_morning_column_has_its_end_of_day_twin_in_post_cut():
    for column in _columns_added_by_migration_214():
        twin = column.removesuffix("_10ct").removeprefix("prev_day_")
        assert twin in POST_CUT_COLUMNS, f"{column}: twin {twin} is not post-cut"


def test_outcome_columns_cover_what_the_loaders_join_in():
    """A column a loader adds that no list names is a forbidden one in waiting."""
    joined: set[str] = set()
    for loader in (phase2_early.load_phase2_data, clustering.load_data_clustering):
        for _, column, alias in re.findall(
            r"\b([ol])\.(\w+)(?:\s+AS\s+(\w+))?", inspect.getsource(loader)
        ):
            if column != "date":  # the join key, not a selected column
                joined.add(alias or column)

    assert {"settlement", "label_confidence"} <= joined
    # day_open is known at the open, so it is the one joined column a model may
    # read.
    assert sorted(joined - OUTCOME_COLUMNS - {"day_open"}) == []


# ── The cluster profile and heatmap reads ───────────────────────────────────


class _SpyLoc:
    """Wraps a frame's `.loc`, recording the keys it is indexed with."""

    def __init__(self, loc):
        self._loc = loc

    def __getitem__(self, key):
        _ColumnSpy.keys_read.append(key)
        return self._loc[key]

    def __setitem__(self, key, value):
        self._loc[key] = value


class _ColumnSpy(pd.DataFrame):
    """A DataFrame that records every key given to `[]`, `.get` and `.loc`.

    `_constructor` returns the subclass, so the spy survives `df.copy()` (both
    functions under test start with one), a boolean mask and
    `groupby(...)[columns]`. A plain subclass loses the spy at the copy, and the
    test would pass on code that reads a forbidden column. All instances append
    to one class-level list, so a frame the code derives records into it too.
    """

    keys_read: list[object] = []

    @property
    def _constructor(self):
        return _ColumnSpy

    def __getitem__(self, key):
        _ColumnSpy.keys_read.append(key)
        return super().__getitem__(key)

    def get(self, key, default=None):
        _ColumnSpy.keys_read.append(key)
        return super().get(key, default)

    @property
    def loc(self):
        return _SpyLoc(super().loc)


def _names_in(key: object) -> list[str]:
    """The column names in one recorded key.

    A key is a name, a list of names (`df[cols]`, `groupby(...)[cols]`), or a
    tuple of keys (a `.loc` row and column pair). A read hidden inside a list
    must be seen, so lists are flattened. A boolean mask or a slice names no
    column.
    """
    if isinstance(key, str):
        return [key]
    if isinstance(key, list | tuple | pd.Index):
        return [name for part in key for name in _names_in(part)]
    return []


def _describe(frame: pd.DataFrame, labels: np.ndarray) -> None:
    clustering.characterize_clusters(frame, labels, 2, "K-Means")


def _plot(frame: pd.DataFrame, labels: np.ndarray) -> None:
    X_pca = np.random.default_rng(3).standard_normal((len(frame), 2))
    clustering.save_plots(X_pca, labels, 2, frame, lambda path: None)


@pytest.mark.parametrize(
    ("run", "morning_reads"),
    [
        (
            _describe,
            {
                "vix",
                "dp_total_premium_10ct",
                "dp_support_resistance_ratio_10ct",
                "charm_pattern_10ct",
            },
        ),
        (_plot, {"vix", "charm_slope_10ct", "dp_support_resistance_ratio_10ct"}),
    ],
    ids=["characterize_clusters", "save_plots_heatmap"],
)
def test_cluster_reads_touch_no_post_cut_column(
    run, morning_reads, monkeypatch, tmp_path
):
    monkeypatch.setattr(clustering, "ML_ROOT", tmp_path)  # save_plots writes here
    monkeypatch.setattr(_ColumnSpy, "keys_read", [])
    frame = _ColumnSpy(_full_frame(12))
    labels = np.array([0] * 6 + [1] * 6)

    run(frame, labels)

    read = {name for key in _ColumnSpy.keys_read for name in _names_in(key)}
    assert sorted(read & (POST_CUT_COLUMNS | RETIRED_COLUMNS)) == []
    # The spy saw the reads it must: the morning twins, and a plain `vix`. A
    # spy lost at the copy would see none of them and let a forbidden read pass.
    assert sorted(morning_reads - read) == []
