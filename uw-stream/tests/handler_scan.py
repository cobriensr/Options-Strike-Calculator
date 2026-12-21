"""Which handler classes exist, found the way the per-handler opt-in tests need them.

Two tests pin a flag for every handler: ``Handler.isolate_bad_rows`` in
``test_flush_isolation.py`` and ``Handler.hold_on_outage`` in ``test_flush_hold.py``. Each
keeps a table with one row per concrete handler, and each fails until a new handler has a
row, so the flag is chosen on purpose and never inherited by accident. Both read the
classes from here and run the same completeness check (``assert_table_has_every_handler``),
so the two tables cannot disagree about what a handler is.

Not a test module (no ``test_`` prefix): pytest does not collect it.
"""

from __future__ import annotations

import importlib
import inspect
import pkgutil
from collections.abc import Collection

import handlers
from channel_registry import (
    EXACT_CHANNEL_NAMES,
    PREFIX_CHANNEL_NAMES,
    handler_class_for_channel,
)
from config import _LOTTERY_TICKERS
from handlers.base import Handler


def handler_classes() -> dict[str, type[Handler]]:
    """Every concrete ``Handler`` subclass defined in ``src/handlers/``, by dotted name.

    Imports each module there, so a handler no other import reached is still found,
    then walks the subclasses. A class counts when its module is under ``handlers.``
    and it is not abstract: that drops test doubles such as ``_Recording``, which live
    in test modules, and the intermediate ``NightHoldHandler``.
    """
    for module in pkgutil.iter_modules(handlers.__path__):
        importlib.import_module(f"handlers.{module.name}")
    found: dict[str, type[Handler]] = {}
    pending = list(Handler.__subclasses__())
    while pending:
        cls = pending.pop()
        pending.extend(cls.__subclasses__())
        if cls.__module__.startswith("handlers.") and not inspect.isabstract(cls):
            found[f"{cls.__module__}.{cls.__qualname__}"] = cls
    return found


def registered_handler_names() -> set[str]:
    """Dotted names of every class ``channel_registry`` can give ``main._build_handlers``.

    The registry keeps no list of its per-ticker channels, so this asks it about the
    channels a deployment can name: each exact name, and each prefix with every ticker
    the three shorthands expand over (``_LOTTERY_TICKERS``, which holds SPY, SPXW and
    QQQ, the ones it routes to Interval B/A classes by exact name) and SPX, the ticker
    ``periscope:`` takes.
    """
    channels = set(EXACT_CHANNEL_NAMES)
    channels |= {
        f"{prefix}{ticker}"
        for prefix in PREFIX_CHANNEL_NAMES
        for ticker in _LOTTERY_TICKERS | {"SPX"}
    }
    classes = (handler_class_for_channel(channel) for channel in channels)
    return {f"{cls.__module__}.{cls.__qualname__}" for cls in classes}


def assert_table_has_every_handler(table_keys: Collection[str], *, flag: str, ref: str) -> None:
    """Fail unless ``table_keys`` are exactly the concrete handler classes, and the registry
    can build no other.

    The body of both tables' completeness test. ``flag`` is the class attribute the table
    pins (``isolate_bad_rows``, ``hold_on_outage``) and ``ref`` the spec reference the failure
    message cites. Three ways to fail: a handler with no row (a new handler has to choose a
    value, with a reason), a row for a class that is no longer a concrete handler, and a class
    ``channel_registry`` can return that the scan cannot see.
    """
    found = handler_classes()
    keys = set(table_keys)

    new = sorted(found.keys() - keys)
    gone = sorted(keys - found.keys())
    if new:
        raise AssertionError(f"choose {flag} for {new} and add a row, with a reason ({ref})")
    if gone:
        raise AssertionError(
            f"{gone} are in the table but are no longer concrete handlers: drop the rows"
        )

    # The scan reads ``src/handlers/`` and goes no deeper, so a handler defined anywhere
    # else would escape it. The registry is what ``main`` builds handlers from: whatever
    # it can return must be among the classes found above.
    registered = registered_handler_names()
    # The exact-name entries are the ones no public list reaches: a guard that the
    # enumeration still gets to them.
    interval_ba = {f"handlers.interval_ba.{t}IntervalBAHandler" for t in ("SPY", "SPXW", "QQQ")}
    if not interval_ba <= registered:
        raise AssertionError("the enumeration no longer reaches the exact-name entries")
    outside = sorted(registered - found.keys())
    if outside:
        raise AssertionError(
            f"{outside} can be built from channel_registry but are abstract or sit outside "
            f"src/handlers/, where the {flag} table cannot see them ({ref})"
        )
