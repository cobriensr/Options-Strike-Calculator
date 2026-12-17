"""Unit tests for utils.numbers.to_int, the shared integer parser.

The table-driven cases pin that it agrees with the four per-handler `_to_int`
copies it replaced for every value that is finite and in range, and that it
returns None, never raises, for infinity and for a value outside the column's
integer type. The column bounds are Postgres's: INTEGER is int4, BIGINT is int8.
"""

from __future__ import annotations

import time
from decimal import Decimal

import pytest

from utils.numbers import to_int

INT32_MAX = 2**31 - 1
INT32_MIN = -(2**31)
INT64_MAX = 2**63 - 1
INT64_MIN = -(2**63)

ALL_BITS = [32, 64, None]


@pytest.mark.parametrize("bits", ALL_BITS, ids=lambda b: f"bits={b}")
@pytest.mark.parametrize(
    ("v", "expected"),
    [
        # Absent: the "no value" the callers' None handling keys on.
        (None, None),
        ("", None),
        # Whole numbers, in each type UW sends them as.
        (12, 12),
        ("12", 12),
        (0, 0),
        ("-5", -5),
        (-5, -5),
        (12.0, 12),
        ("1450.0", 1450),
        (Decimal("12"), 12),
        ("1e3", 1000),
        # A fraction truncates toward zero, as int(Decimal(...)) always did.
        ("12.7", 12),
        ("-12.7", -12),
        (12.7, 12),
        (5.7, 5),
        ("0.9", 0),
        ("-0.9", 0),
        (Decimal("12.7"), 12),
        # Not a number.
        ("NaN", None),
        ("nan", None),
        ("sNaN", None),
        (float("nan"), None),
        ("abc", None),
        ("not-a-number", None),
        (" ", None),
        ([], None),
        ({}, None),
        # A bool is not a count: str(True) is "True", which is not a number.
        (True, None),
        (False, None),
        # Infinity, in every spelling that reaches the parser. The old copies
        # raised OverflowError here.
        ("Infinity", None),
        ("-Infinity", None),
        ("inf", None),
        ("-inf", None),
        (float("inf"), None),
        (float("-inf"), None),
        # The Python literal 1e400 is float infinity, not a big number.
        (1e400, None),
        (Decimal("Infinity"), None),
    ],
    ids=repr,
)
def test_values_that_mean_the_same_for_every_bound(v, expected, bits):
    assert to_int(v, bits=bits) == expected


def test_bool_is_none_not_an_integer():
    # `True == 1`, so a plain `== None` check cannot tell these apart from 1 and 0.
    assert to_int(True, bits=32) is None
    assert to_int(False, bits=32) is None
    assert to_int(1, bits=32) == 1


@pytest.mark.parametrize(
    ("bits", "low", "high"),
    [(32, INT32_MIN, INT32_MAX), (64, INT64_MIN, INT64_MAX)],
    ids=["int32", "int64"],
)
class TestBound:
    def test_the_edges_are_kept(self, bits, low, high):
        assert to_int(high, bits=bits) == high
        assert to_int(low, bits=bits) == low
        assert to_int(str(high), bits=bits) == high
        assert to_int(str(low), bits=bits) == low

    def test_one_past_an_edge_is_none(self, bits, low, high):
        assert to_int(high + 1, bits=bits) is None
        assert to_int(low - 1, bits=bits) is None
        assert to_int(str(high + 1), bits=bits) is None
        assert to_int(str(low - 1), bits=bits) is None

    def test_a_fraction_is_cut_before_the_bound_is_checked(self, bits, low, high):
        # The value is cut toward zero first, so these land on an edge and are in
        # range; the next whole number out is not.
        assert to_int(f"{high}.9", bits=bits) == high
        assert to_int(f"{low}.9", bits=bits) == low
        assert to_int(f"{high + 1}.0", bits=bits) is None
        assert to_int(f"{low - 1}.0", bits=bits) is None

    def test_a_huge_value_is_none(self, bits, low, high):
        assert to_int("1e400", bits=bits) is None
        assert to_int("-1e400", bits=bits) is None
        assert to_int(10**40, bits=bits) is None


def test_a_value_past_int32_is_kept_for_bigint():
    # The two widths differ: this is why each call site names its column's.
    assert to_int(INT32_MAX + 1, bits=32) is None
    assert to_int(INT32_MAX + 1, bits=64) == INT32_MAX + 1
    assert to_int(INT32_MIN - 1, bits=32) is None
    assert to_int(INT32_MIN - 1, bits=64) == INT32_MIN - 1


def test_no_bound_passes_a_big_integer():
    # A NUMERIC column takes any integer, so bounding it would drop a value
    # Postgres accepts.
    assert to_int(10**40, bits=None) == 10**40
    assert to_int(str(10**40), bits=None) == 10**40
    assert to_int("1e400", bits=None) == 10**400
    assert to_int(f"-{10**40}", bits=None) == -(10**40)


def test_no_bound_still_stops_at_what_numeric_can_hold():
    # Postgres NUMERIC holds at most 131072 digits before the point. Past that
    # it is None, which also keeps int() from building a number with a billion
    # digits for a string like "1e999999999".
    assert to_int("1e131072", bits=None) is None
    assert to_int("-1e131072", bits=None) is None
    assert to_int("1e999999999", bits=None) is None


@pytest.mark.parametrize("bits", [32, 64], ids=lambda b: f"bits={b}")
def test_an_enormous_exponent_is_refused_without_building_the_integer(bits):
    # int(Decimal("1e600000")) takes seconds and int(Decimal("1e999999999"))
    # effectively never returns, and the handlers call this on the event loop.
    # The bound is checked on the Decimal, so the answer is immediate.
    started = time.perf_counter()
    assert to_int("1e600000", bits=bits) is None
    # Checked before the next calls: building that integer takes about 5 s, and with
    # the exponents below it would not return, so a regression fails here, not hangs.
    assert time.perf_counter() - started < 1.0
    assert to_int("-1e600000", bits=bits) is None
    assert to_int("1e999999999", bits=bits) is None
    assert to_int("-1e999999999", bits=bits) is None


@pytest.mark.parametrize("bits", ALL_BITS, ids=lambda b: f"bits={b}")
def test_a_tiny_exponent_is_zero(bits):
    assert to_int("1e-999999999", bits=bits) == 0
    assert to_int("-1e-5", bits=bits) == 0


@pytest.mark.parametrize("bits", ALL_BITS, ids=lambda b: f"bits={b}")
def test_zero_with_an_enormous_exponent_is_zero(bits):
    # Still 0, however it is written; the digit count the NUMERIC cap reads would
    # call it huge.
    assert to_int("0e999999999", bits=bits) == 0
    assert to_int("-0e999999999", bits=bits) == 0


@pytest.mark.parametrize("bits", ALL_BITS, ids=lambda b: f"bits={b}")
def test_an_exponent_past_what_decimal_parses_is_none(bits):
    # Decimal raises InvalidOperation for this one.
    assert to_int("1e9999999999999999999", bits=bits) is None


@pytest.mark.parametrize("v", [12, "12", 12.7, "12.7", Decimal("12.7")], ids=repr)
def test_the_result_is_a_plain_int(v):
    assert type(to_int(v, bits=32)) is int
