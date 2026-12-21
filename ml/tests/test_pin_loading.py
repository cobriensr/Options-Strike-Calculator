"""How pin_analysis reads strike_exposures: streamed, cut per day, read once.

load_strike_data reads SPX rows only, streams the read through a server-side
cursor in chunks and keeps, of each day, only the snapshots
find_nearest_snapshot can return for the times the analyses look up
(SNAPSHOT_TIMES). main() reads each DTE mode
once and lets the combined rows go after section 6. The DB read is the fake in
pin_fixtures, patched in for pandas.read_sql_query; no database is reached.
test_pin_golden.py shows the analyses print, save and plot the same as before.
"""

from __future__ import annotations

import gc
import re
import weakref
from decimal import Decimal
from pathlib import Path
from unittest.mock import MagicMock, patch

import pandas as pd
import pytest
from pin_fixtures import Day, FakeStrikeDb, golden_days, run_main

import pin_analysis
from pin_analysis import (
    SNAPSHOT_TIMES,
    StrikeData,
    StrikeDataByMode,
    find_nearest_snapshot,
    load_strike_data,
    reduce_strike_chunks,
)

#: The date of the golden day with snapshots only before 15:30 UTC.
MORNING_ONLY_DATE = pd.Timestamp("2026-03-12")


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


class TestMainReads:
    @pytest.mark.parametrize("plot", [False, True])
    def test_reads_each_dte_mode_once(self, plot, tmp_path):
        db = FakeStrikeDb(golden_days(), chunk_rows=500)

        run_main(pin_analysis, db, plot=plot, plot_dir=tmp_path)

        assert [read.mode for read in db.calls] == ["0dte", "1dte", "combined"]

    def test_lets_the_combined_rows_go_before_section_7(self, tmp_path):
        """Only section 6 reads the combined mode, the largest of the three."""
        loaded: dict[str, weakref.ref] = {}
        alive_at_section_7: list[bool] = []
        real_load = pin_analysis.load_strike_data
        real_regime = pin_analysis.analyze_dte_regime

        def load(mode):
            data = real_load(mode)
            loaded[mode] = weakref.ref(data.rows)
            return data

        def regime(strike_data):
            gc.collect()
            alive_at_section_7.append(loaded["combined"]() is not None)
            return real_regime(strike_data)

        with (
            patch.object(pin_analysis, "load_strike_data", side_effect=load),
            patch.object(pin_analysis, "analyze_dte_regime", side_effect=regime),
        ):
            run_main(
                pin_analysis, FakeStrikeDb(golden_days()), plot=False, plot_dir=tmp_path
            )

        assert alive_at_section_7 == [False]
