"""Tests for the rules that compare a stored-values session with the table's own past, and for
the two named rules. All data is made up.

A session joins the healthy list when it is 10 sessions old, and the comparing rules need 5 on
it, so their first session is the one of index 14.
"""

from __future__ import annotations

from collections.abc import Callable, Container, Sequence
from dataclasses import replace
from datetime import date
from functools import partial
from typing import get_args

import pytest

from calendar_nyse import EARLY_CLOSE_DATES, trading_days
from stored_values_accepted import Accept, Exemptions
from stored_values_figures import ColumnFigures, PairDay, SessionFigures
from stored_values_judge import (
    SLOW_RULES,
    WHOLE,
    Finding,
    Rule,
    TableHistory,
    judge_pairs,
    judge_ratio,
)
from stored_values_tables import TABLES, Table
from tests._stored_values import (
    ADDED,
    FEED,
    FIRES,
    col,
    day,
    empty_col,
    flag_col,
    judge_all,
    marked,
    names,
    night,
    one_column,
    rows,
    zero_col,
)

PLAIN = Table("made_up_one_row", "daily", day="date")
DAILY = Table("made_up_daily", "daily", day="date", group=("ticker",))
FUTURES = Table("made_up_futures", "feed", cut="cme", ts="ts", group=("ticker",))
EVENTS = Table("made_up_events", "events", ts="ts", group=("ticker",))
MANY = Table("made_up_many", "feed", ts="ts", group=("ticker",), must=("SPX",))
ETF = "index is a multiple of its ETF"
PAIRS = "input without output"


def of(i: int, group: str, column: str, figures: ColumnFigures, **changes) -> SessionFigures:
    """Session `i` of one group with one column; the group holds the column's rows."""
    held = rows(i, **{"rows": figures.rows} | changes)
    return night(i, groups={group: held}, columns={(group, column): figures})


def priced(i: int, figures: ColumnFigures) -> SessionFigures:
    """Session `i` of the one healthy group, its column as given."""
    return night(i, columns={("AAA", "price"): figures})


def accept(
    table: Table, rule: str, *, group: str | None = None, column: str | None = None
) -> Exemptions:
    return Exemptions(accepts=(Accept(table.name, column, group, rule, "made up", ADDED),))


def after_healthy(
    table: Table,
    bad: Callable[[int], SessionFigures],
    *,
    healthy: Callable[[int], SessionFigures] = night,
    count: int = 20,
    times: int = 1,
    history: TableHistory | None = None,
    exemptions: Exemptions | None = None,
) -> list[list[Finding]]:
    """`count` healthy sessions, which raise nothing, then `times` made by `bad`: theirs."""
    nights = [healthy(i) for i in range(count)] + [bad(i) for i in range(count, count + times)]
    got = judge_all(table, nights, history, exemptions)
    assert got[:count] == [[]] * count
    return got[count:]


def one_row(
    i: int,
    *,
    columns: Sequence[str] = ("spx", "vix", "atr"),
    zero: Container[str] = (),
    session: date | None = None,
) -> SessionFigures:
    """A one-row-a-day table: every column's value moves from day to day."""

    def held(value: float) -> ColumnFigures:
        return ColumnFigures(
            rows=1, empty=0, zero=int(value == 0), low=value, high=value, total=value, size=value
        )

    values = {
        name: 0.0 if name in zero else 20.0 * (n + 1) + i % 7 for n, name in enumerate(columns)
    }
    return SessionFigures(
        session or day(i),
        {"": rows(i, rows=1, moments=0, first_min=None, last_min=None)},
        {("", name): held(value) for name, value in values.items()},
    )


def futures(i: int, *, row_count: int = 1380, last_min: int | None = None) -> SessionFigures:
    """A session of one future: rows through the 23 hours."""
    last = 1379 - i % 3 if last_min is None else last_min
    group = rows(i, rows=row_count, moments=row_count, first_min=i % 2, last_min=last)
    column = col(i, rows=row_count, moments=row_count)
    return night(i, groups={"ES": group}, columns={("ES", "price"): column})


# ---------------------------------------------------------------------------
# Each long-lived bug
# ---------------------------------------------------------------------------

# A case is a history of 40 healthy sessions with the bug from the 41st, ending on the first
# session the rule can fire. The two `dead column` bugs have no healthy past.

LADDERS = replace(TABLES["strike_exposures"], must=())
PANELS = ("gamma", "charm", "vanna")


def bug_run(
    table: Table,
    healthy: Callable[[int], SessionFigures],
    broken: Callable[[int], SessionFigures],
    sessions: int = 41,
) -> list[list[Finding]]:
    nights = [healthy(i) if i < 40 else broken(i) for i in range(sessions)]
    return judge_all(table, nights)


def sized(i: int) -> float:
    """A healthy average size, which moves by a tenth from day to day."""
    return 1.25 + 0.125 * (i % 3 - 1)


def ladders(
    i: int,
    *,
    column: str = "call_gamma_oi",
    zero: int = 30,
    zero_moments: int = 0,
    size: float = 1.25,
    wrong_day: int = 0,
) -> SessionFigures:
    """A session of 78 strike ladders of 60 rows."""
    figures = col(i, rows=4680, moments=78, zero=zero, zero_moments=zero_moments, size=size)
    return of(i, "SPX 0dte", column, figures, moments=78, wrong_day=wrong_day)


def multiple_of_the_etf() -> list[list[Finding]]:
    """The index candles were the ETF's prices times a fixed number: one ratio all day."""
    return [
        judge_ratio(
            {"SPX": (390, 4 if i < 40 else 390), "NDX": (390, 3 if i < 40 else 390)}, day(i)
        ).findings
        for i in range(41)
    ]


def lottery_never_fires() -> list[list[Finding]]:
    """SPXW trades every day; from the 41st session the Lottery Finder never fires on it."""
    both = frozenset({"SPY", "SPXW"})
    days = [PairDay(day(i), both, both if i < 40 else frozenset({"SPY"}), both) for i in range(60)]
    return [judge_pairs(days[max(0, i - 19) : i + 1]).findings for i in range(60)]


def preopen_poll() -> list[list[Finding]]:
    """One ladder polled before the open stored the prior session's book."""
    return bug_run(LADDERS, ladders, partial(ladders, wrong_day=60))


def flow_ratio_before_the_open() -> list[list[Finding]]:
    def session(i: int, outside: int = 0) -> SessionFigures:
        return of(i, "", "ratio", col(i), outside=outside)

    return bug_run(TABLES["flow_ratio_monitor"], session, partial(session, outside=2))


def etf_tide_zeros() -> list[list[Finding]]:
    def bad(i: int) -> SessionFigures:
        return of(i, "spy_etf_tide", "ncp", replace(zero_col(i), zero_moments=390))

    table = replace(TABLES["flow_data"], must=())
    return bug_run(table, lambda i: of(i, "spy_etf_tide", "ncp", col(i)), bad)


def empty_ladder() -> list[list[Finding]]:
    """One snapshot at the open was all zeros: 1 ladder of 78."""
    return bug_run(LADDERS, ladders, partial(ladders, zero=90, zero_moments=1))


def writerless_table() -> list[list[Finding]]:
    return bug_run(
        Table("iv_monitor", "feed", ts="ts"),
        lambda i: of(i, "", "iv", col(i)),
        lambda i: night(i, groups={}, columns={}),
    )


def stale_futures() -> list[list[Finding]]:
    def quoted(i: int, low: float, high: float) -> SessionFigures:
        figures = col(
            i,
            rows=276,
            moments=276,
            zero=0,
            negative=0,
            zero_moments=0,
            low=low,
            high=high,
            total=(low + high) * 138,
            size=(low + high) / 2,
        )
        return of(i, "ES", "price", figures, moments=276, first_min=5, last_min=1375)

    return bug_run(
        replace(TABLES["futures_snapshots"], must=()),
        lambda i: quoted(i, 6000.0 + i, 6040.0 + i),
        lambda i: quoted(i, 6001.0 + i, 6001.0 + i),
    )


def tick_never_negative() -> list[list[Finding]]:
    return bug_run(
        replace(TABLES["market_internals"], must=()),
        lambda i: of(i, "$TICK", "low", col(i, negative=380)),
        lambda i: of(i, "$TICK", "low", col(i, negative=0, low=1.5)),
        sessions=45,
    )


def breadth_zeros() -> list[list[Finding]]:
    return bug_run(
        replace(TABLES["market_internals"], must=()),
        lambda i: of(i, "$ADD", "close", col(i)),
        lambda i: of(i, "$ADD", "close", replace(zero_col(i), zero_moments=390)),
    )


def spxw_spot_never_filled() -> list[list[Finding]]:
    column = ColumnFigures(rows=6, empty=6)
    nights = [of(i, "SPXW", "underlying_price_at_spike", column) for i in range(10)]
    return judge_all(TABLES["silent_boom_alerts"], nights)


def sweep_flag_never_set() -> list[list[Finding]]:
    nights = [
        night(
            i,
            groups={"other": rows(i, rows=200)},
            columns={("other", "is_sweep"): flag_col(i, False, 200)},
            booleans=frozenset({"is_sweep"}),
        )
        for i in range(10)
    ]
    return judge_all(TABLES["lottery_finder_fires"], nights)


def emptied(table: str, column: str) -> list[list[Finding]]:
    """A nearly full column of a fire table, empty from the 41st session."""
    return bug_run(
        TABLES[table],
        lambda i: of(i, "other", column, col(i, rows=200, moments=200, empty=4)),
        lambda i: of(i, "other", column, ColumnFigures(rows=200, empty=200, moments=200)),
    )


def next_day_save() -> list[list[Finding]]:
    def session(i: int, wrong_day: int = 0) -> SessionFigures:
        figures = col(i, rows=5, moments=5, zero=0, negative=0)
        return of(i, "session", "vix", figures, wrong_day=wrong_day)

    return bug_run(TABLES["market_snapshots"], session, partial(session, wrong_day=1))


def charm_units() -> list[list[Finding]]:
    """A source change stored charm a quarter of its size. The real factor isn't on file."""

    def session(i: int, charm: float = 1.0) -> SessionFigures:
        columns = {(panel, "value"): col(i, size=sized(i)) for panel in PANELS}
        columns["charm", "value"] = col(
            i,
            low=-2.5 * charm,
            high=4.5 * charm,
            total=(500.0 + i) * charm,
            size=sized(i) * charm,
        )
        return night(i, groups={panel: rows(i) for panel in PANELS}, columns=columns)

    return bug_run(TABLES["periscope_snapshots"], session, partial(session, charm=0.25))


def vanna_units() -> list[list[Finding]]:
    """The smallest of the real changes: 4 times."""

    def session(i: int, factor: float = 1.0) -> SessionFigures:
        return ladders(i, column="call_vanna", size=sized(i) * factor)

    return bug_run(LADDERS, session, partial(session, factor=4.0))


@pytest.mark.parametrize(
    ("bug", "expected"),
    [
        pytest.param(
            multiple_of_the_etf,
            [("NDX", "close", ETF), ("SPX", "close", ETF)],
            id="index candles stored as multiples of ETF prices",
        ),
        pytest.param(
            lottery_never_fires,
            [("SPXW", "", PAIRS)],
            id="Lottery Finder never fires on index chains",
        ),
        pytest.param(
            preopen_poll,
            [("SPX 0dte", "", "wrong day")],
            id="pre-open strike polls stored the prior session's book",
        ),
        pytest.param(
            flow_ratio_before_the_open,
            [("", "", "outside its window")],
            id="flow ratio stored pre-open rows",
        ),
        pytest.param(etf_tide_zeros, [("spy_etf_tide", "ncp", "zero")], id="ETF tide as zeros"),
        pytest.param(
            empty_ladder,
            [("SPX 0dte", "call_gamma_oi", "zero")],
            id="all-zero strike ladders stored as data",
        ),
        pytest.param(writerless_table, [(WHOLE, "", "no rows")], id="iv_monitor had no writer"),
        pytest.param(stale_futures, [("ES", "price", "frozen")], id="stale futures snapshots"),
        pytest.param(
            tick_never_negative,
            [("$TICK", "low", "never negative")],
            id="TICK had no negative values",
        ),
        pytest.param(breadth_zeros, [("$ADD", "close", "zero")], id="breadth stored as zero"),
        pytest.param(
            spxw_spot_never_filled,
            [("SPXW", "underlying_price_at_spike", "dead column")],
            id="SPXW alert rows had an empty spot",
        ),
        pytest.param(
            sweep_flag_never_set,
            [("other", "is_sweep", "dead column")],
            id="the sweep flag was never set",
        ),
        pytest.param(
            partial(emptied, "lottery_finder_fires", "range_pos_at_trigger"),
            [("other", "range_pos_at_trigger", "empty")],
            id="range position empty on fires",
        ),
        pytest.param(
            partial(emptied, "lottery_finder_fires", "peak_ceiling_pct"),
            [("other", "peak_ceiling_pct", "empty")],
            id="fire outcomes empty",
        ),
        pytest.param(
            next_day_save,
            [("session", "", "wrong day")],
            id="next-day saves filed under the day before",
        ),
        pytest.param(charm_units, [("charm", "value", "size")], id="charm changed units"),
        pytest.param(vanna_units, [("SPX 0dte", "call_vanna", "size")], id="vanna changed units"),
        pytest.param(
            partial(emptied, "silent_boom_alerts", "gex_at_spike"),
            [("other", "gex_at_spike", "empty")],
            id="alert enrichment stored as empty",
        ),
    ],
)
def test_each_long_lived_bug_is_caught(
    bug: Callable[[], list[list[Finding]]], expected: list[tuple[str, str, str]]
) -> None:
    got = bug()

    assert got[:-1] == [[]] * (len(got) - 1)
    assert names(got[-1]) == expected


# ---------------------------------------------------------------------------
# What stays quiet
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("table", "session"),
    [
        pytest.param(FEED, night, id="a feed"),
        pytest.param(PLAIN, one_row, id="a one-row-a-day table"),
        pytest.param(FUTURES, futures, id="a futures feed"),
    ],
)
def test_forty_healthy_sessions_raise_nothing(
    table: Table, session: Callable[[int], SessionFigures]
) -> None:
    assert judge_all(table, [session(i) for i in range(40)]) == [[]] * 40


def test_three_hundred_healthy_one_row_sessions_raise_nothing() -> None:
    open_days = trading_days(date(2026, 1, 2), date(2027, 6, 30))
    days = [found for found in open_days if found.isoformat() not in EARLY_CLOSE_DATES][:300]

    got = judge_all(PLAIN, [one_row(i, session=found) for i, found in enumerate(days)])

    assert got == [[]] * 300


EARLY = date(2026, 11, 27)  # the day after Thanksgiving, closed at 13:00 ET


def early_close_nights(
    healthy: Callable[[int], SessionFigures], last: Callable[[int], SessionFigures]
) -> list[SessionFigures]:
    """The sessions from October to the early close, the last of them made by `last`."""
    days = trading_days(date(2026, 10, 1), EARLY)
    made = [healthy(i) for i in range(len(days) - 1)] + [last(len(days) - 1)]
    return [replace(found, session=session) for found, session in zip(made, days, strict=True)]


def half_day(i: int, *, row_count: int = 210, last_min: int = 779, **column) -> SessionFigures:
    """A cash session that ends at 13:00 ET: three hours sooner."""
    group = rows(i, rows=row_count, moments=row_count, last_min=last_min)
    figures = col(i, **{"rows": row_count, "moments": row_count} | column)
    return night(i, groups={"AAA": group}, columns={("AAA", "price"): figures})


def test_an_early_close_on_a_cash_feed_is_quiet() -> None:
    got = judge_all(FEED, early_close_nights(night, half_day))

    assert got == [[]] * len(got)


@pytest.mark.parametrize(
    ("row_count", "raised"), [pytest.param(105, [], id="half"), pytest.param(104, ["few rows"])]
)
def test_on_an_early_close_the_usual_rows_shrink_with_the_session(
    row_count: int, raised: list[str]
) -> None:
    """390 rows usually, so 210 expected in the short session, and under half of that is few."""
    got = judge_all(FEED, early_close_nights(night, partial(half_day, row_count=row_count)))

    assert names(got[-1]) == [("AAA", "", rule) for rule in raised]
    assert [finding.note for finding in got[-1]] == ["104 rows (usually 390)"] * len(raised)


@pytest.mark.parametrize(
    ("last_min", "raised"),
    [pytest.param(749, [], id="30 min"), pytest.param(748, ["stopped early"], id="31 min")],
)
def test_on_an_early_close_the_last_row_is_expected_three_hours_sooner(
    last_min: int, raised: list[str]
) -> None:
    def healthy(i: int) -> SessionFigures:
        return night(i, groups={"AAA": rows(i, last_min=959)})

    got = judge_all(FEED, early_close_nights(healthy, partial(half_day, last_min=last_min)))

    assert names(got[-1]) == [("AAA", "", rule) for rule in raised]
    assert [finding.note for finding in got[-1]] == ["last row 31 min earlier than usual"] * len(
        raised
    )


@pytest.mark.parametrize(
    ("last", "raised"),
    [
        pytest.param(date(2026, 11, 27), [], id="an early close"),
        pytest.param(date(2026, 11, 25), ["few rows", "stopped early"], id="a normal day"),
    ],
)
def test_futures_skip_the_count_and_time_rules_on_an_early_close(
    last: date, raised: list[str]
) -> None:
    days = trading_days(date(2026, 10, 1), last)
    nights = [futures(i) for i in range(len(days) - 1)]
    nights.append(futures(len(days) - 1, row_count=500, last_min=500))
    nights = [replace(found, session=session) for found, session in zip(nights, days, strict=True)]

    got = judge_all(FUTURES, nights)

    assert got[:-1] == [[]] * (len(got) - 1)
    assert names(got[-1]) == [("ES", "", rule) for rule in raised]


def test_size_is_not_judged_on_an_early_close() -> None:
    six_times = partial(half_day, low=-15.0, high=27.0, size=7.5)

    got = judge_all(FEED, early_close_nights(night, six_times))

    assert got[-1] == []


TICKERS = ("SPX", *(f"T{n:02d}" for n in range(86)))  # 87 of them


def many(
    i: int,
    *,
    present: Sequence[str] = TICKERS,
    big: Container[str] = (),
    little: Container[str] = (),
    noon: Container[str] = (),
) -> SessionFigures:
    """A session of `present` tickers: `big` at 6 times its size, `little` at a sixth, `noon`
    with its last row at noon ET."""

    def size(ticker: str) -> float:
        return 1.25 * (6 if ticker in big else 1) / (6 if ticker in little else 1)

    return night(
        i,
        groups={t: rows(i, last_min=720 if t in noon else 959 - i % 3) for t in present},
        columns={(t, "price"): col(i, size=size(t)) for t in present},
    )


def test_one_ticker_outside_must_may_be_six_times_its_size() -> None:
    [got] = after_healthy(MANY, partial(many, big={"T07"}), healthy=many)

    assert got == []


@pytest.mark.parametrize(
    ("changes", "found"),
    [
        pytest.param({"big": {"SPX"}}, ("SPX", "price", "size"), id="six times its size"),
        pytest.param({"noon": {"SPX"}}, ("SPX", "", "stopped early"), id="its last row at noon"),
    ],
)
def test_a_named_group_is_judged_alone(changes: dict, found: tuple) -> None:
    [got] = after_healthy(MANY, partial(many, **changes), healthy=many)

    assert names(got) == [found]


def mostly_absent(i: int) -> SessionFigures:
    """All 87 tickers every third session, 40 of them on the others: none of the rest is
    there often enough for `gone`."""
    return many(i, present=TICKERS if i % 3 == 0 else TICKERS[1:41])


@pytest.mark.parametrize(("moved", "found"), [(20, 20), (19, 0)])
def test_half_of_the_groups_present_is_enough(moved: int, found: int) -> None:
    tonight = partial(many, present=TICKERS[1:41], big=set(TICKERS[1 : moved + 1]))

    [got] = after_healthy(replace(MANY, must=()), tonight, healthy=mostly_absent)

    assert [finding.rule for finding in got] == ["size"] * found


@pytest.mark.parametrize("empty_for", [7, 9])
def test_a_column_that_starts_empty_and_is_then_filled_raises_nothing(empty_for: int) -> None:
    nights = one_column(lambda i: empty_col(i) if i < empty_for else col(i), 50)

    assert judge_all(FEED, nights) == [[]] * 50


@pytest.mark.parametrize(("session", "raised"), [(30, ["copied"]), (31, [])])
def test_a_copy_counts_only_against_the_trading_day_before(session: int, raised: list) -> None:
    nights = [night(i) for i in range(30)] + [priced(session, col(29))]

    got = judge_all(FEED, nights)

    assert got[:30] == [[]] * 30
    assert names(got[30]) == [("AAA", "price", rule) for rule in raised]


def moments_of(i: int, per_moment: int, zero_moments: int) -> SessionFigures:
    """78 moments of `per_moment` rows, `zero_moments` of them all zero."""
    count = 78 * per_moment
    figures = col(
        i, rows=count, moments=78, zero=3 + zero_moments * per_moment, zero_moments=zero_moments
    )
    return of(i, "AAA", "price", figures, moments=78)


@pytest.mark.parametrize(
    ("per_moment", "healthy_had_one", "raised"),
    [
        pytest.param(60, False, True, id="1 of 78 ladders"),
        pytest.param(60, True, False, id="a healthy session had one too"),
        pytest.param(10, False, True, id="10 rows a moment"),
        pytest.param(9, False, False, id="9 rows a moment"),
    ],
)
def test_one_all_zero_moment(per_moment: int, healthy_had_one: bool, raised: bool) -> None:
    def healthy(i: int) -> SessionFigures:
        return moments_of(i, per_moment, int(healthy_had_one and i == 3))

    [got] = after_healthy(
        FEED, partial(moments_of, per_moment=per_moment, zero_moments=1), healthy=healthy
    )

    assert names(got) == ([("AAA", "price", "zero")] if raised else [])
    assert [finding.note for finding in got] == (
        ["zero on every row at 1 of 78 moments"] if raised else []
    )


# ---------------------------------------------------------------------------
# Over many sessions
# ---------------------------------------------------------------------------


def six_times(i: int) -> ColumnFigures:
    return col(i, low=-15.0, high=27.0, total=(500.0 + i) * 6, size=7.5)


@pytest.mark.parametrize(
    ("bad", "rule"),
    [
        pytest.param(zero_col, "zero", id="all zero"),
        pytest.param(six_times, "size", id="six times its size"),
    ],
)
def test_a_column_broken_from_day_41_is_still_a_finding_on_day_70(
    bad: Callable[[int], ColumnFigures], rule: str
) -> None:
    history = TableHistory()
    nights = one_column(lambda i: col(i) if i < 40 else bad(i), 70)

    got = judge_all(FEED, nights, history)

    assert [names(found) for found in got] == [[]] * 40 + [[("AAA", "price", rule)]] * 30
    assert history.columns["AAA", "price"].healthy[-1].session == day(39)


def test_a_column_dead_for_25_sessions_closes_the_day_it_is_fixed() -> None:
    got = judge_all(FEED, one_column(lambda i: empty_col(i) if 40 <= i < 65 else col(i), 66))

    assert names(got[64]) == [("AAA", "price", "empty")]
    assert got[65] == []


def test_a_column_that_breaks_again_two_sessions_later_is_found_again() -> None:
    bad = [40, 41, 42, 43, 44, 47]

    got = judge_all(FEED, one_column(lambda i: zero_col(i) if i in bad else col(i), 48))

    assert [i for i, found in enumerate(got) if found] == bad


def test_a_one_row_column_that_turns_zero_is_found_on_the_third_bad_day() -> None:
    history = TableHistory()

    got = after_healthy(
        PLAIN, partial(one_row, zero=("vix",)), healthy=one_row, count=30, times=3, history=history
    )

    assert got[:2] == [[], []]
    assert names(got[2]) == [("", "vix", "zero")]
    assert got[2][0].note == "all zero (usually 0% zero) for 3 sessions"
    assert marked(history)["", "vix"] == [30, 31, 32]
    assert marked(history)["", "spx"] == []


# ---------------------------------------------------------------------------
# copied, in a small group
# ---------------------------------------------------------------------------


def slow(i: int) -> ColumnFigures:
    """A one-row column that holds each value for two days: it does not normally change."""
    value = 5.0 + i // 2 % 5
    return ColumnFigures(rows=1, empty=0, low=value, high=value, total=value, size=value)


def repeated(
    columns: Sequence[str] = ("spx", "vix", "atr"),
    *,
    with_slow: bool = False,
    session: int = 30,
    changes: dict[str, ColumnFigures] | None = None,
) -> list[SessionFigures]:
    """30 sessions of a one-row table, then one that stores session 29 again."""

    def made(i: int) -> SessionFigures:
        found = one_row(i, columns=columns)
        if not with_slow:
            return found
        return replace(found, columns=found.columns | {("", "slow"): slow(i)})

    again = replace(made(29), session=day(session))
    held = again.columns | {("", name): figures for name, figures in (changes or {}).items()}
    return [made(i) for i in range(30)] + [replace(again, columns=held)]


NOTHING = ColumnFigures(rows=1, empty=1)


@pytest.mark.parametrize(
    ("nights", "count"),
    [
        pytest.param(repeated(), 3, id="three columns that change all repeat"),
        pytest.param(repeated(("spx", "vix")), None, id="only two"),
        pytest.param(repeated(("spx", "vix", "atr", "gap")), 4, id="four"),
        pytest.param(
            repeated(changes={"atr": slow(3)}), None, id="one of the three has another value"
        ),
        pytest.param(repeated(with_slow=True), 3, id="one that rarely changes is left out"),
        pytest.param(
            repeated(("spx", "vix"), with_slow=True), None, id="two, and one that rarely changes"
        ),
        pytest.param(
            repeated(("spx", "vix", "atr", "gap"), changes={"gap": NOTHING}),
            None,
            id="a value on one side only is a difference",
        ),
        pytest.param(repeated(session=31), None, id="not the trading day before"),
    ],
)
def test_a_one_row_group_that_repeats_the_day_before(
    nights: list[SessionFigures], count: int | None
) -> None:
    got = judge_all(PLAIN, nights)

    assert got[:30] == [[]] * 30
    assert [(finding.group, finding.column, finding.rule, finding.note) for finding in got[30]] == (
        []
        if count is None
        else [("", "", "copied", f"same as the session before ({count} columns)")]
    )


def test_a_column_with_no_value_on_either_side_is_left_out_of_copied() -> None:
    """`gap` is filled for 29 sessions, then empty on the last two."""
    columns = ("spx", "vix", "atr", "gap")
    nights = repeated(columns, changes={"gap": NOTHING})
    nights[29] = replace(nights[29], columns=nights[29].columns | {("", "gap"): NOTHING})

    got = judge_all(PLAIN, nights)

    assert names(got[30]) == [("", "", "copied")]
    assert got[30][0].note == "same as the session before (3 columns)"


def test_copied_in_a_small_group_flags_the_group_and_its_columns() -> None:
    history = TableHistory()

    judge_all(PLAIN, repeated(), history)

    assert marked(history) == {
        ("", ""): [30],
        ("", "spx"): [30],
        ("", "vix"): [30],
        ("", "atr"): [30],
        (WHOLE, ""): [],
    }


def two_tickers(i: int, *, es_repeats: int | None = None) -> SessionFigures:
    """Two one-row groups of three columns. ES holds session `es_repeats`'s values if given."""
    held = {"ES": one_row(i if es_repeats is None else es_repeats), "NQ": one_row(i)}
    return SessionFigures(
        day(i),
        {ticker: found.groups[""] for ticker, found in held.items()},
        {
            (ticker, name): figures
            for ticker, found in held.items()
            for (_, name), figures in found.columns.items()
        },
    )


def test_copied_in_a_small_group_is_judged_for_each_group_on_its_own() -> None:
    nights = [two_tickers(i) for i in range(30)] + [two_tickers(30, es_repeats=29)]

    got = judge_all(DAILY, nights)

    assert got[:30] == [[]] * 30
    assert names(got[30]) == [("ES", "", "copied")]
    assert got[30][0].note == "same as the session before (3 columns)"


def test_an_accepted_copied_of_a_small_group_is_not_reported() -> None:
    history = TableHistory()

    got = judge_all(PLAIN, repeated(), history, accept(PLAIN, "copied"))

    assert got[30] == []
    assert not any(marked(history).values())


# ---------------------------------------------------------------------------
# The healthy list
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("count", "raised"),
    [pytest.param(13, [], id="4 healthy"), pytest.param(14, ["few rows"], id="5 healthy")],
)
def test_a_comparing_rule_waits_for_five_healthy_sessions(count: int, raised: list) -> None:
    def bad(i: int) -> SessionFigures:
        return night(i, groups={"AAA": rows(i, rows=100)})

    [got] = after_healthy(FEED, bad, count=count)

    assert names(got) == [("AAA", "", rule) for rule in raised]


@pytest.mark.parametrize(
    ("absent", "raised"),
    [
        pytest.param(7, [], id="4 healthy sessions with rows"),
        pytest.param(6, ["few rows", "started late"], id="5 healthy sessions with rows"),
    ],
)
def test_the_group_rules_count_only_sessions_with_rows(absent: int, raised: list) -> None:
    """BBB has no rows in sessions 1 to `absent`, so the 11 healthy ones hold fewer with rows."""

    def healthy(i: int) -> SessionFigures:
        groups = {"AAA": rows(i), "BBB": rows(i)}
        if 1 <= i <= absent:
            del groups["BBB"]
        return night(i, groups=groups)

    def bad(i: int) -> SessionFigures:
        return night(i, groups={"AAA": rows(i), "BBB": rows(i, rows=100, first_min=700)})

    [got] = after_healthy(FEED, bad, healthy=healthy)

    assert names(got) == [("BBB", "", rule) for rule in raised]


@pytest.mark.parametrize(
    ("zeroed", "raised"),
    [pytest.param(7, [], id="4 usable sizes"), pytest.param(6, ["size"], id="5 usable sizes")],
)
def test_size_counts_only_the_sessions_that_have_one(zeroed: int, raised: list) -> None:
    """The first `zeroed` of the 11 healthy sessions are all zero."""

    def healthy(i: int) -> SessionFigures:
        return priced(i, zero_col(i) if i < zeroed else col(i))

    [got] = after_healthy(FEED, lambda i: priced(i, six_times(i)), healthy=healthy)

    assert names(got) == [("AAA", "price", rule) for rule in raised]


@pytest.mark.parametrize(
    ("row_count", "raised"),
    [pytest.param(9, [], id="small: 9"), pytest.param(10, ["empty"], id="not small: 10")],
)
def test_a_column_is_small_under_ten_rows_at_the_median(row_count: int, raised: list) -> None:
    """A small column needs the rule to hold three sessions running."""

    def healthy(i: int) -> SessionFigures:
        return priced(i, col(i, rows=row_count, moments=row_count, zero=0))

    def bad(i: int) -> SessionFigures:
        return priced(i, ColumnFigures(rows=row_count, empty=row_count))

    [got] = after_healthy(FEED, bad, healthy=healthy)

    assert names(got) == [("AAA", "price", rule) for rule in raised]


# ---------------------------------------------------------------------------
# gone, silent
# ---------------------------------------------------------------------------


def with_bbb(i: int, *, absent: Container[int], row_count: int = 390) -> SessionFigures:
    """AAA, and BBB unless `i` is in `absent`."""
    groups = {"AAA": rows(i), "BBB": rows(i, rows=row_count)}
    if i in absent:
        del groups["BBB"]
    return night(i, groups=groups)


@pytest.mark.parametrize(
    ("count", "raised"),
    [pytest.param(13, [], id="4 healthy"), pytest.param(14, ["gone"], id="5 healthy")],
)
def test_gone_waits_for_five_healthy_sessions(count: int, raised: list) -> None:
    [got] = after_healthy(
        FEED,
        partial(with_bbb, absent=range(count, 99)),
        healthy=partial(with_bbb, absent=()),
        count=count,
    )

    assert names(got) == [("BBB", "", rule) for rule in raised]


@pytest.mark.parametrize(("absent", "raised"), [(4, ["gone"]), (5, [])])
def test_gone_needs_rows_in_sixteen_of_twenty(absent: int, raised: list) -> None:
    """Session 30's healthy list is sessions 1 to 20, and BBB is absent from the first of
    them, before anything can raise."""
    missing = {*range(1, absent + 1), 30}

    got = judge_all(FEED, [with_bbb(i, absent=missing) for i in range(31)])

    assert got[:30] == [[]] * 30
    assert names(got[30]) == [("BBB", "", rule) for rule in raised]


@pytest.mark.parametrize(
    ("table", "raised"),
    [
        pytest.param(FEED, ["gone"], id="a feed"),
        pytest.param(DAILY, ["gone"], id="a daily table"),
        pytest.param(EVENTS, [], id="an events table"),
        pytest.param(replace(FEED, sampled=True), [], id="a sampled table"),
    ],
)
def test_gone_is_for_feed_and_daily_tables_read_whole(table: Table, raised: list) -> None:
    missing = {20}

    got = judge_all(table, [with_bbb(i, absent=missing) for i in range(21)])

    assert names(got[-1]) == [("BBB", "", rule) for rule in raised]


def test_gone_keeps_raising_and_its_sessions_never_join() -> None:
    history = TableHistory()
    missing = range(20, 35)

    got = judge_all(FEED, [with_bbb(i, absent=missing, row_count=1380) for i in range(35)], history)

    assert [names(found) for found in got[20:]] == [[("BBB", "", "gone")]] * 15
    assert got[-1][0].note == "no rows (usually 1,380)"
    assert history.groups["BBB"].healthy[-1].session == day(19)


@pytest.mark.parametrize(
    ("exemptions", "raised"),
    [
        pytest.param(Exemptions(), [(WHOLE, "", "no rows")], id="the table is reported"),
        pytest.param(
            accept(FEED, "no rows", group=WHOLE),
            [("SPX", "", "no rows"), ("AAA", "", "gone")],
            id="accepted: the groups are named",
        ),
    ],
)
def test_gone_is_left_to_no_rows_of_the_table(exemptions: Exemptions, raised: list) -> None:
    table = replace(FEED, must=("SPX",))

    def healthy(i: int) -> SessionFigures:
        return night(i, groups={"SPX": rows(i), "AAA": rows(i)})

    [got] = after_healthy(
        table, lambda i: night(i, groups={}, columns={}), healthy=healthy, exemptions=exemptions
    )

    assert names(got) == raised


def test_gone_never_covers_a_must_group_or_a_table_with_no_group() -> None:
    table = replace(FEED, must=("SPX",))

    def healthy(i: int) -> SessionFigures:
        return night(i, groups={"SPX": rows(i), "": rows(i)})

    [got] = after_healthy(table, lambda i: night(i, groups={"AAA": rows(i)}), healthy=healthy)

    assert names(got) == [("SPX", "", "no rows")]
    assert got[0].note == "no rows (usually 390)"


def test_no_rows_of_the_whole_table_says_the_usual() -> None:
    [got] = after_healthy(FEED, lambda i: night(i, groups={}, columns={}))

    assert [(finding.group, finding.note) for finding in got] == [(WHOLE, "no rows (usually 390)")]


def test_the_usual_of_no_rows_leaves_out_healthy_sessions_with_none() -> None:
    """An accepted finding flags nothing, so half of the healthy list holds no rows for SPX."""
    table = replace(FEED, must=("SPX",))

    def made(i: int) -> SessionFigures:
        absent = 1 <= i <= 10 or i == 30
        return night(i, groups={"AAA": rows(i)} | ({} if absent else {"SPX": rows(i)}))

    history = TableHistory()
    judge_all(table, [made(i) for i in range(30)], history, accept(table, "no rows"))

    [got] = judge_all(table, [made(30)], history)

    assert [(finding.group, finding.note) for finding in got] == [("SPX", "no rows (usually 390)")]


def test_the_usual_of_gone_is_over_the_sessions_with_rows() -> None:
    """Healthy sessions 1 to 20: BBB is absent from 4 of them and holds 1,010 to 1,040 rows in
    the other 16."""
    missing = {1, 2, 3, 4, 30}
    nights = [with_bbb(i, absent=missing, row_count=1000 + 2 * i) for i in range(31)]

    got = judge_all(FEED, nights)

    assert [finding.note for finding in got[30]] == ["no rows (usually 1,025)"]


def events(i: int, *, quiet: Container[int]) -> SessionFigures:
    """12 rows of an events table, or none in the sessions of `quiet`."""
    groups = {} if i in quiet else {"AAA": rows(i, rows=12)}
    return night(i, groups=groups, columns={})


@pytest.mark.parametrize(("absent", "raised"), [(4, ["silent"]), (5, [])])
def test_silent_needs_rows_in_sixteen_of_twenty(absent: int, raised: list) -> None:
    quiet = {*range(1, absent + 1), 28, 29, 30}

    got = judge_all(EVENTS, [events(i, quiet=quiet) for i in range(31)])

    assert got[:30] == [[]] * 30
    assert names(got[30]) == [(WHOLE, "", rule) for rule in raised]
    assert [finding.note for finding in got[30]] == (
        ["no rows for 3 sessions (usually 12)"] if raised else []
    )


def test_silent_flags_its_three_sessions_and_goes_on() -> None:
    history = TableHistory()
    quiet = range(20, 24)

    got = judge_all(EVENTS, [events(i, quiet=quiet) for i in range(24)], history)

    assert [names(found) for found in got[20:]] == [
        [],
        [],
        [(WHOLE, "", "silent")],
        [(WHOLE, "", "silent")],
    ]
    assert marked(history) == {(WHOLE, ""): [20, 21, 22, 23], ("AAA", ""): [20, 21, 22, 23]}


@pytest.mark.parametrize(
    "table",
    [
        pytest.param(replace(EVENTS, silent=False), id="turned off"),
        pytest.param(replace(EVENTS, kind="daily", must=()), id="not an events table"),
    ],
)
def test_silent_is_for_events_tables_that_want_it(table: Table) -> None:
    got = judge_all(table, [events(i, quiet=range(20, 23)) for i in range(23)])

    assert not any(finding.rule == "silent" for found in got for finding in found)


# ---------------------------------------------------------------------------
# few rows, started late, stopped early
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(("row_count", "raised"), [(195, []), (194, ["few rows"])])
def test_few_rows_is_under_half_the_usual(row_count: int, raised: list) -> None:
    def bad(i: int) -> SessionFigures:
        return night(i, groups={"AAA": rows(i, rows=row_count)})

    [got] = after_healthy(FEED, bad)

    assert names(got) == [("AAA", "", rule) for rule in raised]


LATE = ("started late", "first row 31 min later than usual")
STOPPED = ("stopped early", "last row 31 min earlier than usual")


@pytest.mark.parametrize(
    ("changes", "raised"),
    [
        pytest.param({"first_min": 600}, [], id="30 min late"),
        pytest.param({"first_min": 601}, [LATE], id="31 min late"),
        pytest.param({"last_min": 929}, [], id="30 min early"),
        pytest.param({"last_min": 928}, [STOPPED], id="31 min early"),
        pytest.param({"first_min": 500}, [], id="an early start"),
        pytest.param({"last_min": 1100}, [], id="a late end"),
    ],
)
def test_a_feed_is_thirty_minutes_from_its_usual_times(changes: dict, raised: list) -> None:
    def session(i: int, **moved: int) -> SessionFigures:
        return night(i, groups={"AAA": rows(i, **{"first_min": 570, "last_min": 959} | moved)})

    [got] = after_healthy(FEED, partial(session, **changes), healthy=session)

    assert [(finding.group, finding.rule, finding.note) for finding in got] == [
        ("AAA", *found) for found in raised
    ]


def test_a_time_note_rounds_the_minutes_up() -> None:
    """First and last minutes by turns over 12 healthy sessions, so each usual one ends in .5
    and tonight is 30.5 minutes from it."""

    def healthy(i: int) -> SessionFigures:
        return night(i, groups={"AAA": rows(i, first_min=570 + i % 2, last_min=959 - i % 2)})

    def bad(i: int) -> SessionFigures:
        return night(i, groups={"AAA": rows(i, first_min=601, last_min=928)})

    [got] = after_healthy(FEED, bad, healthy=healthy, count=21)

    assert [(finding.rule, finding.note) for finding in got] == [LATE, STOPPED]


@pytest.mark.parametrize(
    ("table", "raised"),
    [
        pytest.param(FEED, ["few rows", "started late", "stopped early"], id="a feed"),
        pytest.param(DAILY, ["few rows"], id="a daily table has no time rules"),
        pytest.param(EVENTS, [], id="an events table has neither"),
        pytest.param(replace(FEED, sampled=True), [], id="a sampled table has neither"),
    ],
)
def test_one_group_can_have_several_findings(table: Table, raised: list) -> None:
    history = TableHistory()

    def bad(i: int) -> SessionFigures:
        return night(i, groups={"AAA": rows(i, rows=100, first_min=700, last_min=800)})

    [got] = after_healthy(table, bad, history=history)

    assert names(got) == [("AAA", "", rule) for rule in raised]
    assert marked(history)["AAA", "price"] == ([20] if raised else [])


@pytest.mark.parametrize("missing", ["first_min", "last_min"])
def test_a_session_without_a_time_skips_that_time_rule(missing: str) -> None:
    def bad(i: int) -> SessionFigures:
        return night(i, groups={"AAA": rows(i, **{missing: None})})

    [got] = after_healthy(FEED, bad)

    assert got == []


def test_a_healthy_session_without_a_time_is_left_out_of_the_usual_time() -> None:
    """Every other session has no times, so the 10 healthy ones hold 5 of each."""

    def healthy(i: int) -> SessionFigures:
        gaps = {"first_min": None, "last_min": None} if i % 2 else {}
        return night(i, groups={"AAA": rows(i, **gaps)})

    def bad(i: int) -> SessionFigures:
        return night(i, groups={"AAA": rows(i, first_min=700, last_min=800)})

    [got] = after_healthy(FEED, bad, healthy=healthy)

    assert names(got) == [("AAA", "", "started late"), ("AAA", "", "stopped early")]


def test_a_table_with_no_group_is_judged_through_its_own_series() -> None:
    table = Table("made_up_plain_feed", "feed", ts="ts")

    def session(i: int, row_count: int = 390) -> SessionFigures:
        return of(i, "", "price", col(i), rows=row_count)

    [got] = after_healthy(table, partial(session, row_count=100), healthy=session)

    assert names(got) == [("", "", "few rows")]


# ---------------------------------------------------------------------------
# empty, zero
# ---------------------------------------------------------------------------


def hundred(i: int, **changes) -> SessionFigures:
    """A column of 100 rows, one a moment, one in ten of them zero and one in fifty empty."""
    figures = col(i, **{"rows": 100, "moments": 100, "zero": 10, "zero_moments": 0} | changes)
    return priced(i, figures)


@pytest.mark.parametrize("what", ["zero", "empty"])
@pytest.mark.parametrize(("count", "raised"), [(29, False), (30, True)])
def test_a_share_must_rise_twenty_points(what: str, count: int, raised: bool) -> None:
    """From 10% to 30%: 0.3 - 0.1 is a hair under 0.2 in floating point, and counts as 0.2."""
    healthy = partial(hundred, zero=10, empty=10)

    [got] = after_healthy(
        FEED, partial(hundred, **{"zero": 10, "empty": 10, what: count}), healthy=healthy
    )

    assert names(got) == ([("AAA", "price", what)] if raised else [])


@pytest.mark.parametrize("what", ["zero", "empty"])
@pytest.mark.parametrize(("count", "raised"), [(35, False), (36, True)])
def test_a_share_must_pass_every_healthy_session(what: str, count: int, raised: bool) -> None:
    def healthy(i: int) -> SessionFigures:
        return hundred(i, **{"zero": 10, "empty": 10, what: 35 if i == 3 else 10})

    [got] = after_healthy(
        FEED, partial(hundred, **{"zero": 10, "empty": 10, what: count}), healthy=healthy
    )

    assert names(got) == ([("AAA", "price", what)] if raised else [])


def small_column(i: int, *, zero: int = 0, zero_moments: int = 0) -> SessionFigures:
    """Six rows at two moments."""
    figures = col(i, rows=6, moments=2, zero=zero, zero_moments=zero_moments, negative=0)
    return priced(i, figures)


BY_ROWS = partial(small_column, zero=3)
BY_MOMENTS = partial(small_column, zero=1, zero_moments=1)  # a moment of one row, all zero


@pytest.mark.parametrize(
    ("order", "note"),
    [
        pytest.param(
            (BY_ROWS, BY_MOMENTS, BY_ROWS),
            "50% zero (usually 0% zero) for 3 sessions",
            id="rows, moments, rows",
        ),
        pytest.param(
            (BY_MOMENTS, BY_ROWS, BY_MOMENTS),
            "zero on every row at 1 of 2 moments for 3 sessions",
            id="moments, rows, moments",
        ),
    ],
)
def test_a_small_column_may_take_a_different_zero_form_each_time(order: tuple, note: str) -> None:
    got = after_healthy(FEED, lambda i: order[i - 20](i), healthy=small_column, times=3)

    assert got[:2] == [[], []]
    assert [(finding.rule, finding.note) for finding in got[2]] == [("zero", note)]


def test_a_small_column_that_recovers_starts_its_run_again() -> None:
    bad = {20, 21, 23, 24}

    got = judge_all(FEED, [small_column(i, zero=3 if i in bad else 0) for i in range(25)])

    assert not any(got)


def of_780(i: int, **changes) -> SessionFigures:
    """78 moments of 10 rows."""
    return priced(i, col(i, **{"rows": 780, "moments": 78, "zero": 10} | changes))


@pytest.mark.parametrize(
    ("row_count", "raised"),
    [pytest.param(9, False, id="small"), pytest.param(10, True, id="not small")],
)
def test_the_single_moment_form_is_not_for_a_small_column(row_count: int, raised: bool) -> None:
    def healthy(i: int) -> SessionFigures:
        figures = col(i, rows=row_count, moments=row_count, zero=0, zero_moments=0)
        return priced(i, figures)

    got = after_healthy(FEED, partial(of_780, zero_moments=1), healthy=healthy, times=3)

    assert [names(found) for found in got] == (
        [[("AAA", "price", "zero")]] * 3 if raised else [[], [], []]
    )


@pytest.mark.parametrize(
    ("untimed", "raised"),
    [pytest.param(7, [], id="4 with moments"), pytest.param(6, ["zero"], id="5 with moments")],
)
def test_the_moment_forms_need_five_healthy_sessions_with_moments(
    untimed: int, raised: list
) -> None:
    """The first `untimed` of the 11 healthy sessions have no moments."""

    def healthy(i: int) -> SessionFigures:
        return of_780(i, moments=0 if i < untimed else 78, zero_moments=0)

    [got] = after_healthy(FEED, partial(of_780, zero_moments=1), healthy=healthy)

    assert names(got) == [("AAA", "price", rule) for rule in raised]


@pytest.mark.parametrize(
    "changes",
    [
        pytest.param({"moments": 0, "zero_moments": 1}, id="no moments tonight"),
        pytest.param({"moments": 780, "zero_moments": 400}, id="one row a moment"),
    ],
)
def test_the_moment_forms_need_a_moment_of_several_rows(changes: dict) -> None:
    """The second case is made up past what rows can do, to show the share of moments is not
    taken where a moment averages one row."""

    def healthy(i: int) -> SessionFigures:
        return of_780(i, moments=780, zero_moments=0)

    [got] = after_healthy(FEED, partial(of_780, **changes), healthy=healthy)

    assert got == []


@pytest.mark.parametrize(
    ("zero_moments", "zeros", "raised"),
    [
        pytest.param(16, 160, ["zero"], id="20 points of the moments"),
        pytest.param(15, 150, [], id="under"),
    ],
)
def test_the_share_of_all_zero_moments_must_rise_too(
    zero_moments: int, zeros: int, raised: list
) -> None:
    """A healthy session had one all-zero moment, so the single-moment form is out."""

    def healthy(i: int) -> SessionFigures:
        return of_780(i, zero=10, zero_moments=int(i == 3))

    [got] = after_healthy(
        FEED, partial(of_780, zero=zeros, zero_moments=zero_moments), healthy=healthy
    )

    assert names(got) == [("AAA", "price", rule) for rule in raised]


@pytest.mark.parametrize(
    ("healthy", "bad", "note"),
    [
        pytest.param(
            {"zero": 1},
            {"zero": 100},
            "all zero (usually 1% zero)",
            id="all zero",
        ),
        pytest.param(
            {"empty": 2, "zero": 0},
            {"empty": 43, "zero": 0},
            "43% empty (usually 2% empty)",
            id="partly empty",
        ),
        pytest.param(
            {"empty": 0, "zero": 0},
            {"empty": 100, "zero": 0, "low": None, "high": None, "total": None, "size": None},
            "all empty (usually 0% empty)",
            id="all empty",
        ),
    ],
)
def test_the_note_of_a_share(healthy: dict, bad: dict, note: str) -> None:
    [got] = after_healthy(FEED, partial(hundred, **bad), healthy=partial(hundred, **healthy))

    assert [finding.note for finding in got] == [note]


# ---------------------------------------------------------------------------
# frozen
# ---------------------------------------------------------------------------


def still(i: int, row_count: int = 390, **changes) -> ColumnFigures:
    """One value all day."""
    figures = {
        "rows": row_count,
        "moments": row_count,
        "zero": 0,
        "low": 4.5,
        "high": 4.5,
        "total": 4.5 * row_count,
    }
    return col(i, **figures | changes)


@pytest.mark.parametrize(("present", "raised"), [(9, []), (10, ["frozen"])])
def test_frozen_needs_ten_values(present: int, raised: list) -> None:
    [got] = after_healthy(FEED, lambda i: priced(i, still(i, present)))

    assert names(got) == [("AAA", "price", rule) for rule in raised]
    assert [finding.note for finding in got] == ["one value all day"] * len(raised)


@pytest.mark.parametrize(("empties", "raised"), [(2, ["frozen"]), (3, [])])
def test_frozen_needs_a_column_that_moved_in_nine_of_ten(empties: int, raised: list) -> None:
    """An empty healthy session has no `low`, and counts as one that didn't move. Session 30's
    healthy list is sessions 1 to 20."""

    def healthy(i: int) -> SessionFigures:
        return priced(i, empty_col(i) if 1 <= i <= empties else col(i))

    [got] = after_healthy(FEED, lambda i: priced(i, still(i)), healthy=healthy, count=30)

    assert names(got) == [("AAA", "price", rule) for rule in raised]


# ---------------------------------------------------------------------------
# copied
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("changes", "raised"),
    [
        pytest.param({}, True, id="the same"),
        pytest.param({"total": 529.0 * (1 + 1e-12)}, True, id="the last digits of the sum"),
        pytest.param({"total": 529.0 * (1 + 1e-6)}, False, id="another sum"),
        pytest.param({"low": -2.6}, False, id="another lowest"),
        pytest.param({"high": 4.6}, False, id="another highest"),
    ],
)
def test_copied_is_the_same_range_and_sum(changes: dict, raised: bool) -> None:
    nights = [night(i) for i in range(30)] + [priced(30, replace(col(29), **changes))]

    got = judge_all(FEED, nights)

    assert names(got[30]) == ([("AAA", "price", "copied")] if raised else [])
    assert [finding.note for finding in got[30]] == (
        ["same as the session before"] if raised else []
    )


def test_a_monday_that_stores_friday_again_is_copied() -> None:
    assert (day(33).weekday(), day(34).weekday()) == (4, 0)

    got = judge_all(FEED, [night(i) for i in range(34)] + [priced(34, col(33))])

    assert names(got[34]) == [("AAA", "price", "copied")]


@pytest.mark.parametrize(("present", "raised"), [(9, []), (10, ["copied"])])
def test_copied_needs_ten_values(present: int, raised: list) -> None:
    """A column with a value in 10 of its 390 rows as a rule, then in `present`, stored
    twice. Its rows are many, so it is not small."""

    def mostly_empty(i: int, values: int) -> ColumnFigures:
        return col(i, empty=390 - values, zero=0, zero_moments=0)

    nights = [priced(i, mostly_empty(i, 10)) for i in range(29)]
    nights += [priced(i, mostly_empty(29, present)) for i in (29, 30)]

    got = judge_all(FEED, nights)

    assert names(got[30]) == [("AAA", "price", rule) for rule in raised]


def test_copied_takes_a_column_that_changes_in_exactly_nine_of_ten() -> None:
    """Session 20's healthy list is sessions 0 to 10: ten neighbours, of which one repeats."""
    nights = [priced(i, col(4 if i == 5 else i)) for i in range(20)] + [priced(20, col(19))]

    got = judge_all(FEED, nights)

    assert got[:20] == [[]] * 20
    assert names(got[20]) == [("AAA", "price", "copied")]


@pytest.mark.parametrize(
    ("repeats", "raised"),
    [pytest.param((2,), True, id="18 of 19 differ"), pytest.param((2, 4), False, id="17 of 19")],
)
def test_copied_needs_a_column_that_changes_in_nine_of_ten(repeats: tuple, raised: bool) -> None:
    """Session 30's healthy list is sessions 1 to 20, `repeats` of them the day before's."""

    def healthy(i: int) -> SessionFigures:
        return priced(i, col(i - 1 if i in repeats else i))

    nights = [healthy(i) for i in range(30)] + [priced(30, col(29))]

    got = judge_all(FEED, nights)

    assert names(got[30]) == ([("AAA", "price", "copied")] if raised else [])


def test_a_column_that_is_usually_small_gets_no_copied_of_its_own() -> None:
    """Nine rows as a rule, then 20 stored twice. The group's one column is under the three
    that `copied` needs in a small group."""
    small = {"rows": 9, "moments": 9, "zero": 0, "zero_moments": 0}
    twice = col(29, **small | {"rows": 20, "moments": 20})
    nights = [priced(i, col(i, **small)) for i in range(29)]
    nights += [priced(29, twice), priced(30, twice)]

    got = judge_all(FEED, nights)

    assert got == [[]] * 31


def test_two_empty_sessions_count_as_the_same() -> None:
    """Empty two days of three, so under nine in ten neighbours differ, and a value stored
    again is not `copied`."""

    def made(i: int) -> SessionFigures:
        return priced(i, col(i) if i % 3 == 0 else empty_col(i))

    nights = [made(i) for i in range(29)] + [priced(29, col(29)), priced(30, col(29))]

    got = judge_all(FEED, nights)

    assert got == [[]] * 31


def test_a_column_with_no_numbers_is_neither_frozen_nor_copied() -> None:
    """A text column has no lowest, highest or sum."""
    text = ColumnFigures(rows=390, empty=0)

    got = judge_all(FEED, [priced(i, text) for i in range(31)])

    assert got == [[]] * 31


@pytest.mark.parametrize(
    ("exemptions", "second"),
    [
        pytest.param(Exemptions(), "copied", id="copied first"),
        pytest.param(accept(FEED, "copied"), "size", id="accepted, size next"),
    ],
)
def test_copied_comes_before_size(exemptions: Exemptions, second: str) -> None:
    """A column at 6 times its size is `size`; the same again is both, and `copied` wins."""
    nights = [night(i) for i in range(20)]
    nights += [priced(20, six_times(20)), priced(21, six_times(20))]

    got = judge_all(FEED, nights, exemptions=exemptions)

    assert names(got[20]) == [("AAA", "price", "size")]
    assert names(got[21]) == [("AAA", "price", second)]


def test_an_empty_share_comes_before_a_zero_share() -> None:
    both = partial(hundred, zero=50, empty=50)

    [got] = after_healthy(FEED, both, healthy=partial(hundred, zero=0, empty=0))

    assert names(got) == [("AAA", "price", "empty")]


# ---------------------------------------------------------------------------
# size
# ---------------------------------------------------------------------------


def swinging(i: int) -> SessionFigures:
    """Healthy sizes of 1.0 and 1.5 by turns."""
    return priced(i, col(i, size=1.0 + 0.5 * (i % 2)))


@pytest.mark.parametrize(
    ("size", "note"),
    [
        pytest.param(4.35, None, id="2.9 times the largest"),
        pytest.param(4.5, None, id="3 times the largest"),
        pytest.param(4.65, "3.7x its usual size", id="3.1 times the largest"),
        pytest.param(1 / 2.9, None, id="the smallest over 2.9"),
        pytest.param(1.0 / 3, None, id="a third of the smallest"),
        pytest.param(1 / 3.1, "0.3x its usual size", id="the smallest over 3.1"),
    ],
)
def test_size_is_past_three_times_every_healthy_session(size: float, note: str | None) -> None:
    """Session 21 has 12 healthy sessions, six of each size, so their median is 1.25."""
    [got] = after_healthy(FEED, lambda i: priced(i, col(i, size=size)), healthy=swinging, count=21)

    assert [(finding.rule, finding.note) for finding in got] == (
        [] if note is None else [("size", note)]
    )


@pytest.mark.parametrize(
    ("ratio", "text"),
    [
        pytest.param(0.01, "under 0.1", id="a hundredth"),
        pytest.param(0.049, "under 0.1", id="just under the switch"),
        pytest.param(0.051, "0.1", id="just over the switch"),
    ],
)
def test_a_size_that_would_print_as_nothing_says_under_a_tenth(ratio: float, text: str) -> None:
    """The usual size is 1.25, so `ratio` of it is what the note counts."""
    [got] = after_healthy(FEED, lambda i: priced(i, col(i, size=1.25 * ratio)))

    assert [finding.note for finding in got] == [f"{text}x its usual size"]


@pytest.mark.parametrize(("present", "raised"), [(9, []), (10, ["size"])])
def test_the_one_night_size_needs_ten_values(present: int, raised: list) -> None:
    figures = {"rows": present, "moments": present, "zero": 0, "size": 7.5}

    [got] = after_healthy(FEED, lambda i: priced(i, col(i, **figures)))

    assert names(got) == [("AAA", "price", rule) for rule in raised]
    assert [finding.note for finding in got] == ["6x its usual size"] * len(raised)


def spread(i: int) -> SessionFigures:
    """Healthy sizes with a median of 1.25, from 0.5 to 2.0."""
    return priced(i, col(i, size=(0.5, 1.25, 1.25, 1.25, 2.0)[i % 5]))


@pytest.mark.parametrize(
    ("size", "note"),
    [
        pytest.param(5.0, "4x its usual size over 5 sessions", id="4 times as big"),
        pytest.param(3.75, None, id="3 times as big"),
        pytest.param(0.3125, "0.2x its usual size over 5 sessions", id="a quarter"),
        pytest.param(1.25 / 3, None, id="a third"),
    ],
)
def test_the_median_of_five_sessions_shows_a_shift(size: float, note: str | None) -> None:
    """No one of them is past every healthy session; the third is where the median turns."""
    history = TableHistory()

    got = after_healthy(
        FEED,
        lambda i: priced(i, col(i, size=size)),
        healthy=spread,
        count=30,
        times=3,
        history=history,
    )

    assert got[:2] == [[], []]
    assert [finding.note for finding in got[2]] == ([] if note is None else [note])
    assert marked(history)["AAA", "price"] == ([] if note is None else [28, 29, 30, 31, 32])


def test_the_five_sessions_skip_an_early_close_and_flag_what_lies_between() -> None:
    days = trading_days(date(2026, 10, 1), date(2026, 12, 1))
    shifted = {date(2026, 11, 25), date(2026, 11, 30), date(2026, 12, 1)}

    def made(i: int, session: date) -> SessionFigures:
        figures = col(i, size=5.0) if session in shifted else spread(i).columns["AAA", "price"]
        return replace(priced(i, figures), session=session)

    history = TableHistory()
    nights = [made(i, session) for i, session in enumerate(days)]

    got = judge_all(FEED, nights, history)

    assert names(got[-1]) == [("AAA", "price", "size")]
    flagged = [e.session for e in history.columns["AAA", "price"].recent if e.flagged]
    assert flagged == [date(2026, 11, n) for n in (23, 24, 25, 27, 30)] + [date(2026, 12, 1)]


def test_the_five_session_form_waits_for_a_usable_session_tonight() -> None:
    """Three shifted sessions raise on the third; the next is empty, with no size of its own."""
    history = TableHistory()

    def bad(i: int) -> SessionFigures:
        return priced(i, empty_col(i) if i == 33 else col(i, size=5.0))

    got = after_healthy(
        FEED,
        bad,
        healthy=spread,
        count=30,
        times=4,
        history=history,
        exemptions=accept(FEED, "empty"),
    )

    assert [names(found) for found in got] == [[], [], [("AAA", "price", "size")], []]


def test_the_five_session_form_needs_five_usable_sessions() -> None:
    """Seven sessions with no size, then three shifted: the recent list holds three sizes."""

    def bad(i: int) -> SessionFigures:
        return priced(i, col(i, size=None if i < 37 else 5.0))

    got = after_healthy(FEED, bad, healthy=spread, count=30, times=10)

    assert got == [[]] * 10


@pytest.mark.parametrize(
    ("row_count", "raised"),
    [pytest.param(9, [], id="small"), pytest.param(10, ["size"], id="not small")],
)
def test_a_small_column_uses_only_the_five_session_size(row_count: int, raised: list) -> None:
    def healthy(i: int) -> SessionFigures:
        return priced(i, col(i, rows=row_count, moments=row_count, zero=0))

    def bad(i: int) -> SessionFigures:
        return priced(i, col(i, rows=20, moments=20, zero=0, size=7.5))

    [got] = after_healthy(FEED, bad, healthy=healthy)

    assert names(got) == [("AAA", "price", rule) for rule in raised]


def test_a_one_row_column_that_changes_size_is_found_on_the_third_bad_day() -> None:
    def bad(i: int) -> SessionFigures:
        found = one_row(i)
        figures = found.columns["", "vix"]
        big = replace(
            figures,
            low=figures.low * 10,
            high=figures.high * 10,
            total=figures.total * 10,
            size=figures.size * 10,
        )
        return replace(found, columns=found.columns | {("", "vix"): big})

    got = after_healthy(PLAIN, bad, healthy=one_row, count=30, times=3)

    assert [names(found) for found in got] == [[], [], [("", "vix", "size")]]
    # the median of 40, 41, 420, 430 and 440 is 420, and the usual is 43
    assert got[2][0].note == "9.8x its usual size over 5 sessions"


# ---------------------------------------------------------------------------
# Events tables and the tape run
# ---------------------------------------------------------------------------


def test_an_events_table_gets_none_of_the_value_rules() -> None:
    """Frozen, copied, six times its size, and a group with few rows at odd times."""
    columns = ("price", "frozen", "copied")

    def session(i: int) -> SessionFigures:
        return night(i, columns={("AAA", name): col(i) for name in columns})

    def bad(i: int) -> SessionFigures:
        return night(
            i,
            groups={"AAA": rows(i, rows=100, first_min=700, last_min=800)},
            columns={
                ("AAA", "price"): six_times(i),
                ("AAA", "frozen"): still(i),
                ("AAA", "copied"): col(i - 1),
            },
        )

    [got] = after_healthy(EVENTS, bad, healthy=session)

    assert got == []


def test_an_events_table_of_one_row_groups_gets_no_small_copied() -> None:
    table = Table("made_up_one_row_events", "events", ts="ts")

    got = judge_all(table, repeated())

    assert got[30] == []


@pytest.mark.parametrize("bad", [zero_col, empty_col], ids=["zero", "empty"])
def test_the_tape_run_compares_its_columns_with_their_past(
    bad: Callable[[int], ColumnFigures],
) -> None:
    def session(i: int, figures: ColumnFigures) -> SessionFigures:
        return night(i, columns={("AAA", "outcome"): figures})

    nights = [session(i, col(i)) for i in range(20)] + [session(20, bad(20))]

    got = judge_all(FIRES, nights, tape=True)

    rule = "zero" if bad is zero_col else "empty"
    assert [names(found) for found in got] == [[]] * 20 + [[("AAA", "outcome", rule)]]


# ---------------------------------------------------------------------------
# Ten or more groups
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(("present", "found"), [(9, 1), (10, 0)])
def test_the_half_rule_starts_at_ten_groups(present: int, found: int) -> None:
    session = partial(many, present=TICKERS[1 : present + 1])

    [got] = after_healthy(replace(MANY, must=()), partial(session, big={"T00"}), healthy=session)

    assert len(got) == found


def test_a_must_group_is_not_counted_among_the_half() -> None:
    session = partial(many, present=TICKERS[:41])

    [few] = after_healthy(MANY, partial(session, big={"SPX", *TICKERS[1:20]}), healthy=session)
    [half] = after_healthy(MANY, partial(session, big={"SPX", *TICKERS[1:21]}), healthy=session)
    [level] = after_healthy(MANY, partial(session, big=set(TICKERS[1:21])), healthy=session)

    assert names(few) == [("SPX", "price", "size")]
    assert len(half) == 21
    assert len(level) == 20  # SPX, which didn't move, is not one of the 40


@pytest.mark.parametrize(
    ("up", "down", "found"),
    [(10, 10, 0), (20, 20, 40), (20, 19, 20)],
)
def test_a_size_up_and_a_size_down_are_two_ways(up: int, down: int, found: int) -> None:
    session = partial(many, present=TICKERS[1:41])
    moved = partial(
        session, big=set(TICKERS[1 : up + 1]), little=set(TICKERS[up + 1 : up + down + 1])
    )

    [got] = after_healthy(replace(MANY, must=()), moved, healthy=session)

    assert len(got) == found


def test_size_is_counted_for_each_column_on_its_own() -> None:
    """10 groups move in `price` and 10 others in `volume`: 20 of 40 groups, 10 a column.
    Then 20 move in `price` alone, which is half of that column and a quarter of both."""
    present = TICKERS[1:41]

    def session(i: int, moved: dict[str, Container[str]] | None = None) -> SessionFigures:
        moved = moved or {}
        return night(
            i,
            groups={t: rows(i) for t in present},
            columns={
                (t, name): col(i, size=7.5 if t in moved.get(name, ()) else 1.25)
                for t in present
                for name in ("price", "volume")
            },
        )

    moved = {"price": present[:10], "volume": present[10:20]}

    [got] = after_healthy(replace(MANY, must=()), partial(session, moved=moved), healthy=session)
    in_price = partial(session, moved={"price": present[:20]})
    [half] = after_healthy(replace(MANY, must=()), in_price, healthy=session)

    assert got == []
    assert len(half) == 20


@pytest.mark.parametrize(
    ("changes", "rule"),
    [
        pytest.param({"rows": 100}, "few rows", id="few rows"),
        pytest.param({"first_min": 700}, "started late", id="started late"),
        pytest.param({"last_min": 800}, "stopped early", id="stopped early"),
    ],
)
@pytest.mark.parametrize(("moved", "found"), [(20, 20), (19, 0)])
def test_the_group_rules_need_half_of_the_groups_too(
    changes: dict, rule: str, moved: int, found: int
) -> None:
    present = TICKERS[1:41]

    def session(i: int, bad: Container[str] = ()) -> SessionFigures:
        groups = {t: replace(rows(i), **changes) if t in bad else rows(i) for t in present}
        return night(i, groups=groups, columns={})

    [got] = after_healthy(
        replace(MANY, must=()), partial(session, bad=set(present[:moved])), healthy=session
    )

    assert [finding.rule for finding in got] == [rule] * found


def test_a_group_the_rule_cannot_run_on_is_not_counted() -> None:
    """10 of tonight's 40 have no past: 15 movers are half of the 30 that have one."""
    with_past = partial(many, present=TICKERS[1:31])
    tonight = partial(many, present=TICKERS[1:41], big=set(TICKERS[1:16]))

    [got] = after_healthy(replace(MANY, must=()), tonight, healthy=with_past)

    assert len(got) == 15


def test_a_group_with_no_size_tonight_counts_as_one_that_did_not_move() -> None:
    """Five of eleven move, five are level and one has no size: under half."""
    present = TICKERS[1:12]
    session = partial(many, present=present)

    def tonight(i: int) -> SessionFigures:
        found = session(i, big=set(present[:5]))
        return replace(found, columns=found.columns | {(present[-1], "price"): col(i, size=None)})

    [got] = after_healthy(replace(MANY, must=()), tonight, healthy=session)

    assert got == []


def test_an_accepted_mover_still_counts() -> None:
    session = partial(many, present=TICKERS[1:41])

    [got] = after_healthy(
        replace(MANY, must=()),
        partial(session, big=set(TICKERS[1:21])),
        healthy=session,
        exemptions=accept(MANY, "size", group=TICKERS[1]),
    )

    assert len(got) == 19


@pytest.mark.parametrize(
    ("ticker", "rule"),
    [pytest.param("T07", "dead column", id="held"), pytest.param("SPX", "size", id="must")],
)
def test_a_size_held_back_makes_way_for_the_next_rule(ticker: str, rule: str) -> None:
    """One ticker's column is 6.0 all day for ten sessions, among 87 that are level. Its rows
    differ from night to night, so its sum does too, and nothing is copied."""

    def level(value: float, count: int) -> ColumnFigures:
        return ColumnFigures(
            rows=count, empty=0, low=value, high=value, total=value * count, size=value
        )

    def session(i: int, bad: str | None = None) -> SessionFigures:
        columns = {
            (t, "price"): level(6.0 if t == bad else 1.0 + 0.1 * (i % 2), 390 + i % 2)
            for t in TICKERS
        }
        return night(i, groups={t: rows(i) for t in TICKERS}, columns=columns)

    got = after_healthy(MANY, partial(session, bad=ticker), healthy=session, times=10)

    assert names(got[-1]) == [(ticker, "price", rule)]


# ---------------------------------------------------------------------------
# The two named rules
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("minutes", "commonest", "raised"),
    [
        pytest.param(390, 196, True, id="more than half"),
        pytest.param(390, 195, False, id="half"),
        pytest.param(30, 16, True, id="30 minutes"),
        pytest.param(29, 29, False, id="29 minutes"),
    ],
)
def test_one_etf_ratio_in_more_than_half_of_thirty_minutes(
    minutes: int, commonest: int, raised: bool
) -> None:
    got = judge_ratio({"SPX": (minutes, commonest)}, day(3)).findings

    assert [finding.key for finding in got] == (
        [("index_candles_1m", "SPX", "close", ETF)] if raised else []
    )


def test_the_note_of_the_etf_ratio_counts_minutes() -> None:
    [finding] = judge_ratio({"SPX": (390, 388), "NDX": (390, 5)}, day(3)).findings

    assert (finding.session, finding.note) == (
        day(3),
        "same ratio to its ETF in 388 of 390 minutes",
    )


def pair_days(count: int = 20, **changes) -> list[PairDay]:
    """`count` days on which AAA and BBB trade and fire both alerts."""
    both = frozenset({"AAA", "BBB"})
    days = [PairDay(day(i), both, both, both) for i in range(count)]
    return [
        replace(found, **{key: value[i] for key, value in changes.items()})
        for i, found in enumerate(days)
    ]


def test_a_ticker_that_trades_every_day_and_never_fires_is_named_per_table() -> None:
    never = [frozenset({"AAA"})] * 20

    got = judge_pairs(pair_days(lottery=never, silent_boom=never)).findings

    assert [(f.table, f.group, f.column, f.rule, f.session, f.note) for f in got] == [
        ("lottery_finder_fires", "BBB", "", PAIRS, day(19), "trades on all 20 days and no fire"),
        ("silent_boom_alerts", "BBB", "", PAIRS, day(19), "trades on all 20 days and no fire"),
    ]


def test_a_ticker_that_fired_on_one_day_of_the_twenty_is_not_named() -> None:
    once = [frozenset({"AAA", "BBB"})] + [frozenset({"AAA"})] * 19

    assert judge_pairs(pair_days(lottery=once, silent_boom=once)).findings == []


def test_the_tickers_of_a_fire_table_are_named_in_order() -> None:
    tickers = [f"T{n:02d}" for n in range(12)]
    every = [frozenset(tickers)] * 20

    got = judge_pairs(
        pair_days(traded=every, lottery=[frozenset()] * 20, silent_boom=every)
    ).findings

    assert [finding.group for finding in got] == tickers


def test_each_fire_table_is_judged_on_its_own() -> None:
    got = judge_pairs(pair_days(lottery=[frozenset({"AAA"})] * 20)).findings

    assert [finding.table for finding in got] == ["lottery_finder_fires"]


@pytest.mark.parametrize(
    "days",
    [
        pytest.param(pair_days(19, lottery=[frozenset()] * 19), id="19 days"),
        pytest.param(pair_days(21, lottery=[frozenset()] * 21), id="21 days"),
        pytest.param(
            pair_days(traded=[frozenset()] + [frozenset({"AAA"})] * 19, lottery=[frozenset()] * 20),
            id="not traded on one day",
        ),
        pytest.param(
            pair_days(lottery=[frozenset({"AAA", "BBB"})] + [frozenset()] * 19), id="fired once"
        ),
    ],
)
def test_pairs_need_twenty_days_of_trades_and_no_fire(days: list[PairDay]) -> None:
    assert not any(
        finding.table == "lottery_finder_fires" for finding in judge_pairs(days).findings
    )


def test_the_slow_rules_are_those_that_need_several_sessions() -> None:
    one_session = {
        "no rows",
        "unknown table",
        "not checked",
        "wrong day",
        "outside its window",
        ETF,
        PAIRS,
    }

    assert frozenset(get_args(Rule)) - one_session == SLOW_RULES
    assert len(SLOW_RULES) == 12
