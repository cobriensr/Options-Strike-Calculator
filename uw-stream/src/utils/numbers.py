"""Number parsing shared by the uw-stream handlers, bounded to the column it feeds.

Callers: the option_trades, flow_alerts, net_flow and off_lit_trades handlers,
``utils.unusable`` (which calls ``to_decimal`` / ``to_int`` for the optional columns of
option_trades, flow_alerts and off_lit_trades), and ``interval_ba``, which checks an
alert row it built with ``fits_numeric`` and ``fits_int``.
UW sends a number as a JSON number or as a string of one, so every integer column
goes through ``to_int`` and every NUMERIC column through ``to_decimal`` on its way
into a row.

Each answers one question: what will the service write to this column for this value?
It returns None for a value the column's type cannot hold, the same None it returns
for a value that is not a number, so each handler's existing None handling decides
what follows. A NOT NULL column rejects the frame at ``_transform``; a nullable one
writes NULL. Without the bound, an out-of-range value passed ``_transform`` and failed
at flush (Postgres 22003, or an asyncpg DataError at the bind: "value out of int32
range"), which costs a split of the batch and the row.

Infinity is one such case. ``int(Decimal("Infinity"))`` raises OverflowError, and
orjson rejects a bare ``Infinity`` but not the string ``"Infinity"``, which is valid
input here. A NUMERIC column with a precision does not store it either. Both return
None like any other non-number.

NaN is the other, by policy and not because of Postgres, which would store it in a
NUMERIC column, quiet or signalling. The owner decided on 2026-12-18 (open question 6
of the spec) that a NaN from UW is not stored, because one NaN poisons every SUM over
the column. ``to_decimal`` returns None for it and ``fits_numeric`` says it does not
fit, so a nullable column writes NULL and a NOT NULL one rejects the frame. orjson
rejects a bare JSON NaN, so it arrives as the string ``"NaN"``, ``"nan"`` or
``"sNaN"``, or as a Decimal. ``to_decimal`` never returns one, so no caller has to
guard a comparison against it: an ordered comparison on a Decimal NaN raises
InvalidOperation, and a signalling NaN raises even on ``==``.

The bound is checked on the Decimal, before anything builds from it:
``int(Decimal("1e600000"))`` takes seconds and a larger exponent never returns, and
``abs(Decimal("1e1000000"))`` raises Overflow, since ``abs()`` rounds in the decimal
context, which stops at an exponent of 999,999. The handlers call these on the event
loop, so ``fits_numeric`` reads the limit off ``Decimal.adjusted()``, which cannot
raise.

``to_decimal`` takes the column's ``precision`` and ``scale`` (NUMERIC(12, 4) is 12 and
4) from the migration that made it. A value that fits comes back as sent, not rounded:
Postgres rounds on insert, and Interval B/A's premium math uses the price unrounded.

Only INTEGER, BIGINT and NUMERIC columns are covered. A column of another type
(SMALLINT, REAL, DOUBLE PRECISION) needs its own bound, taken from that column's own
type, added here when the first caller needs it.
"""

from __future__ import annotations

from decimal import ROUND_DOWN, ROUND_HALF_UP, Decimal, InvalidOperation
from typing import Any, Literal

# Postgres's integer types, by width: INTEGER (int4) and BIGINT (int8).
_BOUNDS: dict[int, tuple[int, int]] = {
    32: (-(2**31), 2**31 - 1),
    64: (-(2**63), 2**63 - 1),
}

# asyncpg's NUMERIC encoder (``numeric_encode_binary``, asyncpg/pgproto/codecs/
# numeric.pyx) raises ``ValueError("exponent is too small")`` for a Decimal with an
# exponent below ``-MAX_DSCALE`` (-0x3FFF), and asyncpg wraps that as a ``DataError``.
# ``Decimal("1E-20000")`` is such a value, though Postgres would round it to 0.00.
_NUMERIC_MIN_EXPONENT = -0x3FFF

# The other end: ``numeric_encode_binary`` computes ``weight = (dweight + 4) // 4 - 1``
# from ``dweight = len(digits) + exponent - 1`` (``Decimal.adjusted()``) and raises
# ``ValueError("exponent is too large")`` when ``weight > 2**16 - 1`` (numeric.pyx,
# "if weight > 2 ** 16 - 1"). That is an adjusted exponent of 4 * 2**16 = 262,144 or more.
# A nonzero value that large is past every column anyway; a zero is the case that needs
# this bound, since it fits any column however it is written, and ``Decimal("0E+262144")``
# is a zero whose exponent asyncpg cannot send.
_NUMERIC_MAX_ZERO_EXPONENT = 4 * 2**16 - 1


def to_int(v: Any, *, bits: Literal[32, 64]) -> int | None:
    """Parse ``v`` as the integer a column of this width would store, or None.

    ``bits`` is the column's type: 32 for INTEGER, 64 for BIGINT. A fraction is
    cut toward zero first (``"12.7"`` is 12, ``"-12.7"`` is -12), then the whole
    number is checked against the type. Returns None for: ``None``, ``""``,
    anything that is not a number (NaN, ``"abc"``, a bool), infinity, and a whole
    number outside the column's range. Never raises.
    """
    if v is None or v == "":
        return None
    try:
        # str(True) is "True", so a bool lands in InvalidOperation: None.
        number = Decimal(str(v))
    except (InvalidOperation, ValueError):
        return None
    if not number.is_finite():
        return None
    # Still a Decimal: to_integral_value cuts toward zero as int() does, keeps
    # every digit, and costs nothing for a huge exponent.
    whole = number.to_integral_value(rounding=ROUND_DOWN)
    low, high = _BOUNDS[bits]
    if not low <= whole <= high:
        return None
    return int(whole)


def to_decimal(v: Any, *, precision: int, scale: int) -> Decimal | None:
    """Parse ``v`` as the Decimal a ``NUMERIC(precision, scale)`` column would store, or None.

    The Decimal comes back as sent: ``"1.23456"`` at scale 4 is ``Decimal("1.23456")``,
    for Postgres to round. Returns None for: ``None``, ``""``, anything that is not a
    number (``"abc"``, a bool), NaN (quiet or signalling, refused by policy), infinity,
    and a number the column cannot store (see ``fits_numeric``). The Decimal it returns
    is finite, so a caller may compare it. Never raises.
    """
    if v is None or v == "":
        return None
    try:
        # str(True) is "True", so a bool lands in InvalidOperation: None.
        number = Decimal(str(v))
    except (InvalidOperation, ValueError):
        return None
    if not fits_numeric(number, precision, scale):
        return None
    return number


def fits_int(value: Any, *, bits: Literal[32, 64]) -> bool:
    """True iff Postgres stores ``value`` in an INTEGER (``bits=32``) or BIGINT (64) column.

    The test for a value already in hand, as ``fits_numeric`` is for a NUMERIC column:
    ``to_int`` parses a raw value and cuts a fraction, this does neither. INTEGER has no
    NaN or infinity, and a float or Decimal must be a whole number (stricter than
    asyncpg, whose int4 encoder truncates a fraction; Interval B/A's builder only gives
    ints, so that never fires today). Never raises for an int, float or Decimal, and
    makes no number from a huge exponent: the bounds are compared, not the digits built.
    """
    low, high = _BOUNDS[bits]
    if isinstance(value, int):
        return low <= value <= high
    number = Decimal(value)
    return number.is_finite() and number == number.to_integral_value() and low <= number <= high


def fits_numeric(value: Any, precision: int, scale: int) -> bool:
    """True iff ``value`` can be written to a ``NUMERIC(precision, scale)`` column.

    That is, asyncpg's encoder can send it, Postgres stores it, and the service writes it.

    ``NaN`` does not fit, quiet or signalling. Postgres would store it in a NUMERIC column
    with a typmod; it is refused by the owner's decision of 2026-12-18 (open question 6
    of the spec), because one NaN poisons every SUM over the column. ``Infinity`` and
    ``-Infinity`` do not fit either (SQLSTATE 22003). A finite value fits when it
    still has at most ``precision - scale`` integer digits after rounding to ``scale``
    places, half away from zero as Postgres rounds NUMERIC input, so 99,999,999.994 fits
    ``NUMERIC(10, 2)`` and 99,999,999.995 does not. As ``futures_blocks._opt_number``
    does, the limit is checked before the rounding too: a value that wide would
    overflow ``quantize``'s 28-digit context, and rounding can never bring a value past
    the limit back under it. The check reads the exponent of the leading digit,
    ``Decimal.adjusted()``, and never compares the number to the limit with ``abs()``,
    which raises Overflow for an exponent past the context's (999,999).

    A finite value with an exponent below ``_NUMERIC_MIN_EXPONENT`` does not fit
    either, though it would round to zero: asyncpg's encoder never sends it, so the
    insert fails with a ``DataError`` before Postgres sees the value. The same goes for
    a zero written with an exponent above ``_NUMERIC_MAX_ZERO_EXPONENT``.
    """
    number = Decimal(value)
    if number.is_nan():
        return False
    exponent = number.as_tuple().exponent
    if isinstance(exponent, int) and exponent < _NUMERIC_MIN_EXPONENT:
        return False
    if number.is_infinite():
        return False
    # A zero's adjusted() is its exponent. Ahead of the zero shortcut below, so that a
    # zero asyncpg cannot encode does not slip through; for a nonzero value the
    # precision check below already rejects everything this one does.
    if number.adjusted() > _NUMERIC_MAX_ZERO_EXPONENT:
        return False
    # adjusted() is the exponent of the leading digit, so a nonzero number is at least
    # 10**(precision - scale) exactly when adjusted() >= precision - scale. A zero fits
    # however it is written, within the bound above.
    if not number.is_zero() and number.adjusted() >= precision - scale:
        return False
    limit = Decimal(1).scaleb(precision - scale)
    rounded = number.quantize(Decimal(1).scaleb(-scale), rounding=ROUND_HALF_UP)
    return abs(rounded) < limit
