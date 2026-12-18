"""Unit tests for utils.numbers: to_int, to_decimal, fits_int and fits_numeric.

The table-driven cases for ``to_int`` pin that it agrees with the four per-handler
`_to_int` copies it replaced for every value that is finite and in range, and that it
returns None, never raises, for infinity and for a value outside the column's
integer type. The column bounds are Postgres's: INTEGER is int4, BIGINT is int8.

``to_decimal`` is pinned the same way against the four `_to_decimal` copies it
replaced: the same Decimal, unrounded, for every value that is finite and fits the
column, and None for a value the column cannot store. NaN is the one non-number it
keeps. ``fits_numeric`` is the rule underneath; Interval B/A's tests
(test_interval_ba.py, ``TestOutOfRangeColumns``) cover it through its alert columns,
and ``fits_int``, the INTEGER twin of it that Interval B/A uses on an alert's counts.
"""

from __future__ import annotations

import time
from decimal import Decimal

import pytest

from conftest import (
    INT32_MAX,
    INT32_MIN,
    INT64_MAX,
    INT64_MIN,
    NOT_ANY_NUMERIC_COLUMN_VALUE,
    largest_in_numeric_column,
    past_the_numeric_column,
)
from utils.numbers import fits_int, fits_numeric, to_decimal, to_int

ALL_BITS = [32, 64]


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


@pytest.mark.parametrize("bits", ALL_BITS, ids=lambda b: f"bits={b}")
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
    # Still 0, however it is written, and int() of it is instant.
    assert to_int("0e999999999", bits=bits) == 0
    assert to_int("-0e999999999", bits=bits) == 0


@pytest.mark.parametrize("bits", ALL_BITS, ids=lambda b: f"bits={b}")
def test_an_exponent_past_what_decimal_parses_is_none(bits):
    # Decimal raises InvalidOperation for this one.
    assert to_int("1e9999999999999999999", bits=bits) is None


@pytest.mark.parametrize("v", [12, "12", 12.7, "12.7", Decimal("12.7")], ids=repr)
def test_the_result_is_a_plain_int(v):
    assert type(to_int(v, bits=32)) is int


# ----------------------------------------------------------------------
# fits_int: the one rule for what an INTEGER or BIGINT column stores
# ----------------------------------------------------------------------

_BOUNDS = {32: (INT32_MIN, INT32_MAX), 64: (INT64_MIN, INT64_MAX)}


@pytest.mark.parametrize("bits", ALL_BITS, ids=lambda b: f"bits={b}")
@pytest.mark.parametrize(
    "value",
    [0, 1, -1, 12.0, -12.0, Decimal("12"), Decimal("1E+3"), Decimal("-0"), True],
    ids=repr,
)
def test_fits_int_keeps_a_whole_number_in_range(value, bits):
    assert fits_int(value, bits=bits) is True


@pytest.mark.parametrize("bits", ALL_BITS, ids=lambda b: f"bits={b}")
def test_fits_int_keeps_both_edges_of_the_column(bits):
    low, high = _BOUNDS[bits]

    assert fits_int(low, bits=bits) is True
    assert fits_int(high, bits=bits) is True
    assert fits_int(Decimal(low), bits=bits) is True
    assert fits_int(Decimal(high), bits=bits) is True


@pytest.mark.parametrize("bits", ALL_BITS, ids=lambda b: f"bits={b}")
def test_fits_int_rejects_one_past_either_edge(bits):
    low, high = _BOUNDS[bits]

    assert fits_int(low - 1, bits=bits) is False
    assert fits_int(high + 1, bits=bits) is False
    assert fits_int(Decimal(low - 1), bits=bits) is False
    assert fits_int(Decimal(high + 1), bits=bits) is False
    assert fits_int(float(high) * 2, bits=bits) is False


def test_fits_int_has_the_width_of_each_type():
    # One past int32 is inside int64.
    assert fits_int(INT32_MAX + 1, bits=32) is False
    assert fits_int(INT32_MAX + 1, bits=64) is True
    assert fits_int(INT32_MIN - 1, bits=32) is False
    assert fits_int(INT32_MIN - 1, bits=64) is True


@pytest.mark.parametrize("bits", ALL_BITS, ids=lambda b: f"bits={b}")
@pytest.mark.parametrize(
    "value",
    [
        # INTEGER has no NaN or infinity.
        float("nan"),
        float("inf"),
        float("-inf"),
        Decimal("NaN"),
        Decimal("sNaN"),
        Decimal("Infinity"),
        Decimal("-Infinity"),
        # A float or Decimal must be a whole number: stricter than asyncpg, whose int4
        # encoder truncates a fraction.
        12.5,
        -12.5,
        Decimal("12.5"),
        Decimal("0.1"),
    ],
    ids=repr,
)
def test_fits_int_rejects_what_is_not_a_whole_number(value, bits):
    assert fits_int(value, bits=bits) is False


@pytest.mark.parametrize("bits", ALL_BITS, ids=lambda b: f"bits={b}")
def test_fits_int_answers_for_an_enormous_value_without_raising(bits):
    # No abs(), no int(): a Decimal exponent past the decimal context's own limit
    # compares like any other.
    assert fits_int(Decimal("1E+999999999"), bits=bits) is False
    assert fits_int(Decimal("-1E+999999999"), bits=bits) is False
    assert fits_int(Decimal("1E-999999999"), bits=bits) is False
    assert fits_int(10**1000, bits=bits) is False


# ----------------------------------------------------------------------
# fits_numeric: the one rule for what a NUMERIC(precision, scale) column stores
# ----------------------------------------------------------------------

# (value, precision, scale) pairs the column holds. Rounding is to the column's scale,
# half away from zero, so a value past the last place can still fit.
_FITS_NUMERIC = [
    ("99999999.99", 10, 2),
    ("99999999.994", 10, 2),
    ("-99999999.994", 10, 2),
    ("0", 10, 2),
    ("0.004", 10, 2),
    # asyncpg's NUMERIC encoder takes an exponent down to -0x3FFF (16383), and Postgres
    # rounds such a value to zero.
    ("1E-16383", 10, 2),
    ("-1E-16383", 10, 2),
    ("12345E-16383", 10, 3),
    # Postgres stores NaN in a NUMERIC column with a typmod, quiet or signalling.
    ("NaN", 10, 2),
    ("sNaN", 10, 2),
    # A zero with a positive exponent is still zero. Decimal.adjusted() of a zero is
    # its exponent, so the column's limit on adjusted() alone would reject these. The
    # last one is the largest exponent asyncpg's encoder takes (see
    # _NUMERIC_MAX_ZERO_EXPONENT).
    ("0E+8", 10, 2),
    ("0E+400", 10, 2),
    ("0E+262143", 10, 2),
]

# (value, precision, scale) pairs the column rejects.
_DOES_NOT_FIT_NUMERIC = [
    ("100000000", 10, 2),
    ("-100000000", 10, 2),
    ("99999999.995", 10, 2),
    ("-99999999.995", 10, 2),
    ("1E+8", 10, 2),
    # Postgres has no infinity in a NUMERIC column with a typmod (SQLSTATE 22003).
    ("Infinity", 10, 2),
    ("-Infinity", 10, 2),
    # Wide enough to overflow Decimal.quantize's 28-digit context, and then past the
    # exponent (999,999) the context's own limit refuses: ``abs()`` of the first of
    # these raises Overflow, so the limit is checked on the exponent instead.
    ("1E+400", 10, 2),
    ("1E+999999", 10, 2),
    ("1E+1000000", 10, 2),
    ("1E+999999999", 10, 2),
    ("-1E+999999999", 10, 2),
    # Round to 0.00, which the column holds, but asyncpg's encoder raises
    # ValueError("exponent is too small") below -0x3FFF, and the insert fails with a
    # DataError. One past the floor, far past it, and as far as Decimal parses.
    ("1E-16384", 10, 2),
    ("-1E-20000", 10, 2),
    ("1E-999999999", 10, 2),
    ("12345E-16384", 10, 3),
    # A zero is still a zero, but asyncpg's encoder raises ValueError("exponent is too
    # large") for one written with an exponent of 262,144 or more, and the insert fails
    # with a DataError. One past the ceiling, far past it, and the negative twin.
    ("0E+262144", 10, 2),
    ("0E+999999999", 10, 2),
    ("-0E+300000", 10, 2),
]


@pytest.mark.parametrize(("value", "precision", "scale"), _FITS_NUMERIC, ids=repr)
def test_fits_numeric_keeps_what_the_column_holds(value, precision, scale):
    assert fits_numeric(Decimal(value), precision, scale) is True


@pytest.mark.parametrize(("value", "precision", "scale"), _DOES_NOT_FIT_NUMERIC, ids=repr)
def test_fits_numeric_rejects_what_the_column_cannot_hold_without_raising(value, precision, scale):
    assert fits_numeric(Decimal(value), precision, scale) is False


# ----------------------------------------------------------------------
# to_decimal: parse a value as the NUMERIC column it feeds would store it
# ----------------------------------------------------------------------

# NUMERIC(12, 4): price, bid, ask and underlying_price in the four tables.
PRECISION, SCALE = 12, 4


def _exactly(result: Decimal | None, expected: str) -> None:
    """``result`` is ``Decimal(expected)`` with the same digits and exponent.

    ``==`` would pass a rounded result (``Decimal("1.2346") == Decimal("1.23456")`` is
    False, but ``Decimal("1.50") == Decimal("1.5")`` is True), so the tuple is compared.
    """
    assert result is not None
    assert result.as_tuple() == Decimal(expected).as_tuple()


@pytest.mark.parametrize(
    "v",
    [None, "", " ", "abc", "not-a-number", "1,5", True, False, [], {}, ["1"]],
    ids=repr,
)
def test_to_decimal_returns_none_for_no_value_or_not_a_number(v):
    # `True` is str(True) == "True", which is not a number: None, as the old copies did.
    assert to_decimal(v, precision=PRECISION, scale=SCALE) is None


@pytest.mark.parametrize(
    ("v", "expected"),
    [
        ("0.55", "0.55"),
        (0.55, "0.55"),
        (7.3, "7.3"),
        (585, "585"),
        (Decimal("0.55"), "0.55"),
        ("-12500.50", "-12500.50"),
        ("0", "0"),
        ("0.0000", "0.0000"),
        ("1e3", "1E+3"),
        (" 1.5 ", "1.5"),
        # More places than the scale is returned as sent: Postgres rounds on insert,
        # and the Interval B/A premium math uses the price unrounded.
        ("1.23456", "1.23456"),
        ("0.00004", "0.00004"),
        ("-1.23456789", "-1.23456789"),
    ],
    ids=repr,
)
def test_to_decimal_returns_the_value_as_sent(v, expected):
    _exactly(to_decimal(v, precision=PRECISION, scale=SCALE), expected)


@pytest.mark.parametrize("v", ["NaN", "-NaN", "nan", float("nan"), Decimal("NaN")], ids=repr)
def test_to_decimal_keeps_a_quiet_nan_pending_open_question_6(v):
    # Postgres stores NaN in a NUMERIC column, so it is not "a value the column cannot
    # store". Whether it should become NULL is an owner decision (the spec's open
    # question 6); until then it passes through, as it always did. If that decision
    # lands, this is the one place for the quiet-NaN case to flip.
    result = to_decimal(v, precision=PRECISION, scale=SCALE)

    assert result is not None
    assert result.is_nan()
    assert not result.is_snan()


@pytest.mark.parametrize("v", ["sNaN", "SNAN", "sNaN7", Decimal("sNaN")], ids=repr)
def test_to_decimal_turns_a_signalling_nan_into_a_quiet_one(v):
    # asyncpg's numeric_encode_binary writes both NaN kinds as the same NaN (it tests
    # the exponent for 'n' and 'N'), so Postgres stores one NaN either way. A
    # signalling NaN raises InvalidOperation on any comparison, == included, so what
    # to_decimal returns is quiet and nothing downstream can trip on it.
    result = to_decimal(v, precision=PRECISION, scale=SCALE)

    assert result is not None
    assert result.is_nan()
    assert not result.is_snan()
    assert (result == 0) is False  # a signalling NaN raises here


@pytest.mark.parametrize(
    "v",
    [*NOT_ANY_NUMERIC_COLUMN_VALUE, "inf", "-inf", "-1e999999999", "-100000000", "-99999999.99995"],
    ids=repr,
)
def test_to_decimal_returns_none_for_a_value_no_column_can_store(v):
    assert to_decimal(v, precision=PRECISION, scale=SCALE) is None


@pytest.mark.parametrize(
    ("precision", "scale"),
    [(12, 4), (10, 6), (10, 4), (18, 2), (20, 2)],
    ids=lambda v: f"{v}",
)
class TestEdgesOfAColumn:
    """The largest value each NUMERIC(p, s) in the four tables holds, and the ones past it."""

    def test_the_largest_value_is_kept_as_sent(self, precision, scale):
        largest = largest_in_numeric_column(precision, scale)

        _exactly(to_decimal(largest, precision=precision, scale=scale), largest)
        _exactly(to_decimal("-" + largest, precision=precision, scale=scale), "-" + largest)

    def test_a_value_past_the_column_is_none(self, precision, scale):
        for past in past_the_numeric_column(precision, scale):
            assert to_decimal(past, precision=precision, scale=scale) is None
            assert to_decimal("-" + past, precision=precision, scale=scale) is None

    def test_a_value_that_rounds_down_into_the_column_is_kept_unrounded(self, precision, scale):
        # One digit past the scale, below the half: Postgres rounds it down to the largest
        # value the column holds, so it fits, and comes back unrounded.
        just_inside = largest_in_numeric_column(precision, scale) + "4"

        _exactly(to_decimal(just_inside, precision=precision, scale=scale), just_inside)


def test_to_decimal_rounds_half_away_from_zero_at_the_limit():
    # NUMERIC(12, 4): 99999999.9999 fits, and a 5 one place further rounds up to
    # 100000000.0000, which is a ninth integer digit. Postgres rounds half away from
    # zero, so the negative twin is out too.
    _exactly(to_decimal("99999999.9999", precision=12, scale=4), "99999999.9999")
    assert to_decimal("99999999.99995", precision=12, scale=4) is None
    assert to_decimal("-99999999.99995", precision=12, scale=4) is None
    assert to_decimal("100000000", precision=12, scale=4) is None


def test_to_decimal_keeps_the_smallest_exponent_asyncpg_can_send():
    # asyncpg's NUMERIC encoder takes an exponent down to -0x3FFF, and Postgres rounds
    # such a value to zero. One more digit and the insert fails with a DataError.
    _exactly(to_decimal("1E-16383", precision=PRECISION, scale=SCALE), "1E-16383")
    assert to_decimal("1E-16384", precision=PRECISION, scale=SCALE) is None
    assert to_decimal("1E-20000", precision=PRECISION, scale=SCALE) is None


def test_an_enormous_exponent_is_refused_without_building_the_number():
    # Decimal("1e999999999") parses, but abs() of it raises Overflow and quantize()
    # raises InvalidOperation, and the handlers call this on the event loop. The limit
    # is checked on the exponent, so the answer is immediate and never an exception.
    started = time.perf_counter()
    assert to_decimal("1e1000000", precision=PRECISION, scale=SCALE) is None
    # Checked before the next calls, as in the to_int twin of this test: a regression
    # that built the number would fail here, not hang.
    assert time.perf_counter() - started < 1.0
    assert to_decimal("-1e1000000", precision=PRECISION, scale=SCALE) is None
    assert to_decimal("1e999999999", precision=PRECISION, scale=SCALE) is None
    assert to_decimal("-1e999999999", precision=PRECISION, scale=SCALE) is None
    assert to_decimal("1e-999999999", precision=PRECISION, scale=SCALE) is None


def test_zero_with_an_enormous_exponent_is_none():
    # The twin of the to_int test of the same name, where it is 0. A zero is a number the
    # column holds, but not one asyncpg's encoder can send written with this exponent.
    assert to_decimal("0e999999999", precision=PRECISION, scale=SCALE) is None
    assert to_decimal("-0e999999999", precision=PRECISION, scale=SCALE) is None
    # The ceiling itself still goes through, unrounded.
    _exactly(to_decimal("0E+262143", precision=PRECISION, scale=SCALE), "0E+262143")


def test_a_decimal_exponent_past_what_decimal_parses_is_none():
    # Decimal raises InvalidOperation for this one.
    assert to_decimal("1e9999999999999999999", precision=PRECISION, scale=SCALE) is None


def test_a_number_with_a_huge_digit_count_is_none_not_a_slow_answer():
    assert to_decimal("9" * 100_000, precision=PRECISION, scale=SCALE) is None
    assert to_decimal("0." + "9" * 100_000, precision=PRECISION, scale=SCALE) is None


def test_to_decimal_does_not_round_its_result_to_the_column_scale():
    # The Interval B/A premium is price * size * 100 on this very Decimal.
    result = to_decimal("585.123456", precision=PRECISION, scale=SCALE)

    assert result == Decimal("585.123456")
    assert result * 100 == Decimal("58512.3456")
