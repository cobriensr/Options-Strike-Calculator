"""The days the tape job marked unavailable, for the steps that wait on a day's tape.

A day UW has no tape for (never posted, or older than the token's window) will never land: the
tape job marks it unavailable in R2 (`fulltape/_unavailable/{day}.json`), only on UW's own
evidence, and sends its own warning when it does. A step that works the days with no tape yet
would count such a day as waiting every night for good. `unavailable_days` gives it the marked
days, so it can skip and count them apart (`days_unavailable`). `enrich-outcomes` and
`interval-ba-tape` use it the same way: a landed tape always wins over a marker (the step checks
`landed` first), the markers are listed only when some day has no tape, and a listing that fails
changes nothing.

Logs carry the exception's class only, never its text.
"""

from __future__ import annotations

import logging
from collections.abc import Collection, Sequence
from datetime import date

from config import Settings
from r2_store import R2Store

log = logging.getLogger(__name__)


def unavailable_days(
    settings: Settings, days: Sequence[date], landed: Collection[date], step: str
) -> set[date]:
    """The days the tape job marked unavailable in R2, listed only when a day of `days` has no
    tape in `landed`; empty otherwise. `step` is the caller's log prefix (`enrich`,
    `interval-ba`).

    The listing is a read of its own, so a failure of it (the client, the request) is not the
    step's: it is logged by class alone, and the result is empty, which makes every day with no
    tape wait, as it did before the markers were read.

    The client is R2Store's, built by `make_client`: botocore's default timeouts (60 s to connect,
    60 s to read) and retries, not the reader's 10 s connect timeout. An endpoint that stops
    answering in the seconds between the reader's listing and this one can hold the call for
    minutes before the failure is caught, and the days then find less than their budget left: the
    step ends `partial` with all of them as `days_left`. Accepted: it takes an outage in that
    window, and the next night starts over.
    """
    if all(day in landed for day in days):
        return set()
    try:
        return R2Store(settings).unavailable()
    except Exception as exc:
        # The class only: botocore's text carries the endpoint URL, which holds the R2 account id.
        log.warning("%s unavailable-day listing failed (%s)", step, type(exc).__name__)
        return set()
