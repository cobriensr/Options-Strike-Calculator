"""Integer parsing shared by the uw-stream handlers, bounded to the column it feeds.

Callers: the option_trades, flow_alerts, net_flow and off_lit_trades handlers.
UW sends a count as a JSON number or as a string of one, so every integer
column goes through ``to_int`` on its way into a row.

``to_int`` answers one question: what can Postgres store for this value?
It returns None for a value the column's integer type cannot hold, the same
None it returns for a value that is not a number, so each handler's existing
None handling decides what follows. A NOT NULL column rejects the frame at
``_transform``; a nullable one writes NULL. Without the bound, an out-of-range
int passed ``_transform`` and failed the bind at flush (asyncpg
DataError, "value out of int32 range"), which costs a split of the batch and the
row.

Infinity is the other case. ``int(Decimal("Infinity"))`` raises OverflowError,
and orjson rejects a bare ``Infinity`` but not the string ``"Infinity"``, which
is valid input here. It returns None like any other non-number.

The bound is checked on the Decimal, before ``int()`` builds the integer:
``int(Decimal("1e600000"))`` takes seconds and a larger exponent never returns,
and the handlers call this on the event loop.

Only INTEGER and BIGINT columns are covered. A column of another type (NUMERIC,
SMALLINT) needs its own bound, taken from that column's own precision, added here
when the first caller needs it.
"""

from __future__ import annotations

from decimal import ROUND_DOWN, Decimal, InvalidOperation
from typing import Any, Literal

# Postgres's integer types, by width: INTEGER (int4) and BIGINT (int8).
_BOUNDS: dict[int, tuple[int, int]] = {
    32: (-(2**31), 2**31 - 1),
    64: (-(2**63), 2**63 - 1),
}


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
