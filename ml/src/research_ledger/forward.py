"""The forward test's shared session rule: which sessions count, and until when.

The ledger (forward runs and the report) and the nightly `research-forward-check`
step must count the sessions after a lock the same way, so both import this module.
The nightly image cannot import `plan.py`, which needs modules the image does not
carry, so a stored plan's forward terms are also read here, with the standard
library only.

A session is eligible when its 09:30 America/New_York open is strictly after the
lock. A set walks the eligible sessions in order. It is complete at the first one
where it holds both floors, and starves once it has walked `STARVED_FACTOR *
n_sessions` of them without that.

Nothing here loads a calendar or a plan file, or reaches R2: the caller passes the
calendar's days and the stored record. Errors name a field or an argument, never
its value.
"""

from __future__ import annotations

from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, time
from itertools import pairwise
from typing import Any, Literal
from zoneinfo import ZoneInfo

from . import constants
from .store import LedgerError

STARVED_FACTOR = 2  # a set starves after STARVED_FACTOR * n_sessions eligible sessions
STUCK_AFTER_SESSIONS = 10  # a pending session is stuck once this many closed after it
OVERDUE_AFTER_SESSIONS = 5  # due + this many sessions = overdue

SetState = Literal["complete", "growing", "starved"]
Notice = Literal["due", "overdue"]


class ForwardTermsInvalid(LedgerError):
    """A stored plan whose forward terms cannot be read. The message starts with the
    field's path and holds no value from the record."""


@dataclass(frozen=True)
class ForwardTerms:
    """What a stored plan fixes for its forward test."""

    study: str
    plan_id: str
    n_sessions: int
    min_trades: int
    fill_check: str
    supersedes: str | None


@dataclass(frozen=True)
class ForwardSet:
    """A set of sessions under the fixed rule, as far as it has been walked."""

    state: SetState
    sessions: tuple[date, ...]  # the set, in order
    with_trades: int
    trades: int


# ── a stored plan's forward terms ───────────────────────────────────────────


def _mapping(parent: Mapping[str, Any], key: str, path: str) -> Mapping[str, Any]:
    value = parent.get(key)
    if not isinstance(value, Mapping):
        raise ForwardTermsInvalid(f"{path}: must be a mapping")
    return value


def _whole(parent: Mapping[str, Any], key: str, path: str) -> int:
    value = parent.get(key)
    if type(value) is not int:  # a bool is an int subclass
        raise ForwardTermsInvalid(f"{path}: must be a whole number")
    return value


def forward_terms(
    record: Mapping[str, Any], *, study: str, plan_id: str
) -> ForwardTerms:
    """The forward terms of the plan object `record`, read from the key of `study`
    and `plan_id`.

    Shape only: the floors were checked at lock (`plan.check_policy`). Anything
    wrong raises `ForwardTermsInvalid`.
    """
    if not isinstance(record, Mapping):
        raise ForwardTermsInvalid("the plan object: must be a mapping")
    for field, expected in (("study", study), ("plan_id", plan_id)):
        if record.get(field) != expected:
            raise ForwardTermsInvalid(
                f"{field}: does not match the key the plan was read from"
            )
    plan = _mapping(record, "plan", "plan")
    windows = _mapping(plan, "windows", "plan.windows")
    terms = _mapping(windows, "forward", "plan.windows.forward")
    n_sessions = _whole(terms, "n_sessions", "plan.windows.forward.n_sessions")
    min_trades = _whole(terms, "min_trades", "plan.windows.forward.min_trades")
    fill_check = terms.get("fill_check")
    if not isinstance(fill_check, str):
        raise ForwardTermsInvalid("plan.windows.forward.fill_check: must be text")
    if "supersedes" not in plan:
        raise ForwardTermsInvalid("plan.supersedes: missing")
    supersedes = plan["supersedes"]
    if supersedes is not None and not (
        isinstance(supersedes, str) and constants.PLAN_ID_RE.fullmatch(supersedes)
    ):
        raise ForwardTermsInvalid("plan.supersedes: must be null or a plan id")
    return ForwardTerms(study, plan_id, n_sessions, min_trades, fill_check, supersedes)


# ── the eligible sessions ───────────────────────────────────────────────────


def _new_york() -> ZoneInfo:
    # Built on use, not at import: ZoneInfo reads its zone file when it is made,
    # and importing the package reads no file.
    return ZoneInfo("America/New_York")


def _require_zone(locked_at: datetime) -> None:
    # Python would read a naive time as this machine's local time.
    if locked_at.utcoffset() is None:
        raise ValueError("locked_at: needs a time zone")


def session_open(day: date) -> datetime:
    """09:30 New York on `day`, as UTC."""
    return datetime.combine(day, time(9, 30), _new_york()).astimezone(UTC)


def lock_day(locked_at: datetime) -> date:
    """The New York date of the lock."""
    _require_zone(locked_at)
    return locked_at.astimezone(_new_york()).date()


def eligible_sessions(
    locked_at: datetime, trading_days: Sequence[date]
) -> tuple[date, ...]:
    """The `trading_days` that opened after the lock, ascending, each once."""
    _require_zone(locked_at)
    return tuple(sorted({day for day in trading_days if session_open(day) > locked_at}))


# ── the set, the notices ────────────────────────────────────────────────────


def select_set(
    counts: Sequence[tuple[date, int]], *, n_sessions: int, min_trades: int
) -> ForwardSet:
    """The set in `counts`, `(session, n_trades)` for consecutive eligible sessions.

    It ends `complete` at the first session where it holds `n_sessions` sessions
    with trades and `min_trades` trades, else `starved` at `STARVED_FACTOR *
    n_sessions` sessions, else `growing` with every session given. A session with
    no trades stays in the set. Raises `ValueError` unless the sessions are
    strictly ascending and each count is a whole number of at least 0.
    """
    if any(later <= earlier for (earlier, _), (later, _) in pairwise(counts)):
        raise ValueError("counts: sessions must be strictly ascending")
    if any(type(n_trades) is not int or n_trades < 0 for _, n_trades in counts):
        raise ValueError("counts: each n_trades must be a whole number of at least 0")
    walked: list[date] = []
    with_trades = trades = 0
    state: SetState = "growing"
    for session, n_trades in counts:
        walked.append(session)
        if n_trades:
            with_trades += 1
        trades += n_trades
        # Before the starvation test: both floors on the last session still counts.
        if with_trades >= n_sessions and trades >= min_trades:
            state = "complete"
            break
        if len(walked) >= STARVED_FACTOR * n_sessions:
            state = "starved"
            break
    return ForwardSet(state, tuple(walked), with_trades, trades)


def notice_for(eligible: int, n_sessions: int) -> Notice | None:
    """What a plan with `eligible` eligible sessions is told.

    `due` at exactly `n_sessions`, so once. `overdue` from
    `OVERDUE_AFTER_SESSIONS` later, up to that many past the longest a set can
    run; after that only the report carries it.
    """
    first = n_sessions + OVERDUE_AFTER_SESSIONS
    last = STARVED_FACTOR * n_sessions + OVERDUE_AFTER_SESSIONS
    if first <= eligible <= last:
        return "overdue"
    return "due" if eligible == n_sessions else None


def sessions_after(day: date, eligible: Sequence[date]) -> int:
    """How many sessions of `eligible` come after `day`."""
    return sum(later > day for later in eligible)


def stuck(pending: Collection[date], eligible: Sequence[date]) -> tuple[date, ...]:
    """The `pending` sessions that at least `STUCK_AFTER_SESSIONS` sessions of
    `eligible` come after, in order."""
    return tuple(
        day
        for day in sorted(pending)
        if sessions_after(day, eligible) >= STUCK_AFTER_SESSIONS
    )
