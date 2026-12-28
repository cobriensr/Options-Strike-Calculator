"""How pin_analysis reads strike_exposures: streamed, cut per day, read once.

load_strike_data reads SPX rows only, streams the read through a server-side
cursor in chunks and keeps, of each day, only the snapshots
find_nearest_snapshot can return for the times the analyses look up
(SNAPSHOT_TIMES). main() reads each DTE mode
once and lets the combined rows go after section 6. The DB read is the fake in
pin_fixtures, patched in for pandas.read_sql_query; no database is reached.
test_pin_golden.py shows the analyses print, save and plot the same as before.
main() records each run in the research ledger (study pin-analysis), an
in-memory one here: the run assertions are in TestMainReads and
TestMainRecordsItsRun. A run of main takes two seconds, so the tests that only
read what a clean run did (the reads, the record, the order of the calls, when
the combined rows go, how often each list was iterated) share two runs,
`plain_run` and `plotted_run`; a test that changes what main reads or what it
calls runs its own.
"""

from __future__ import annotations

import datetime as dt
import gc
import re
import sys
import weakref
from dataclasses import dataclass, field
from decimal import Decimal
from pathlib import Path
from unittest.mock import MagicMock, patch

import ledger_fakes
import pandas as pd
import pytest
from pin_fixtures import Day, FakeStrikeDb, golden_days, run_main

import pin_analysis
from pin_analysis import (
    CHECKPOINTS,
    SNAP_CASCADE,
    SNAPSHOT_TIMES,
    StrikeData,
    StrikeDataByMode,
    find_nearest_snapshot,
    load_strike_data,
    reduce_strike_chunks,
)
from research_ledger.ledger import Run

#: The date of the golden day with snapshots only before 10:30 AM CT.
MORNING_ONLY_DATE = pd.Timestamp("2026-03-12")

#: A Central standard-time day (UTC-6) and a daylight-time day (UTC-5).
STANDARD_DAY = "2026-01-14"
DAYLIGHT_DAY = "2026-06-10"


def _load(db: FakeStrikeDb, mode: str = "0dte") -> tuple[StrikeData, MagicMock]:
    """load_strike_data on `db`, with the engine a mock; returns the engine too."""
    engine = MagicMock()
    with (
        patch.object(pin_analysis, "load_env", return_value={"DATABASE_URL": "x"}),
        patch.object(pin_analysis, "make_engine", return_value=engine),
        patch.object(pin_analysis.pd, "read_sql_query", db),
    ):
        return load_strike_data(mode), engine


def _full_read(db: FakeStrikeDb, mode: str) -> pd.DataFrame:
    """Every row of a mode's read, dated as load_strike_data dates them."""
    full = db.mode_frame(mode)
    full["date"] = pd.to_datetime(full["date"])
    full["timestamp"] = pd.to_datetime(full["timestamp"], utc=True)
    return full


class TestStreamedRead:
    def test_reads_through_a_server_side_cursor_in_chunks(self):
        db = FakeStrikeDb(golden_days())

        _, engine = _load(db)

        options = engine.connect.return_value.execution_options
        options.assert_called_once_with(stream_results=True)
        streamed = options.return_value.__enter__.return_value
        [read] = db.calls
        assert read.con is streamed
        assert read.chunksize is not None
        engine.dispose.assert_called_once()

    def test_a_read_dropped_midway_raises_and_closes_the_connection(self):
        db = FakeStrikeDb(golden_days(), chunk_rows=37)

        def dropped(sql, con, **kwargs):
            chunks = db(sql, con, **kwargs)
            yield next(chunks)
            raise ConnectionError("server closed the connection unexpectedly")

        engine = MagicMock()
        with (
            patch.object(pin_analysis, "load_env", return_value={"DATABASE_URL": "x"}),
            patch.object(pin_analysis, "make_engine", return_value=engine),
            patch.object(pin_analysis.pd, "read_sql_query", dropped),
            pytest.raises(ConnectionError, match="server closed"),
        ):
            load_strike_data("0dte")

        streamed = engine.connect.return_value.execution_options.return_value
        streamed.__exit__.assert_called_once()
        engine.dispose.assert_called_once()

    def test_reads_every_number_as_float_in_every_chunk(self):
        """A chunk whose column is all NULL would otherwise come back object."""
        day = Day(
            date=pd.Timestamp("2026-03-02").date(),
            settlement=None,
            day_open=Decimal("5800.00"),
            snapshots={0: ("19:30:00",)},
            null_charm=True,
        )
        db = FakeStrikeDb([day], strikes=(5800.0,), chunk_rows=1)

        rows = _load(db)[0].rows

        for column in (
            "strike",
            "price",
            "call_gamma_oi",
            "call_charm_oi",
            "settlement",
        ):
            assert rows[column].dtype == "float64", column
        assert rows["settlement"].isna().all()
        assert rows["call_charm_oi"].isna().all()

    def test_counts_every_row_the_read_returned(self):
        db = FakeStrikeDb(golden_days(), chunk_rows=37)

        data = _load(db, "combined")[0]

        assert data.n_source_rows == len(db.mode_frame("combined"))
        assert len(data.rows) < data.n_source_rows

    def test_an_empty_read_gives_no_rows_and_the_columns(self):
        db = FakeStrikeDb(golden_days("none"))

        data = _load(db, "1dte")[0]

        assert data.n_source_rows == 0
        assert len(data.rows) == 0
        assert {"date", "timestamp", "settlement"} <= set(data.rows.columns)


class TestSpxOnly:
    @pytest.mark.parametrize("mode", ["0dte", "1dte", "combined"])
    def test_reads_only_spx_rows(self, mode):
        """strike_exposures holds every ticker, and SPXW rows copy the SPX chain."""
        sqls: list[str] = []

        def read(sql, con, **kwargs):
            sqls.append(" ".join(str(sql).split()))
            return iter([])

        with (
            patch.object(pin_analysis, "load_env", return_value={"DATABASE_URL": "x"}),
            patch.object(pin_analysis, "make_engine", return_value=MagicMock()),
            patch.object(pin_analysis.pd, "read_sql_query", read),
        ):
            load_strike_data(mode)

        [sql] = sqls
        where = sql.split(" WHERE ", 1)[1].split(" ORDER BY ", 1)[0]
        assert "se.ticker = 'SPX'" in where.split(" AND "), where


class TestRowsKept:
    @pytest.mark.parametrize("mode", ["0dte", "1dte", "combined"])
    def test_every_lookup_finds_the_snapshot_of_the_full_read(self, mode):
        db = FakeStrikeDb(golden_days(), chunk_rows=37)
        full = _full_read(db, mode)

        kept = _load(db, mode)[0].rows

        assert sorted(kept["date"].unique()) == sorted(full["date"].unique())
        for date in full["date"].unique():
            full_day = full[full["date"] == date]
            kept_day = kept[kept["date"] == date]
            for time in SNAPSHOT_TIMES:
                want = find_nearest_snapshot(full_day, time)
                got = find_nearest_snapshot(kept_day, time)
                if want is None:
                    assert got is None, (date, time)
                    continue
                pd.testing.assert_frame_equal(
                    got.reset_index(drop=True),
                    want[list(kept.columns)].reset_index(drop=True),
                )

    def test_keeps_no_snapshot_that_no_lookup_returns(self):
        db = FakeStrikeDb(golden_days(), chunk_rows=37)
        full = _full_read(db, "0dte")

        kept = _load(db)[0].rows

        for date in full["date"].unique():
            full_day = full[full["date"] == date]
            looked_up = {
                snapshot["timestamp"].iat[0]
                for time in SNAPSHOT_TIMES
                if (snapshot := find_nearest_snapshot(full_day, time)) is not None
            }
            stored = set(kept.loc[kept["date"] == date, "timestamp"])
            assert stored == (looked_up or {full_day["timestamp"].iat[0]}), date

    def test_a_day_no_lookup_reaches_keeps_its_first_snapshot(self):
        db = FakeStrikeDb(golden_days())

        kept = _load(db)[0].rows

        day = kept[kept["date"] == MORNING_ONLY_DATE]
        assert set(day["timestamp"]) == {pd.Timestamp("2026-03-12 14:30", tz="UTC")}
        assert len(day) == len(db.strikes)
        assert all(find_nearest_snapshot(day, t) is None for t in SNAPSHOT_TIMES)

    def test_a_day_split_across_chunks_is_cut_as_one_day(self):
        whole = _load(FakeStrikeDb(golden_days("all")))[0]
        split = _load(FakeStrikeDb(golden_days("all"), chunk_rows=37))[0]

        pd.testing.assert_frame_equal(split.rows, whole.rows)
        assert split.n_source_rows == whole.n_source_rows

    def test_refuses_rows_not_ordered_by_date(self):
        full = _full_read(FakeStrikeDb(golden_days()), "0dte")
        first, second = full["date"].unique()[:2]
        chunks = [
            full[full["date"] == first],
            full[full["date"] == second],
            full[full["date"] == first],
        ]

        with pytest.raises(ValueError, match="not ordered by date"):
            reduce_strike_chunks(chunk.copy() for chunk in chunks)

    def test_dates_out_of_order_inside_one_chunk_are_cut_as_if_ordered(self):
        """Within a chunk groupby gathers a day's rows; only chunks are checked."""
        full = _full_read(FakeStrikeDb(golden_days()), "0dte")
        first, second = full["date"].unique()[:2]
        day_one, day_two = full[full["date"] == first], full[full["date"] == second]
        half = len(day_one) // 2
        shuffled = pd.concat([day_one.iloc[:half], day_two, day_one.iloc[half:]])

        got = reduce_strike_chunks([shuffled.copy()])
        want = reduce_strike_chunks([pd.concat([day_one, day_two])])

        pd.testing.assert_frame_equal(got.rows, want.rows)

    def test_every_lookup_time_in_the_module_is_kept(self):
        """A lookup at a time outside SNAPSHOT_TIMES would find no snapshot."""
        source = Path(pin_analysis.__file__).read_text(encoding="utf-8")

        times = set(re.findall(r"[\"'](\d\d:\d\d)[\"']", source))

        assert times
        assert times <= set(SNAPSHOT_TIMES)


def _instants(day: str, first: str, last: str) -> list[str]:
    """Every 5 minutes from `first` to `last` (UTC "HH:MM") on `day`."""
    stamps = pd.date_range(f"{day} {first}", f"{day} {last}", freq="5min")
    return [f"{stamp:%Y-%m-%d %H:%M}" for stamp in stamps]


def _day_frame(day: str, instants: list[str]) -> pd.DataFrame:
    """One day's rows as the loader gives them: `day` in the date column, and two
    strikes at each UTC instant ("YYYY-MM-DD HH:MM"), in the order given."""
    return pd.DataFrame(
        [
            {
                "date": pd.Timestamp(day),
                "timestamp": pd.Timestamp(instant, tz="UTC"),
                "strike": strike,
            }
            for instant in instants
            for strike in (5800.0, 5810.0)
        ]
    )


def _stamp(snapshot: pd.DataFrame | None) -> str | None:
    """The UTC instant ("YYYY-MM-DD HH:MM") of the one snapshot a lookup
    returned, or None when it found none."""
    if snapshot is None:
        return None
    [stamp] = snapshot["timestamp"].unique()
    return f"{stamp:%Y-%m-%d %H:%M}"


def _cut(frame: pd.DataFrame) -> list[str]:
    """The UTC instants the per-day cut keeps of one day, sorted."""
    kept = reduce_strike_chunks([frame.copy()]).rows
    return sorted({f"{stamp:%Y-%m-%d %H:%M}" for stamp in kept["timestamp"]})


class TestCentralClock:
    """Every lookup time is a Central clock time on the frame's own day."""

    def test_the_checkpoints_and_the_cascade_are_central_times(self):
        """Four checkpoints, the last T-30min: nothing reads the 3:00 PM CT close."""
        assert CHECKPOINTS == {
            "T-4hr (11:00 AM CT)": "11:00",
            "T-2hr (1:00 PM CT)": "13:00",
            "T-1hr (2:00 PM CT)": "14:00",
            "T-30min (2:30 PM CT)": "14:30",
        }
        assert SNAP_CASCADE == ("14:30", "14:00")

    def test_no_lookup_time_is_at_or_after_the_close(self):
        """Every time read is before the 3:00 PM CT close: the cascade and the
        last checkpoint stop at 2:30 PM CT."""
        assert SNAPSHOT_TIMES == ("11:00", "13:00", "14:00", "14:30")
        assert "15:00" not in SNAPSHOT_TIMES

    def test_a_standard_time_day_reads_each_checkpoint_at_its_central_time(self):
        frame = _day_frame(STANDARD_DAY, _instants(STANDARD_DAY, "14:30", "21:05"))

        got = {
            name: _stamp(find_nearest_snapshot(frame, t))
            for name, t in CHECKPOINTS.items()
        }

        assert got == {
            "T-4hr (11:00 AM CT)": "2026-01-14 17:00",
            "T-2hr (1:00 PM CT)": "2026-01-14 19:00",
            "T-1hr (2:00 PM CT)": "2026-01-14 20:00",
            "T-30min (2:30 PM CT)": "2026-01-14 20:30",
        }

    def test_a_standard_time_day_is_cut_to_the_four_checkpoints(self):
        """Each snapshot after 2:30 PM CT (20:30Z), the last 21:05Z (3:05 PM CT),
        is nearest no time the module reads, so the cut lets it go."""
        frame = _day_frame(STANDARD_DAY, _instants(STANDARD_DAY, "14:30", "21:05"))

        assert _cut(frame) == [
            f"2026-01-14 {hhmm}" for hhmm in ("17:00", "19:00", "20:00", "20:30")
        ]

    def test_a_daylight_time_day_reads_the_utc_snapshots_it_always_has(self):
        """The day's snapshots after 2:30 PM CT (19:30Z), the last 20:05Z (3:05 PM
        CT), are not kept."""
        frame = _day_frame(DAYLIGHT_DAY, _instants(DAYLIGHT_DAY, "13:30", "20:05"))

        got = [_stamp(find_nearest_snapshot(frame, t)) for t in CHECKPOINTS.values()]

        assert got == [
            f"2026-06-10 {hhmm}" for hhmm in ("16:00", "18:00", "19:00", "19:30")
        ]
        assert _cut(frame) == got

    def test_a_stray_at_19_30_the_day_before_is_not_the_t_30min_snapshot(self):
        """The stray comes first in the day's rows, as the query orders them, and
        is the same time of day as the real 19:30Z snapshot (2:30 PM CT)."""
        stray = "2026-06-09 19:30"
        frame = _day_frame(
            DAYLIGHT_DAY, [stray, *_instants(DAYLIGHT_DAY, "13:30", "20:05")]
        )

        assert _stamp(find_nearest_snapshot(frame, "14:30")) == "2026-06-10 19:30"
        kept = _cut(frame)
        assert "2026-06-10 19:30" in kept
        assert stray not in kept

    def test_a_stray_at_20_40_the_day_before_is_not_the_t_30min_snapshot(self):
        """In winter 20:40Z is 2:40 PM CT, ten minutes from 2:30 PM CT by the
        clock (a backfilled day's 3:10 PM CT snapshot reaches no time now). The
        day's own 20:30Z snapshot is the T-30min one."""
        stray = "2026-01-13 20:40"
        frame = _day_frame(
            STANDARD_DAY, [stray, *_instants(STANDARD_DAY, "14:30", "21:00")]
        )

        assert _stamp(find_nearest_snapshot(frame, "14:30")) == "2026-01-14 20:30"
        assert stray not in _cut(frame)
        for target in SNAPSHOT_TIMES:
            assert _stamp(find_nearest_snapshot(frame, target)) != stray, target

    def test_a_stray_at_20_40_ahead_of_a_day_ending_at_20_10_is_returned_by_no_lookup(
        self,
    ):
        """The day's own snapshots run every 5 minutes from 14:30Z to 20:10Z. By
        the clock the stray (2:40 PM CT) is 10 minutes from 2:30 PM CT and the
        day's last snapshot (2:10 PM CT) 20 minutes: only its date keeps it out,
        and the day has no snapshot for that lookup."""
        stray = "2026-01-13 20:40"
        frame = _day_frame(
            STANDARD_DAY, [stray, *_instants(STANDARD_DAY, "14:30", "20:10")]
        )

        for target in SNAPSHOT_TIMES:
            assert _stamp(find_nearest_snapshot(frame, target)) != stray, target
        assert find_nearest_snapshot(frame, "14:30") is None
        assert stray not in _cut(frame)

    def test_a_stray_at_19_40_the_day_before_is_not_the_t_30min_snapshot(self):
        """In summer 19:40Z is 2:40 PM CT. A day ending at 2:10 PM CT (19:10Z)
        has no T-30min snapshot, though the stray is 10 minutes from 2:30 PM CT
        by the clock."""
        stray = "2026-06-09 19:40"
        near = _day_frame(
            DAYLIGHT_DAY, [stray, *_instants(DAYLIGHT_DAY, "13:30", "19:35")]
        )
        far = _day_frame(
            DAYLIGHT_DAY, [stray, *_instants(DAYLIGHT_DAY, "13:30", "19:10")]
        )

        assert _stamp(find_nearest_snapshot(near, "14:30")) == "2026-06-10 19:30"
        assert find_nearest_snapshot(far, "14:30") is None

    def test_a_day_no_lookup_reaches_keeps_its_own_first_snapshot_not_a_stray(self):
        morning = ["2026-01-14 14:30", "2026-01-14 15:00", "2026-01-14 15:20"]
        frame = _day_frame(STANDARD_DAY, ["2026-01-13 21:10", *morning])

        assert _cut(frame) == ["2026-01-14 14:30"]

    def test_a_day_of_only_a_stray_still_keeps_one_snapshot(self):
        frame = _day_frame(STANDARD_DAY, ["2026-01-13 21:10"])

        assert _cut(frame) == ["2026-01-13 21:10"]

    def test_a_snapshot_is_its_days_own_by_its_central_date_not_its_utc_date(self):
        """03:00Z on the 14th is 9 PM CT on the 13th; 03:00Z on the 15th is 9 PM
        CT on the 14th."""
        frame = _day_frame(STANDARD_DAY, ["2026-01-14 03:00", "2026-01-15 03:00"])

        assert _cut(frame) == ["2026-01-15 03:00"]

    def test_the_fake_stores_each_snapshot_at_its_market_clock_time(self):
        """The fixture's "19:30:00" is a daylight-time UTC time, 2:30 PM CT: a
        standard-time day's snapshot sits an hour later in UTC."""
        rows = {}
        for date in (dt.date(2026, 3, 2), dt.date(2026, 3, 9)):
            day = Day(date, Decimal("5800"), Decimal("5795"), {0: ("19:30:00",)})
            rows[date] = FakeStrikeDb([day]).mode_frame("0dte")

        assert set(rows[dt.date(2026, 3, 2)]["timestamp"]) == {
            pd.Timestamp("2026-03-02 20:30", tz="UTC")
        }
        assert set(rows[dt.date(2026, 3, 9)]["timestamp"]) == {
            pd.Timestamp("2026-03-09 19:30", tz="UTC")
        }


class TestStrikeDataByMode:
    def test_reads_a_mode_once(self):
        loads = []

        def load(mode):
            loads.append(mode)
            return StrikeData(pd.DataFrame(), 0)

        strike_data = StrikeDataByMode()
        with patch.object(pin_analysis, "load_strike_data", side_effect=load):
            first = strike_data.get("1dte")
            again = strike_data.get("1dte")

        assert loads == ["1dte"]
        assert again is first

    def test_a_released_mode_is_read_again(self):
        loads = []

        def load(mode):
            loads.append(mode)
            return StrikeData(pd.DataFrame(), 0)

        strike_data = StrikeDataByMode()
        with patch.object(pin_analysis, "load_strike_data", side_effect=load):
            strike_data.get("combined")
            strike_data.release("combined")
            strike_data.get("combined")

        assert loads == ["combined", "combined"]


#: The plots main keeps with its run when it saves all three, as a golden day set
#: with 1DTE rows does.
PNGS = {"pin_settlement.png", "pin_time_decay.png", "pin_composite.png"}

#: The candidates the run declares before it scores any (owner decisions D1 and D2,
#: 2026-12-25 and the round-2 and round-3 rulings), in the order the sections take
#: them: section 1's seven predictors at each of four checkpoints; section 3's
#: direction rule; section 4's ten predictors and the snapshot-price baseline they
#: are compared against; section 6's three predictors in each of three DTE modes;
#: section 7's eight compared features, sixteen regime rules and depth-1
#: cross-validated tree; section 8's two baselines and nine concentration
#: thresholds, then its composite. Written out here, not read from the module, so a
#: change to one of its lists shows in this test.
PIN_VARIANTS = [
    {
        "name": f"gravity-{clock.replace(':', '')}-{n}",
        "params": {"checkpoint": checkpoint, "label": label, "column": column},
    }
    for checkpoint, clock in [
        ("T-4hr (11:00 AM CT)", "11:00"),
        ("T-2hr (1:00 PM CT)", "13:00"),
        ("T-1hr (2:00 PM CT)", "14:00"),
        ("T-30min (2:30 PM CT)", "14:30"),
    ]
    for n, (label, column) in enumerate(
        [
            ("Pos γ peak (pin)", "pos_peak_dist"),
            ("Neg γ peak (repel)", "neg_peak_dist"),
            ("Abs γ peak", "abs_peak_dist"),
            ("All-γ centroid", "centroid_dist"),
            ("Pos-γ centroid", "pos_centroid_dist"),
            ("Prox-wt centroid", "prox_centroid_dist"),
            ("Charm-wt centroid", "charm_centroid_dist"),
        ],
        start=1,
    )
]
PIN_VARIANTS += [{"name": "direction-asymmetry", "params": {"checkpoint": "13:00"}}]
PIN_VARIANTS += [
    {"name": f"predictor-{n}", "params": {"label": label, "column": column}}
    for n, (label, column) in enumerate(
        [
            ("Pos γ Peak (pin)", "pp_dist"),
            ("Neg γ Peak (repel)", "np_dist"),
            ("Abs γ Peak", "pg_dist"),
            ("All-γ Centroid", "gc_dist"),
            ("Pos-γ Centroid", "pc_dist"),
            ("Prox-wt Centroid", "prox_dist"),
            ("Charm-wt Centroid", "charm_dist"),
            ("SPXW 0DTE max pain", "spxw_max_pain_dist"),
            ("SPXW 0DTE OI pin", "spxw_oi_pin_dist"),
            ("SPXW 0DTE OI centroid", "spxw_oi_centroid_dist"),
        ],
        start=1,
    )
]
PIN_VARIANTS += [
    {
        "name": "snapshot-price",
        "params": {
            "label": "Snapshot price (baseline)",
            "column": "snapshot_price_dist",
        },
    }
]
PIN_VARIANTS += [
    {
        "name": f"dte-mode-{mode}-{n}",
        "params": {
            "mode": mode,
            "label": mode_label,
            "predictor": predictor,
            "key": key,
        },
    }
    for n, (predictor, key) in enumerate(
        [
            ("Prox-wt centroid", "prox_centroid"),
            ("All-gamma centroid", "gamma_centroid"),
            ("Pos-gamma peak", "pos_peak_strike"),
        ],
        start=1,
    )
    for mode, mode_label in [
        ("0dte", "0 DTE"),
        ("1dte", "1 DTE"),
        ("combined", "Combined"),
    ]
]
PIN_VARIANTS += [
    {"name": f"feature-{n}", "params": {"feature": column}}
    for n, column in enumerate(
        [
            "conc_0dte",
            "conc_1dte",
            "spread_0dte",
            "mag_ratio",
            "peak_disagree",
            "vix",
            "agg_net_gamma",
            "gamma_asymmetry",
        ],
        start=1,
    )
]
PIN_VARIANTS += [
    {"name": f"rule-{n}", "params": {"feature": feature, "op": op, "threshold": cut}}
    for n, (feature, op, cut) in enumerate(
        [
            *(("conc_0dte", "<", cut) for cut in (0.10, 0.15, 0.20, 0.25, 0.30)),
            *(("mag_ratio", ">", cut) for cut in (0.5, 1.0, 2.0, 5.0, 10.0)),
            *(("peak_disagree", ">", cut) for cut in (10, 20, 30, 50, 75)),
            ("net_gamma_sign", "==", "negative"),
        ],
        start=1,
    )
]
PIN_VARIANTS += [
    {
        "name": "cv-tree-depth-1",
        "params": {
            "max_depth": 1,
            "columns": [
                "conc_0dte",
                "conc_1dte",
                "spread_0dte",
                "spread_1dte",
                "mag_ratio",
                "peak_disagree",
                "vix",
                "agg_net_gamma",
                "gamma_asymmetry",
            ],
        },
    },
    {"name": "always-0dte", "params": {}},
    {"name": "always-1dte", "params": {}},
    *(
        {"name": f"conc-threshold={cut:.2f}", "params": {"threshold": cut}}
        for cut in (0.40, 0.50, 0.55, 0.60, 0.65, 0.70, 0.75, 0.80, 0.85)
    ),
    {"name": "composite", "params": {"conc_threshold": 0.40}},
]


#: The lists a section scores and the declaration of the variants reads too: the
#: first six are read once by each, the three after them are read again and again.
LISTS_READ_ONCE_BY_EACH = (
    "REGIME_CONC_CUTOFFS",
    "REGIME_MAG_RATIO_CUTOFFS",
    "REGIME_DISAGREE_CUTOFFS",
    "CONC_SWEEP_THRESHOLDS",
    "REGIME_FEATURES",
    "REGIME_TREE_COLUMNS",
)
LISTS_READ_MANY_TIMES = (
    "GRAVITY_PREDICTORS",
    "DTE_COMPARISON_MODES",
    "DTE_COMPARISON_PREDICTORS",
)


@dataclass
class MainRun:
    """What one run of main left behind, for the tests that only read it.

    `events`, `combined_rows_alive_at_section_7` and the two list-read tallies are
    filled only by a run `_record_main` instruments.
    """

    db: FakeStrikeDb
    result: dict
    declared_all_history: list[str]
    start: dict
    finish: dict
    events: list[str] = field(default_factory=list)
    combined_rows_alive_at_section_7: list[bool] = field(default_factory=list)
    list_reads: dict[str, int] = field(default_factory=dict)
    list_reads_when_declared: list[dict[str, int]] = field(default_factory=list)


def _tallying(values: tuple, tally: dict[str, int], name: str) -> tuple:
    """`values` as a tuple that adds one to `tally[name]` each time it is iterated."""

    class Tallying(tuple):
        def __iter__(self):
            tally[name] += 1
            return super().__iter__()

    return Tallying(values)


def _instrument(patches: pytest.MonkeyPatch, record: MainRun) -> None:
    """Wrap what main calls so that `record` learns, while the real code still runs:
    the order of the observe-all-history call and the three loads; whether the
    combined rows are still alive when section 7 starts; how many times each list a
    section scores is iterated, and how many of those reads the declaration made."""
    real_observe = Run.observe_all_history  # the spy: it runs the real one

    def observe(self):
        record.events.append("observe_all_history")
        real_observe(self)

    patches.setattr(Run, "observe_all_history", observe)

    loaded: dict[str, weakref.ref] = {}
    real_load = pin_analysis.load_strike_data
    real_regime = pin_analysis.analyze_dte_regime

    def load(mode):
        record.events.append(f"load {mode}")
        data = real_load(mode)
        loaded[mode] = weakref.ref(data.rows)
        return data

    def regime(strike_data, **kwargs):
        gc.collect()
        record.combined_rows_alive_at_section_7.append(loaded["combined"]() is not None)
        return real_regime(strike_data, **kwargs)

    patches.setattr(pin_analysis, "load_strike_data", load)
    patches.setattr(pin_analysis, "analyze_dte_regime", regime)

    for name in (*LISTS_READ_ONCE_BY_EACH, *LISTS_READ_MANY_TIMES):
        record.list_reads[name] = 0
        counting = _tallying(getattr(pin_analysis, name), record.list_reads, name)
        patches.setattr(pin_analysis, name, counting)

    real_declare = pin_analysis.declare_variants

    def declare(run):
        real_declare(run)
        record.list_reads_when_declared.append(dict(record.list_reads))

    patches.setattr(pin_analysis, "declare_variants", declare)


def _record_main(plot_dir: Path, *, plot: bool, instrumented: bool) -> MainRun:
    """One run of main on the golden days, with the ledger it recorded in.

    Built once for a module and read by many tests, so each of them does not run the
    whole study. The run is the same one the tests read before they shared it: the
    golden days served in chunks of at most 500 rows, an in-memory ledger of its
    own (`ledger_fakes.own_ledger`) and no secrets in the environment.
    """
    db = FakeStrikeDb(golden_days(), chunk_rows=500)
    with pytest.MonkeyPatch.context() as patches, ledger_fakes.own_ledger() as ledger:
        patches.setattr("research_ledger.redact.secret_values", lambda: {})
        record = MainRun(
            db=db,
            result={},
            declared_all_history=ledger_fakes.spy_on_observe_all_history(patches),
            start={},
            finish={},
        )
        if instrumented:
            _instrument(patches, record)
        record.result = run_main(pin_analysis, db, plot=plot, plot_dir=plot_dir)
        record.start, record.finish = ledger_fakes.the_run(ledger, "pin-analysis")
    return record


@pytest.fixture(scope="module")
def plain_run(tmp_path_factory) -> MainRun:
    """The run without --plot, instrumented, that most tests below read."""
    return _record_main(tmp_path_factory.mktemp("plain"), plot=False, instrumented=True)


@pytest.fixture(scope="module")
def plotted_run(tmp_path_factory) -> MainRun:
    """The run with --plot, which saves the three plots."""
    return _record_main(
        tmp_path_factory.mktemp("plotted"), plot=True, instrumented=False
    )


class TestMainReads:
    @pytest.mark.parametrize("plot", [False, True])
    def test_reads_each_dte_mode_once(self, plot, plain_run, plotted_run):
        run = plotted_run if plot else plain_run

        assert [read.mode for read in run.db.calls] == ["0dte", "1dte", "combined"]
        # The run it is recorded as: one `ok` run that observed no dates, with the
        # 86 candidates it scored, the saved findings as metrics and, with --plot, the
        # three plots.
        assert len(run.declared_all_history) == 1
        start, finish = run.start, run.finish
        assert start["mode"] == "exploratory"
        assert start["params"] == {"plot": plot}
        assert start["seeds"] == [42, 20261223]
        assert start["declared_window"] == {"start": None, "end": None}
        assert finish["status"] == "ok"
        assert finish["error"] is None
        assert finish["observed_window"] is None
        assert finish["variants"] == PIN_VARIANTS
        assert len(PIN_VARIANTS) == 86
        [(_, saved)] = run.result["findings"]
        assert set(finish["metrics"]) == set(saved)
        assert {kept["name"] for kept in finish["attachments"]} == (
            PNGS if plot else set()
        )

    def test_lets_the_combined_rows_go_before_section_7(self, plain_run):
        """Only section 6 reads the combined mode, the largest of the three."""
        assert plain_run.combined_rows_alive_at_section_7 == [False]


class TestMainRecordsItsRun:
    """What the research ledger holds for a run of main, beyond the clean run that
    test_reads_each_dte_mode_once checks."""

    def test_says_it_read_all_history_once_before_its_first_read(self, plain_run):
        """Every load is undated, so the one call comes before the first of them."""
        assert plain_run.events == [
            "observe_all_history",
            "load 0dte",
            "load 1dte",
            "load combined",
        ]

    def test_keeps_only_the_plots_this_run_saved(self, tmp_path, ledger_store):
        """With no 1DTE rows Plot 3 is skipped: a pin_composite.png left in the
        folder by an earlier run is not this run's, and the ledger must not keep it."""
        stale = tmp_path / "pin_composite.png"
        stale.write_bytes(b"left by an earlier run")
        db = FakeStrikeDb(golden_days("none"), chunk_rows=500)

        result = run_main(pin_analysis, db, plot=True, plot_dir=tmp_path)

        assert "Skipped pin_composite.png" in result["stdout"]
        _, finish = ledger_fakes.the_run(ledger_store, "pin-analysis")
        assert {kept["name"] for kept in finish["attachments"]} == {
            "pin_settlement.png",
            "pin_time_decay.png",
        }
        assert stale.read_bytes() == b"left by an earlier run"

    def test_a_run_with_too_few_days_ends_in_an_error(self, tmp_path, ledger_store):
        db = FakeStrikeDb(golden_days()[:2], chunk_rows=500)

        with pytest.raises(SystemExit) as raised:
            run_main(pin_analysis, db, plot=True, plot_dir=tmp_path)

        assert raised.value.code == 1
        _, finish = ledger_fakes.the_run(ledger_store, "pin-analysis")
        assert finish["status"] == "error"
        assert finish["error"] == {"type": "SystemExit", "message": "1"}
        assert finish["metrics"] == {}
        assert finish["attachments"] == []
        assert finish["variants"] == []  # it stopped before it scored any

    def test_every_candidate_is_declared_before_the_first_is_scored(
        self, tmp_path, ledger_store
    ):
        """A section that fails leaves the record naming every candidate the run
        was to score, not only the ones before it."""
        with (
            patch.object(
                pin_analysis,
                "compute_pin_findings",
                side_effect=RuntimeError("the first section broke"),
            ),
            pytest.raises(RuntimeError, match="first section broke"),
        ):
            run_main(
                pin_analysis, FakeStrikeDb(golden_days()), plot=False, plot_dir=tmp_path
            )

        _, finish = ledger_fakes.the_run(ledger_store, "pin-analysis")
        assert finish["status"] == "error"
        assert finish["variants"] == PIN_VARIANTS
        assert finish["metrics"] == {}

    @pytest.mark.parametrize("name", LISTS_READ_ONCE_BY_EACH)
    def test_the_sections_score_the_lists_the_variants_are_declared_from(
        self, name, plain_run
    ):
        """Each list is read twice in a run: by the declaration, and by the loop that
        scores it. A loop that went back to a list of its own would read it once."""
        assert plain_run.list_reads[name] == 2

    @pytest.mark.parametrize(
        ("name", "by_declaration", "by_sections"),
        [  # LISTS_READ_MANY_TIMES, in its order
            # one read for each of the four checkpoints, there and in section 1
            ("GRAVITY_PREDICTORS", 4, 4),
            # one for each of the three predictors there; in section 6 the loop that
            # loads the modes, and the two lists of their keys and labels
            ("DTE_COMPARISON_MODES", 3, 3),
            # one there; in section 6 one for each of the three modes' result lists,
            # one for each of the three modes of the 11 days it scores (33), and
            # the loop of its tables
            ("DTE_COMPARISON_PREDICTORS", 1, 37),
        ],
    )
    def test_the_sections_that_loop_again_and_again_score_the_lists_too(
        self, name, by_declaration, by_sections, plain_run
    ):
        """The lists the declaration and a section read more than once each. For the
        golden day set the declaration reads each `by_declaration` times, then the
        sections `by_sections` times: a site that went back to a list of its own
        reads one time less."""
        [read_by_declaration] = plain_run.list_reads_when_declared

        assert read_by_declaration[name] == by_declaration
        assert plain_run.list_reads[name] - read_by_declaration[name] == by_sections

    def test_section_3_reads_the_checkpoint_its_variant_names(
        self, tmp_path, monkeypatch, ledger_store
    ):
        monkeypatch.setattr(pin_analysis, "DIRECTION_CHECKPOINT", "13:45")
        targets: list[str] = []
        real_lookup = pin_analysis.find_nearest_snapshot

        def lookup(day_data, target):
            targets.append(target)
            return real_lookup(day_data, target)

        monkeypatch.setattr(pin_analysis, "find_nearest_snapshot", lookup)

        run_main(
            pin_analysis, FakeStrikeDb(golden_days()), plot=False, plot_dir=tmp_path
        )

        _, finish = ledger_fakes.the_run(ledger_store, "pin-analysis")
        assert "13:45" in targets
        assert {"name": "direction-asymmetry", "params": {"checkpoint": "13:45"}} in (
            finish["variants"]
        )

    def test_a_read_that_fails_is_recorded_with_its_error(self, tmp_path, ledger_store):
        with (
            patch.object(
                pin_analysis,
                "load_strike_data",
                side_effect=ConnectionError("the database is unreachable"),
            ),
            pytest.raises(ConnectionError, match="unreachable"),
        ):
            run_main(
                pin_analysis, FakeStrikeDb(golden_days()), plot=True, plot_dir=tmp_path
            )

        _, finish = ledger_fakes.the_run(ledger_store, "pin-analysis")
        assert finish["status"] == "error"
        assert finish["error"] == {
            "type": "ConnectionError",
            "message": "the database is unreachable",
        }
        assert finish["metrics"] == {}
        assert finish["attachments"] == []

    def test_plots_that_fail_to_draw_are_recorded_and_attach_nothing(
        self, tmp_path, ledger_store
    ):
        with (
            patch.object(
                pin_analysis, "generate_plots", side_effect=RuntimeError("no display")
            ),
            pytest.raises(RuntimeError, match="no display"),
        ):
            run_main(
                pin_analysis, FakeStrikeDb(golden_days()), plot=True, plot_dir=tmp_path
            )

        _, finish = ledger_fakes.the_run(ledger_store, "pin-analysis")
        assert finish["status"] == "error"
        assert finish["error"] == {"type": "RuntimeError", "message": "no display"}
        assert finish["attachments"] == []

    def test_a_usage_error_records_nothing(self, monkeypatch, capsys, ledger_store):
        monkeypatch.setattr(sys, "argv", ["pin_analysis.py", "--no-such-flag"])

        with pytest.raises(SystemExit) as raised:
            pin_analysis.main()

        assert raised.value.code == 2
        assert "--no-such-flag" in capsys.readouterr().err
        assert ledger_fakes.runs(ledger_store.client, "pin-analysis") == []
