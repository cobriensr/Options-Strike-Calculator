"""Tell Sentry about a number no column can hold, at most once a minute per handler.

The handlers bound each number to its column before the flush, so a value that cannot be
stored never reaches it: in ``_transform`` (``utils.numbers``), or, for the IV handlers, in
``_build_row`` (``as_number``: their DOUBLE PRECISION columns hold any finite number). A
NOT NULL column rejects the frame and a nullable one is written as NULL. Before those
checks the same value failed the flush and the split reported it to Sentry; after them it
would leave only a rate-limited warning, which is a log line and never an event
(``init_sentry`` sets the SDK's logging integration not to send one). So each handler
reports a value it could not use through ``rate_limited_log.error``, which sends one
Sentry error per (scope, kind) per window, 60 s.

"Unusable" means the value was sent and parsing found nothing in it: not None, not
``""``, and the parser (``to_int``, ``to_decimal`` or the handler's own) returned None
(not a number, NaN, infinite, or past the column). A NaN counts although Postgres would
store it: the owner decided on 2026-12-18 that a NaN from UW is not stored (see
``utils.numbers``). A value that is missing or empty, and a value that parses but is not
positive, are the handlers' existing warnings and send nothing.

``nullable_decimal`` and ``nullable_int`` are for the nullable columns, one error kind
for them all, ``unusable_value_nulled``, with the column and the raw value (cut to 200
characters) in the event's context. ``report_nulled`` is that report alone, for a
handler that parses a column itself: ``gex_strike_expiry``'s unconstrained NUMERIC
(``to_decimal`` needs a precision and the column has none), and the IV handlers' two
moves (DOUBLE PRECISION) and boolean ``is_exact``. The NOT NULL columns report from
their handler's own reject, under a kind named for it, with ``was_sent`` to tell the
cases apart.
"""

from __future__ import annotations

from decimal import Decimal
from typing import Any, Literal

from logger_setup import rate_limited_log
from utils import numbers


def was_sent(raw: Any) -> bool:
    """True when ``raw`` is a value UW sent: not None and not the empty string.

    The frame carried something for the field, so a parser that finds no number in it
    has met a value it cannot use, not an absent one.
    """
    return raw is not None and raw != ""


def nullable_decimal(
    scope: str, column: str, raw: Any, *, precision: int, scale: int
) -> Decimal | None:
    """``numbers.to_decimal`` for a nullable ``NUMERIC(precision, scale)`` column.

    Returns what ``to_decimal`` does. A None for a value that was sent is reported
    once per window under ``scope``, with ``column`` named.
    """
    value = numbers.to_decimal(raw, precision=precision, scale=scale)
    if value is None and was_sent(raw):
        report_nulled(scope, column, raw)
    return value


def nullable_int(scope: str, column: str, raw: Any, *, bits: Literal[32, 64]) -> int | None:
    """``numbers.to_int`` for a nullable INTEGER (``bits=32``) or BIGINT (64) column.

    Returns what ``to_int`` does. A None for a value that was sent is reported once
    per window under ``scope``, with ``column`` named.
    """
    value = numbers.to_int(raw, bits=bits)
    if value is None and was_sent(raw):
        report_nulled(scope, column, raw)
    return value


def report_nulled(scope: str, column: str, raw: Any) -> None:
    """Report ``raw``, a value that was sent for the nullable ``column`` and is written as NULL.

    The caller has parsed ``raw`` itself and found nothing it can use (``was_sent(raw)``
    and a None parse); this sends the one throttled Sentry error that
    ``nullable_decimal`` and ``nullable_int`` send, under ``scope``.
    """
    # One window per scope, whatever the column: a burst of bad frames is one event, and
    # the head of the window names the column and value it saw first. The message is the
    # same for every value, so Sentry groups the events of a scope as one issue.
    rate_limited_log.error(
        scope=scope,
        kind="unusable_value_nulled",
        message=f"{scope} value no column can hold, written as NULL",
        extra={"column": column, "raw": str(raw)[:200]},
    )
