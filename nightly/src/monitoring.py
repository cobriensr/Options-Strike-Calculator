"""Sentry for the nightly job: init, the event scrubber and the per-day, per-step,
refit-decision and forward-test reports.

Nothing that leaves through Sentry may carry market data or a credential (review
finding b11). The leak paths, and what closes each:
- Frame locals: uw_client frames hold the signed storage URL, and tape_convert frames
  hold raw tape bytes. `include_local_variables=False`, and `scrub_event` drops
  `vars` from every frame that still carries them, threads included.
- Signed URLs: httpx logs every request line at INFO, and the SDK's httpx
  integration puts the raw query in a breadcrumb's `http.query`. `scrub_event`
  strips the query from every URL anywhere in the event and drops those keys.
- Data-library error text quotes values: polars, pyarrow and DuckDB quote cells, psycopg2's
  `DETAIL: Failing row contains (...)` quotes a row and its connect errors name the Neon
  host. So the value of an exception from one of those libraries, or raised with one of
  their frames on its stack (a callback they call), is replaced. A builtin raised by C
  code directly under first-party code has no such frame and is only cut (below), so a
  step must not let a raw conversion error escape (see steps.py).
- Anything else is cut to MAX_EXCEPTION_VALUE characters.

Every Sentry event is an explicit capture: the logging integration records
breadcrumbs only, never events, so a run that logs and captures a failure sends it once.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Mapping, Sequence
from typing import Any, Literal

import sentry_sdk
from sentry_sdk.integrations.logging import LoggingIntegration

from constants import FORWARD_CHECK_STEP_NAME, REFIT_STEP_NAME
from steps import StepOutcome
from tape_job import RELAND_IDENTICAL, DayOutcome

log = logging.getLogger(__name__)

RefitNotice = Literal[
    "promoted", "passed", "rejected", "candidate_rejected", "off_version", "deferred"
]
# The two kinds `research_ledger.forward.notice_for` returns. Spelled here: main imports
# this module at load, and no module it imports then may import a step's dependencies.
ForwardNotice = Literal["due", "overdue"]

DATA_LIBRARY_REDACTED = "<redacted data-library message>"
MAX_EXCEPTION_VALUE = 300
# Root packages whose exceptions quote data. A polars runtime ships as `_polars_*`. DuckDB's
# exception classes live in its C extension `_duckdb`; `duckdb` is the Python layer over it.
_DATA_LIBRARY_ROOTS = frozenset(
    {"polars", "pandas", "pyarrow", "numpy", "psycopg2", "duckdb", "_duckdb"}
)
# Statuses that are expected now and then (UW posts late; old days age out).
_WARNING_STATUSES = frozenset({"not_posted", "unavailable"})
# A URL up to its query or fragment, which is dropped. The run before `?` is bounded
# and possessive, so each candidate scans at most 2 KiB; a real path is far shorter.
_URL_QUERY = re.compile(r"(https?://[^\s?#'\"<>]{0,2048}+)[?#][^\s'\"<>]*+", re.IGNORECASE)
# Breadcrumb data keys where the SDK's HTTP integrations keep the raw query.
_QUERY_KEYS = frozenset({"http.query", "http.fragment"})
_FRAME_DROP_KEYS = _QUERY_KEYS | {"vars"}
# The refit notices (plan D9): a closed set of titles and the level each one sends at.
_REFIT_NOTICES: dict[RefitNotice, tuple[str, Literal["warning", "error"]]] = {
    "promoted": ("nightly refit promoted", "warning"),
    "passed": ("nightly refit passed; promotion disabled", "warning"),
    "rejected": ("nightly refit rejected", "error"),
    "candidate_rejected": ("nightly refit candidate rejected", "error"),
    # Fires whose score_version is not the active one (a seed fallback after a promotion, or
    # a by-hand undo): a repair for the owner, not a refit failure.
    "off_version": ("nightly refit fires scored by another version", "warning"),
    # A passing shadow whose promotion was deferred on three nights running.
    "deferred": ("nightly refit promotion deferred repeatedly", "error"),
}
# The forward-test notices: a closed set of titles and the level each one sends at.
_FORWARD_NOTICES: dict[ForwardNotice, tuple[str, Literal["warning", "error"]]] = {
    "due": ("research forward test due", "warning"),
    "overdue": ("research forward test overdue", "error"),
}


def init_sentry(dsn: str | None) -> None:
    """Start the SDK with the scrubber; without a DSN, Sentry stays off."""
    if not dsn:
        log.info("SENTRY_DSN not set; Sentry disabled")
        return
    # Trap: sentry-sdk 2.73 deprecates send_default_pii in favour of data_collection,
    # and a data_collection dict, once given, overrides both options below. A migration
    # to it must set stack_frame_variables=False and user_info=False, or frame locals
    # (signed URLs, raw tape bytes) start reaching Sentry.
    sentry_sdk.init(
        dsn=dsn,
        server_name="nightly",
        include_local_variables=False,
        send_default_pii=False,
        traces_sample_rate=0,
        before_send=scrub_event,
        integrations=[LoggingIntegration(level=logging.INFO, event_level=None)],
    )
    sentry_sdk.set_tag("service", "nightly")


def scrub_event(event: dict[str, Any], hint: dict[str, Any]) -> dict[str, Any] | None:
    """`before_send`: the event with data-library text, URL queries and frame locals
    removed and exception values cut to MAX_EXCEPTION_VALUE characters.

    A chained exception (`__cause__`, `__context__`) is its own entry in
    `exception.values`, so each link is checked on its own.

    The SDK also calls this for cron check-ins, which pass through unchanged. If it
    raised, the SDK would drop the event, so it only reads shapes it checks for.
    """
    scrubbed: dict[str, Any] = _scrubbed_copy(event)
    for value in _values_of(scrubbed.get("exception")):
        text = value.get("value")
        if _from_data_library(value):
            value["value"] = DATA_LIBRARY_REDACTED
        elif isinstance(text, str):
            value["value"] = text[:MAX_EXCEPTION_VALUE]
    return scrubbed


def report_outcome(outcome: DayOutcome) -> None:
    """One Sentry message for a day that didn't land, that landed with warnings, or
    that was re-landed.

    The title names the status only, one of a closed set; the day and status are
    tags, and `detail` (a kind, class name or fixed phrase), `reason` (log-safe by
    contract, see DayOutcome) and the warnings (window edges, ratios and fixed
    phrases) go in extra. None of them carries a tape value.
    """
    tags = {"day": outcome.day.isoformat(), "status": outcome.status}
    if outcome.status == "landed":
        if outcome.warnings:
            sentry_sdk.capture_message(
                "nightly tape day landed with warnings",
                level="warning",
                tags=tags,
                extras={"warnings": list(outcome.warnings)},
            )
        return
    if outcome.status == "relanded":
        # Every re-land, warnings or not: the healthy rate is about zero. The same
        # content under a new ETag gets its own title, since it suggests ETag churn.
        # The fingerprint names the day, so each re-land opens, and alerts as, its own
        # issue instead of adding an event to one old issue.
        identical = RELAND_IDENTICAL in outcome.warnings
        sentry_sdk.capture_message(
            "nightly re-land identical content" if identical else "nightly tape day relanded",
            level="warning",
            tags=tags,
            extras={"warnings": list(outcome.warnings)},
            fingerprint=[
                "nightly-tape-day",
                "relanded",
                "identical content" if identical else "",
                outcome.day.isoformat(),
            ],
        )
        return
    # One issue per status and failure kind, so a new kind opens a new issue. A marker
    # is permanent, so each one also names its day: it opens, and alerts as, its own.
    fingerprint = ["nightly-tape-day", outcome.status, outcome.detail]
    if outcome.status == "unavailable":
        fingerprint.append(outcome.day.isoformat())
    sentry_sdk.capture_message(
        f"nightly tape day {outcome.status}",
        level="warning" if outcome.status in _WARNING_STATUSES else "error",
        tags=tags,
        extras={
            "detail": outcome.detail,
            "reason": outcome.reason,
            "warnings": list(outcome.warnings),
        },
        fingerprint=fingerprint,
    )


def report_step(outcome: StepOutcome) -> None:
    """One Sentry message for a step that was skipped, failed without raising, or
    finished with work left. A clean step sends nothing, and neither does one that
    raised: run_steps already sent that exception.

    The title names the status only, one of a closed set; the step and status are
    tags, `counts` (names and ints) go in the `step_counts` context and `detail` (a
    fixed phrase) in extra. The SDK trims a dict in `extra` to its first 10 keys
    (MAX_DATABAG_BREADTH), which would drop 5 of lottery-refit's 15 counts, and it
    does not trim a context.
    The fingerprint is the step, status and detail, so a step that repeats the same
    reason night after night stays one issue, and a new reason opens its own. One
    issue still mails every night: the project auto-resolves an issue after 12 quiet
    hours, and alert rule 6262727 mails when it opens and again when it regresses.
    """
    if outcome.status == "ok" or (outcome.status == "failed" and outcome.error is not None):
        return
    sentry_sdk.capture_message(
        f"nightly step {outcome.status}",
        level="warning" if outcome.status == "partial" else "error",
        tags={"step": outcome.name, "status": outcome.status},
        contexts={"step_counts": dict(outcome.counts)},
        extras={"detail": outcome.detail},
        fingerprint=["nightly-step", outcome.name, outcome.status, outcome.detail],
    )


def report_refit(
    kind: RefitNotice,
    *,
    version: str,
    reasons: Sequence[str],
    extras: Mapping[str, int | float | str | list[str]],
) -> None:
    """One Sentry message for a refit event the owner must see: a promotion, a pass while
    promotion is disabled, a rejection (after its shadow, or at creation), fires left on a
    version other than the active one (`off_version`, which names the ACTIVE version), or a
    promotion deferred three nights running (`deferred`, which names the shadow). One
    rejection never comes here: a shadow that only loses to live by a near-tie
    (`refit_step`).

    The title is one of six fixed phrases and names neither the version nor a reason.
    Alert rule 6262727 mails a new issue at any level, so the fingerprint decides which
    events share one. A creation rejection groups by its FIRST reason, in the order the
    caller gives them; every other kind names its version. Sharing an issue does not
    quiet a nightly streak: the project auto-resolves an issue after 12 quiet hours, the
    next night's event regresses it, and the rule mails a regression too. The one
    expected streak, a young and complete training window, is never reported
    (`refit_step`).

    `extras` are aggregates only: counts, rho values, share ratios, feed cutoffs and the
    labels of flipped signs. Never a ticker-level row, a weight or a fire. `reasons` is
    added to them under its own key and wins over a caller's key of that name. All of
    them go in the `refit` context, not in `extra`, which the SDK trims to its first 10
    keys (MAX_DATABAG_BREADTH). A NaN or infinite number goes out as text (the SDK's
    serializer does that).
    """
    title, level = _REFIT_NOTICES[kind]
    if kind == "candidate_rejected":
        if not reasons:
            raise ValueError("a rejected candidate needs a reason: it is the fingerprint")
        fingerprint = ["nightly-refit", kind, reasons[0]]
    else:
        fingerprint = ["nightly-refit", kind, version]
    sentry_sdk.capture_message(
        title,
        level=level,
        # `service` is also set globally by init_sentry; naming it here keeps the notice
        # routable (rule 6262727) whatever scope it is captured under.
        tags={"service": "nightly", "step": REFIT_STEP_NAME, "refit": kind, "version": version},
        contexts={"refit": {**extras, "reasons": list(reasons)}},
        fingerprint=fingerprint,
    )


def report_forward(
    kind: ForwardNotice, *, study: str, plan_id: str, eligible: int, n_sessions: int
) -> None:
    """One Sentry message that a locked plan's forward test is due, or overdue: the owner
    runs it from the plan's checkout.

    The title is one of two fixed phrases. The fingerprint is the study, plan and kind, so
    each plan's `due` and `overdue` are two issues. Alert rule 6262727 mails an issue when
    it opens, and again when a later event regresses it after the project's 12-hour
    auto-resolve, which is how a repeated `overdue` mails. `eligible` and `n_sessions` are
    session counts, never market data.
    """
    title, level = _FORWARD_NOTICES[kind]
    sentry_sdk.capture_message(
        title,
        level=level,
        tags={"service": "nightly", "step": FORWARD_CHECK_STEP_NAME},
        contexts={
            "research_forward": {
                "study": study,
                "plan_id": plan_id,
                "eligible": eligible,
                "n_sessions": n_sessions,
            }
        },
        fingerprint=["research-forward", study, plan_id, kind],
    )


def _values_of(container: object) -> list[dict[str, Any]]:
    """The dict items of `container["values"]`, the SDK's list wrapper."""
    if not isinstance(container, dict):
        return []
    values = container.get("values")
    if not isinstance(values, list):
        return []
    return [v for v in values if isinstance(v, dict)]


def _frames(value: dict[str, Any]) -> list[dict[str, Any]]:
    stacktrace = value.get("stacktrace")
    if not isinstance(stacktrace, dict):
        return []
    frames = stacktrace.get("frames")
    if not isinstance(frames, list):
        return []
    return [f for f in frames if isinstance(f, dict)]


def _from_data_library(value: dict[str, Any]) -> bool:
    """A data-library exception class, or any exception with a data-library frame
    anywhere in its stack.

    Not just the innermost frame: a callback that a library calls (polars
    `map_elements`, pandas `apply`) raises a builtin such as `int()`'s ValueError from
    our own lambda, with the library's frames above it, and its text quotes the cell.
    """
    if _is_data_library_module(value.get("module")):
        return True
    return any(_is_data_library_module(frame.get("module")) for frame in _frames(value))


def _is_data_library_module(module: object) -> bool:
    if not isinstance(module, str):
        return False
    root = module.split(".", 1)[0]
    return root in _DATA_LIBRARY_ROOTS or root.startswith("_polars")


def _scrubbed_copy(value: Any, *, frame: bool = False) -> Any:
    """A copy of `value` with every URL's query and fragment removed from its strings,
    the `http.query` / `http.fragment` keys dropped from its dicts, and `vars` dropped
    from every dict in a `frames` list (exception, thread or any other stacktrace)."""
    if isinstance(value, str):
        return _URL_QUERY.sub(r"\1", value)
    if isinstance(value, dict):
        drop = _FRAME_DROP_KEYS if frame else _QUERY_KEYS
        return {
            k: _scrubbed_copy(v, frame=k == "frames") for k, v in value.items() if k not in drop
        }
    if isinstance(value, list):
        return [_scrubbed_copy(v, frame=frame) for v in value]
    return value
