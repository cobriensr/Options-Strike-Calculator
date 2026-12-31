"""Tests for market_calendar: the trade window the all-copies-silent alert runs in (Task 7),
and the futures feed window the reconnect storm alert runs in.

``in_trade_window`` says when option trades must be flowing: a trading day, from
09:31 ET up to one minute before the close (16:00 ET, 13:00 on an early-close
day). ``feed_window_start`` says when the futures session around an instant opened,
or that no futures feed is expected. The holiday data is a copy of
``src/data/marketHours.ts``, and the parity test below reads that file, so an edit to
one calendar without the other fails here.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from types import MappingProxyType
from zoneinfo import ZoneInfo

import pytest

import futures_front_month
import market_calendar
from market_calendar import (
    EARLY_CLOSE_DATES,
    MARKET_CLOSED_DATES,
    feed_window_start,
    in_trade_window,
    session_bounds,
)

_ET = ZoneInfo("America/New_York")
_CT = ZoneInfo("America/Chicago")
# uw-stream/tests/test_market_calendar.py -> the repo root is two levels up.
_MARKET_HOURS_TS = Path(__file__).resolve().parents[2] / "src" / "data" / "marketHours.ts"


def _et(year: int, month: int, day: int, hour: int, minute: int, second: int = 0) -> datetime:
    """An Eastern wall-clock time, as the UTC instant the caller passes in."""
    return datetime(year, month, day, hour, minute, second, tzinfo=_ET).astimezone(UTC)


# --- the window ------------------------------------------------------------------


class TestOrdinaryDay:
    """Friday 2026-11-13: a full trading day, closing at 16:00 ET."""

    @pytest.mark.parametrize(
        ("hour", "minute", "second", "expected"),
        [
            (9, 30, 59, False),  # the minute after the open lets trading start
            (9, 31, 0, True),
            (12, 0, 0, True),
            (15, 58, 59, True),
            (15, 59, 0, False),  # the minute before the close is left out
            (16, 0, 0, False),
            (16, 10, 0, False),
            (3, 0, 0, False),
        ],
    )
    def test_the_window_edges(self, hour, minute, second, expected):
        assert in_trade_window(_et(2026, 11, 13, hour, minute, second)) is expected


class TestEarlyCloseDay:
    """Friday 2026-11-27, the day after Thanksgiving: the close is 13:00 ET."""

    @pytest.mark.parametrize(
        ("hour", "minute", "second", "expected"),
        [
            (9, 30, 59, False),
            (9, 31, 0, True),
            (12, 58, 59, True),
            (12, 59, 0, False),
            (13, 0, 0, False),
            (15, 0, 0, False),  # an ordinary day's afternoon is outside on a half day
        ],
    )
    def test_the_window_closes_an_hour_before_one_pm(self, hour, minute, second, expected):
        assert in_trade_window(_et(2026, 11, 27, hour, minute, second)) is expected


class TestNoTradingDay:
    def test_a_holiday_is_outside_the_window(self):
        assert in_trade_window(_et(2026, 11, 26, 10, 0)) is False  # Thanksgiving

    def test_an_observed_holiday_on_a_weekday_is_outside_the_window(self):
        # July 4, 2026 is a Saturday; the closure falls on Friday the 3rd.
        assert in_trade_window(_et(2026, 7, 3, 10, 0)) is False

    @pytest.mark.parametrize("day", [14, 15])  # Saturday, Sunday
    def test_a_weekend_is_outside_the_window(self, day):
        assert in_trade_window(_et(2026, 11, day, 10, 0)) is False

    def test_a_date_in_both_lists_counts_as_closed(self, monkeypatch):
        # As ``isHalfDay`` treats it in TS: a holiday, never a half day.
        monkeypatch.setattr(
            market_calendar, "EARLY_CLOSE_DATES", {**EARLY_CLOSE_DATES, "2026-11-26": 13}
        )

        assert "2026-11-26" in MARKET_CLOSED_DATES
        assert in_trade_window(_et(2026, 11, 26, 10, 0)) is False


class TestDaylightSaving:
    """The offset is Eastern's for that date, so the same wall-clock edge is a different UTC instant."""

    @pytest.mark.parametrize(
        ("utc", "expected"),
        [
            # 2026-03-09, the Monday after the spring-forward: EDT, UTC-4.
            (datetime(2026, 3, 9, 13, 30, 59, tzinfo=UTC), False),
            (datetime(2026, 3, 9, 13, 31, 0, tzinfo=UTC), True),
            (datetime(2026, 3, 9, 19, 58, 59, tzinfo=UTC), True),
            (datetime(2026, 3, 9, 19, 59, 0, tzinfo=UTC), False),
            # 2026-11-02, the Monday after the fall-back: EST, UTC-5.
            (datetime(2026, 11, 2, 14, 30, 59, tzinfo=UTC), False),
            (datetime(2026, 11, 2, 14, 31, 0, tzinfo=UTC), True),
            (datetime(2026, 11, 2, 20, 58, 59, tzinfo=UTC), True),
            (datetime(2026, 11, 2, 20, 59, 0, tzinfo=UTC), False),
        ],
    )
    def test_the_edges_follow_the_offset_in_force(self, utc, expected):
        assert in_trade_window(utc) is expected


# --- the session bounds ------------------------------------------------------------


def test_session_bounds_full_day():
    # Friday 2026-12-11, EST (UTC-5): 09:30 ET is 14:30Z and 16:00 ET is 21:00Z.
    assert session_bounds(date(2026, 12, 11)) == (
        datetime(2026, 12, 11, 14, 30, tzinfo=UTC),
        datetime(2026, 12, 11, 21, 0, tzinfo=UTC),
    )


def test_session_bounds_early_close():
    # Christmas Eve 2026 closes at 13:00 ET, which is 18:00Z; the open is unchanged.
    assert session_bounds(date(2026, 12, 24)) == (
        datetime(2026, 12, 24, 14, 30, tzinfo=UTC),
        datetime(2026, 12, 24, 18, 0, tzinfo=UTC),
    )


@pytest.mark.parametrize(
    "day",
    [
        pytest.param(date(2026, 12, 25), id="holiday"),
        pytest.param(date(2026, 12, 12), id="saturday"),
        pytest.param(date(2026, 12, 13), id="sunday"),
        pytest.param(date(2026, 7, 3), id="observed-holiday-on-a-friday"),
    ],
)
def test_session_bounds_holiday_and_weekend_none(day):
    assert session_bounds(day) is None


@pytest.mark.parametrize(
    ("day", "open_utc", "close_utc"),
    [
        # 2026-03-09, the Monday after the spring-forward: EDT, UTC-4.
        (
            date(2026, 3, 9),
            datetime(2026, 3, 9, 13, 30, tzinfo=UTC),
            datetime(2026, 3, 9, 20, 0, tzinfo=UTC),
        ),
        # 2026-11-02, the Monday after the fall-back: EST, UTC-5.
        (
            date(2026, 11, 2),
            datetime(2026, 11, 2, 14, 30, tzinfo=UTC),
            datetime(2026, 11, 2, 21, 0, tzinfo=UTC),
        ),
        # 2026-11-27, Black Friday: EST, and a 13:00 ET close.
        (
            date(2026, 11, 27),
            datetime(2026, 11, 27, 14, 30, tzinfo=UTC),
            datetime(2026, 11, 27, 18, 0, tzinfo=UTC),
        ),
    ],
)
def test_session_bounds_follow_the_offset_in_force_on_that_date(day, open_utc, close_utc):
    assert session_bounds(day) == (open_utc, close_utc)


def test_session_bounds_are_utc_aware():
    bounds = session_bounds(date(2026, 12, 11))

    assert bounds is not None
    for instant in bounds:
        assert instant.utcoffset() == timedelta(0)


def test_session_bounds_agree_with_the_trade_window():
    """The trade window sits inside the bounds: one minute after the open to one before the close."""
    for day in (date(2026, 12, 11), date(2026, 12, 24), date(2026, 3, 9)):
        bounds = session_bounds(day)
        assert bounds is not None
        open_utc, close_utc = bounds

        assert in_trade_window(open_utc) is False
        assert in_trade_window(open_utc + timedelta(minutes=1)) is True
        assert in_trade_window(close_utc - timedelta(minutes=2)) is True
        assert in_trade_window(close_utc - timedelta(minutes=1)) is False


@pytest.mark.parametrize(
    "day",
    [
        pytest.param(date(2026, 12, 12), id="saturday"),
        pytest.param(date(2026, 12, 13), id="sunday"),
        pytest.param(date(2026, 12, 25), id="holiday"),
        pytest.param(date(2026, 7, 3), id="observed-holiday-on-a-friday"),
        pytest.param(date(2026, 11, 26), id="in-both-lists"),
    ],
)
def test_the_trade_window_is_shut_all_day_where_session_bounds_is_none(day, monkeypatch):
    # Thanksgiving is given an early close it never had, so it sits in both lists.
    monkeypatch.setattr(
        market_calendar, "EARLY_CLOSE_DATES", {**EARLY_CLOSE_DATES, "2026-11-26": 13}
    )

    assert session_bounds(day) is None
    for hour in range(24):
        for minute in (0, 30):
            assert in_trade_window(_et(day.year, day.month, day.day, hour, minute)) is False


@pytest.mark.parametrize(
    "value",
    [
        pytest.param(datetime(2026, 12, 25, 10, 0), id="naive"),
        pytest.param(datetime(2026, 12, 25, 10, 0, tzinfo=UTC), id="aware"),
    ],
)
def test_session_bounds_rejects_a_datetime(value):
    # A datetime is a date, but its ISO form is a timestamp that misses the holiday
    # lookup: without the guard, Christmas would get bounds.
    with pytest.raises(TypeError, match="datetime"):
        session_bounds(value)


def test_session_bounds_read_the_early_close_table(monkeypatch):
    # The close hour comes from EARLY_CLOSE_DATES, not a second copy of it.
    monkeypatch.setattr(
        market_calendar, "EARLY_CLOSE_DATES", {**EARLY_CLOSE_DATES, "2026-12-11": 12}
    )

    assert session_bounds(date(2026, 12, 11)) == (
        datetime(2026, 12, 11, 14, 30, tzinfo=UTC),
        datetime(2026, 12, 11, 17, 0, tzinfo=UTC),
    )


def test_session_bounds_a_date_in_both_lists_counts_as_closed(monkeypatch):
    # As ``isHalfDay`` and ``in_trade_window`` treat it: a holiday, never a half day.
    monkeypatch.setattr(
        market_calendar, "EARLY_CLOSE_DATES", {**EARLY_CLOSE_DATES, "2026-11-26": 13}
    )

    assert "2026-11-26" in MARKET_CLOSED_DATES
    assert session_bounds(date(2026, 11, 26)) is None


# --- the futures feed window -------------------------------------------------------


def _ct(year: int, month: int, day: int, hour: int, minute: int = 0, second: int = 0) -> datetime:
    """A Chicago wall-clock time, as the UTC instant the caller passes in."""
    return datetime(year, month, day, hour, minute, second, tzinfo=_CT).astimezone(UTC)


@pytest.mark.parametrize(
    "now",
    [
        pytest.param(_ct(2026, 12, 26, 12, 0), id="saturday"),
        pytest.param(_ct(2027, 1, 3, 12, 0), id="sunday-noon"),
        pytest.param(_ct(2026, 12, 29, 16, 30), id="the-daily-break"),
        pytest.param(_ct(2026, 12, 31, 20, 0), id="the-evening-before-a-closed-trade-date"),
        pytest.param(_ct(2027, 1, 8, 16, 30), id="friday-after-the-close"),
        pytest.param(_ct(2027, 1, 8, 17, 30), id="friday-evening"),
        pytest.param(_ct(2026, 12, 24, 14, 0), id="half-day-afternoon"),
        pytest.param(_ct(2027, 3, 14, 16, 30), id="dst-sunday-before-the-open"),
    ],
)
def test_no_feed_is_expected(now):
    assert feed_window_start(now) is None


@pytest.mark.parametrize(
    ("now", "opened"),
    [
        pytest.param(_ct(2027, 1, 3, 17, 30), _ct(2027, 1, 3, 17, 0), id="sunday-after-the-open"),
        pytest.param(_ct(2026, 12, 29, 10, 0), _ct(2026, 12, 28, 17, 0), id="tuesday-morning"),
        # 17:00 CDT is 22:00Z. Clocks went forward at 02:00 that morning.
        pytest.param(
            _ct(2027, 3, 14, 17, 30),
            datetime(2027, 3, 14, 22, 0, tzinfo=UTC),
            id="dst-sunday-after-the-open",
        ),
        # The edges: the open is inside, the close is not.
        pytest.param(_ct(2026, 12, 29, 17, 0), _ct(2026, 12, 29, 17, 0), id="at-the-open"),
        pytest.param(_ct(2026, 12, 29, 15, 59, 59), _ct(2026, 12, 28, 17, 0), id="before-close"),
        pytest.param(_ct(2026, 12, 24, 12, 14, 59), _ct(2026, 12, 23, 17, 0), id="before-halt"),
    ],
)
def test_the_feed_window_opened_at(now, opened):
    start = feed_window_start(now)

    assert start == opened
    assert start.utcoffset() == timedelta(0)


@pytest.mark.parametrize(
    "now",
    [
        pytest.param(_ct(2026, 12, 29, 16, 0), id="at-the-close"),
        pytest.param(_ct(2026, 12, 24, 12, 15), id="at-the-half-day-halt"),
        pytest.param(_ct(2027, 1, 3, 16, 59, 59), id="before-the-sunday-open"),
    ],
)
def test_the_feed_window_is_shut_at_its_edges(now):
    assert feed_window_start(now) is None


def test_feed_window_start_rejects_a_naive_datetime():
    # A naive value would be read as the machine's local time.
    with pytest.raises(ValueError, match="timezone-aware"):
        feed_window_start(datetime(2026, 12, 29, 10, 0))


def test_the_trade_date_agrees_with_the_front_month_rule():
    """``_trade_date`` is a second copy of ``futures_front_month.trade_date``: this module
    is standard library only and cannot import it."""
    spans = [
        (datetime(2026, 12, 20, tzinfo=UTC), datetime(2027, 1, 11, tzinfo=UTC)),
        # The whole Chicago day of the spring-forward.
        (datetime(2027, 3, 14, tzinfo=UTC), datetime(2027, 3, 16, tzinfo=UTC)),
    ]
    checked = 0
    for start, end in spans:
        instant = start
        while instant < end:
            expected = futures_front_month.trade_date(instant)
            assert market_calendar._trade_date(instant) == expected, instant
            instant += timedelta(hours=1)
            checked += 1

    assert checked == (22 + 2) * 24


# --- the data ----------------------------------------------------------------------


class TestTheData:
    def test_every_date_is_a_real_iso_date(self):
        for text in [*MARKET_CLOSED_DATES, *EARLY_CLOSE_DATES]:
            assert date.fromisoformat(text).isoformat() == text

    def test_the_collections_are_the_shapes_the_spec_names(self):
        assert isinstance(MARKET_CLOSED_DATES, frozenset)
        assert all(isinstance(hour, int) for hour in EARLY_CLOSE_DATES.values())

    def test_an_early_close_is_a_weekday_that_is_not_also_a_closure(self):
        for text in EARLY_CLOSE_DATES:
            assert date.fromisoformat(text).weekday() < 5, text
            assert text not in MARKET_CLOSED_DATES, text


# --- parity with src/data/marketHours.ts ---------------------------------------------

_DATE = r"(\d{4}-\d{2}-\d{2})"
# A line comment or a block comment, whichever starts first.
_COMMENT = re.compile(r"//[^\n]*|/\*.*?\*/", re.DOTALL)


def _block(source: str, name: str, constructor: str) -> str:
    """The text between ``new Map([`` / ``new Set([`` and its closing ``]);`` for ``export const name``.

    The closing bracket is the first one at the start of a line, so the ``],`` that
    ends each Map entry does not stop it. Comments are removed: they name dates too
    ("2027-12-31"), and contain apostrophes ("New Year's"). A spread (``...OTHER``)
    pulls entries in from somewhere the extraction cannot see, so it fails.
    """
    match = re.search(
        rf"export const {name}\b[^=]*=\s*new {constructor}\(\[(.*?)^\]\);",
        source,
        re.DOTALL | re.MULTILINE,
    )
    assert match, f"{name} not found in marketHours.ts: the parity extraction needs updating"
    block = _COMMENT.sub("", match.group(1))
    assert "..." not in block, (
        f"{name} has a spread entry: the parity extraction cannot see what it adds"
    )
    return block


def _assert_every_date_was_read(name: str, block: str, read: Iterable[str]) -> None:
    """Fail if the block holds a date the entry patterns did not read.

    An entry in a shape the patterns do not know (a backtick string, a named
    constant for the hour, a fractional hour, a closing bracket that is not at the
    start of a line and runs the block into the next one) would otherwise be
    skipped, and the two calendars could differ with the test still green.
    """
    unread = set(re.findall(_DATE, block)) - set(read)
    assert not unread, (
        f"{name}: dates written in a shape the parity extraction does not read: "
        f"{sorted(unread)}. Update the extraction in test_market_calendar.py"
    )


def ts_closed_dates(source: str) -> frozenset[str]:
    block = _block(source, "MARKET_CLOSED_DATES", "Set")
    read = frozenset(re.findall(rf"['\"]{_DATE}['\"]", block))
    _assert_every_date_was_read("MARKET_CLOSED_DATES", block, read)
    return read


def ts_early_close_dates(source: str) -> dict[str, int]:
    block = _block(source, "EARLY_CLOSE_DATES", "Map")
    pairs = re.findall(rf"\[\s*['\"]{_DATE}['\"]\s*,\s*(\d+)\s*,?\s*\]", block)
    read = {day: int(hour) for day, hour in pairs}
    _assert_every_date_was_read("EARLY_CLOSE_DATES", block, read)
    return read


def check_closed_dates(source: str, python: frozenset[str]) -> None:
    """Fail unless the TypeScript closure set equals ``python``."""
    extracted = ts_closed_dates(source)
    assert extracted == python, (
        f"only in TS: {sorted(extracted - python)}; only in Python: {sorted(python - extracted)}"
    )


def check_early_close_dates(source: str, python: Mapping[str, int]) -> None:
    """Fail unless the TypeScript early-close map equals ``python``."""
    extracted = ts_early_close_dates(source)
    assert extracted == dict(python), (
        f"only in TS: {sorted(extracted.items() - python.items())}; "
        f"only in Python: {sorted(python.items() - extracted.items())}"
    )


def read_typescript_calendar(path: Path) -> str:
    """The calendar's source. A missing file fails the test: drift must not hide behind a skip."""
    assert path.is_file(), (
        f"{path} is missing: the parity test must read the TypeScript calendar "
        "(the uw-stream CI job checks out the whole repo)"
    )
    return path.read_text(encoding="utf-8")


class TestParityWithTheTypeScriptCalendar:
    """Fails, rather than skips, when the TypeScript file is missing or the two differ."""

    def test_the_closed_dates_equal_the_typescript_set(self):
        source = read_typescript_calendar(_MARKET_HOURS_TS)

        assert len(ts_closed_dates(source)) > 20, "the extraction found too few dates"
        check_closed_dates(source, MARKET_CLOSED_DATES)

    def test_the_early_close_dates_equal_the_typescript_map(self):
        source = read_typescript_calendar(_MARKET_HOURS_TS)

        assert len(ts_early_close_dates(source)) > 3, "the extraction found too few dates"
        check_early_close_dates(source, EARLY_CLOSE_DATES)

    def test_a_missing_file_fails_the_test_instead_of_skipping_it(self):
        with pytest.raises(AssertionError, match="is missing"):
            read_typescript_calendar(_MARKET_HOURS_TS.with_name("nope.ts"))


class TestTheExtraction:
    """The extraction ignores what is not data: comments with dates and apostrophes."""

    _SOURCE = """
export const EARLY_CLOSE_DATES: ReadonlyMap<string, number> = new Map([
  // 2025
  ['2025-07-03', 13], // Day before July 4th (Thursday)
  // NOTE: 2026-07-03 is NOT a half-day. It's a closure.
  // ['2026-07-03', 13], was here before it became a closure
  ["2026-11-27", 12], // Black Friday
]);

export const MARKET_CLOSED_DATES: ReadonlySet<string> = new Set([
  '2026-01-01', // New Year's Day
  // 2027: NYSE does not observe 2028-01-01 on 2027-12-31.
  // '2026-07-04', // taken out
  '2027-01-01',
]);
"""

    def test_the_map_yields_its_entries_only(self):
        assert ts_early_close_dates(self._SOURCE) == {"2025-07-03": 13, "2026-11-27": 12}

    def test_the_set_yields_its_entries_only(self):
        assert ts_closed_dates(self._SOURCE) == {"2026-01-01", "2027-01-01"}

    def test_a_collection_that_is_not_there_fails_loudly(self):
        with pytest.raises(AssertionError, match="EARLY_CLOSE_DATES not found"):
            ts_early_close_dates("export const SOMETHING_ELSE = new Set([]);")


class TestAnEntryInAnotherShapeFailsTheParity:
    """An entry the extraction cannot read must fail the test, never be dropped.

    Each shape is added to a TypeScript source whose Python copy lacks it. The old
    extraction skipped entries it did not recognise, so the two still "matched".
    """

    _BASE = TestTheExtraction._SOURCE
    _PYTHON_CLOSED = frozenset({"2026-01-01", "2027-01-01"})
    _PYTHON_EARLY = MappingProxyType({"2025-07-03": 13, "2026-11-27": 12})
    _MAP_ANCHOR = '  ["2026-11-27", 12], // Black Friday\n'
    _SET_ANCHOR = "  '2027-01-01',\n"

    @pytest.mark.parametrize(
        "entry",
        [
            pytest.param("  ['2029-11-23', EARLY_CLOSE_HOUR_ET],\n", id="a-named-constant"),
            pytest.param("  [`2029-11-23`, 13],\n", id="backticks"),
            pytest.param("  ['2029-11-23', 13 /* 1 PM */],\n", id="a-block-comment"),
            pytest.param("  [\n    '2029-11-23',\n    13,\n  ],\n", id="multi-line-trailing-comma"),
            pytest.param("  ['2029-11-23', 13.5],\n", id="a-fractional-hour"),
            pytest.param("  ...EXTRA_EARLY_CLOSES,\n", id="a-spread"),
        ],
    )
    def test_a_map_entry(self, entry):
        source = self._BASE.replace(self._MAP_ANCHOR, self._MAP_ANCHOR + entry)
        assert source != self._BASE

        with pytest.raises(AssertionError):
            check_early_close_dates(source, self._PYTHON_EARLY)

    @pytest.mark.parametrize(
        "entry",
        [
            pytest.param("  `2029-01-01`,\n", id="backticks"),
            pytest.param("  '2029-01-01' /* x */,\n", id="a-block-comment"),
            pytest.param("  ...CLOSED_2029,\n", id="a-spread"),
            pytest.param("  EARLY_2029 ?? '2029-01-01',\n", id="an-expression"),
        ],
    )
    def test_a_set_entry(self, entry):
        source = self._BASE.replace(self._SET_ANCHOR, self._SET_ANCHOR + entry)
        assert source != self._BASE

        with pytest.raises(AssertionError):
            check_closed_dates(source, self._PYTHON_CLOSED)

    def test_a_closing_bracket_that_is_indented_runs_the_block_into_the_next(self):
        source = self._BASE.replace(
            '  ["2026-11-27", 12], // Black Friday\n]);',
            '  ["2026-11-27", 12], // Black Friday\n  ]);',
        )
        assert source != self._BASE

        with pytest.raises(AssertionError):
            check_early_close_dates(source, self._PYTHON_EARLY)

    @pytest.mark.parametrize(
        ("entry", "python_hour"),
        [
            pytest.param("  ['2029-11-23', 13 /* 1 PM */],\n", 13, id="a-block-comment"),
            pytest.param("  [\n    '2029-11-23',\n    13,\n  ],\n", 13, id="trailing-comma"),
            pytest.param('  ["2029-11-23", 13],\n', 13, id="double-quotes"),
        ],
    )
    def test_shapes_it_reads_are_still_accepted_when_the_python_copy_matches(
        self, entry, python_hour
    ):
        source = self._BASE.replace(self._MAP_ANCHOR, self._MAP_ANCHOR + entry)

        check_early_close_dates(source, {**self._PYTHON_EARLY, "2029-11-23": python_hour})

    def test_a_block_comment_around_a_whole_entry_is_not_an_entry(self):
        source = self._BASE.replace(
            self._SET_ANCHOR, self._SET_ANCHOR + "  /* '2029-01-01',\n     '2029-01-02', */\n"
        )

        check_closed_dates(source, self._PYTHON_CLOSED)
