"""The enrichment step: fill Lottery Finder and Silent Boom outcomes from the tape lake.

Each night, after the tape job, it works every day that has outcome work in either table,
newest first, back to TAPE_START. The work is the shared enrich scripts' `select="all"`
set for the Full Tape: every fire the tape has not examined at the current OUTCOME_VERSION,
and for the flow inversion every fire dated NEW_RULE_FROM or later and below the current
INVERSION_VERSION. That makes it both the backstop for a day the closing crons missed and the
backfill of the outcome history, drained over the nights until no day has work left. The
inversion history is not redone: by the owner's decision a fire before NEW_RULE_FROM keeps the
value it holds, the old rule's or none, whatever INVERSION_VERSION is.

Order matters in two places:
- Both scripts are configured for the tape before the work days are listed, because
  `list_work_dates` reads the module's SOURCE_TAG when it runs.
- A day the tape job put in R2 tonight (`landed` or `relanded`) has its `outcome_tape_version`
  marker cleared first (both tables in one statement, so both clear or neither does),
  because its rows may carry the marker of the tape it replaced and the work set would never
  look at them again. A re-land the ETag probe found is `relanded`, but a day whose object
  was deleted by hand lands as `landed`, so both count. A first land has no markers, so for
  it the clear changes nothing. Only the marker is cleared, so the old outcomes stay until
  the new tape replaces them. Inversions are not reset: their work set is every fire from
  NEW_RULE_FROM on that is below the current INVERSION_VERSION, so a re-landed tape does not
  redo a fire already at it (a version bump does, from that date on), and clearing values is
  destructive. If the clear does not run that night (the
  statement fails, the step is skipped or raises before it, or the run is killed after the
  land) nothing is cleared, and the next night the tape job no longer reports the day, so its
  rows keep the old tape's outcomes until OUTCOME_VERSION is next bumped or someone clears
  the markers by hand.

A day with no landed tape waits (`days_waiting_tape`). A day with no landed tape that the tape
job marked unavailable (UW has no tape for it: never posted, or older than the token's window;
`fulltape/_unavailable/{day}.json`, which the tape job writes only on UW's own evidence and
warns about) is skipped instead and counted in `days_unavailable`, with one info line and no
alert: no tape will land for it, so its work would otherwise wait every night for good. A landed
tape wins over a marker. The markers are listed once, only on a night a day has no tape
(`tape_unavailable`, shared with interval-ba-tape); if that listing fails (logged by class
alone) every such day waits, as it did before the markers were read. For a landed day the step
fetches the tape (before opening a connection, so Neon never idles through a download; the
download is held to FETCH_DEADLINE_SECONDS, or to the step's deadline if that is nearer, a bound
checked between reads, so a stalled read can pass it and only the watchdog bounds the run), runs
both passes on one fresh connection, and counts the (table, day) pairs whose fires all came back
without an outcome (`null_days`) or mostly so (`low_days`, a count only), and the passes
that priced nothing (`unpriced_passes`, below). Pass 3, the ticker refit, never runs: the
ticker EMA is retired.

Failures: an Exception in a day (its download, its own connection, either pass, the shares
query) is counted in `days_failed`, sent once through `capture_exception` tagged with the
step and the day (`monitoring.scrub_event` cuts a data library's text), and the loop goes
on. A landed day whose file the scripts cannot find is the same case, so it fails the day.

A tape layout or chain format the scripts cannot read breaks the step in one of three ways,
and each has its own signal:
- A day raises: `days_failed`.
- A table-day whose fires hold no value from another writer comes back all-NULL, so the
  share of its fires with an outcome is 0: `null_days`.
- A pass prices nothing for fires that do hold a value (the feed's, which the tape keeps
  when it cannot price a fire): the share stays near 100% and `null_days` sees nothing, but
  every examined fire is marked and locked out of the work set. The inversion pass has no
  share at all. So a pass that wrote nothing and tagged ENRICH_UNPRICED_FLOOR rows or more is
  unpriced: `unpriced_passes`, counted in (pass, day) units. The lottery outcome pass counts
  what it kept and stamped, the silent boom pass the same, and the lottery flow pass what it
  tagged undefined (a day whose net flow is missing leaves its fires as `flow_input_missing`,
  not tagged by this pass, and is not flagged; a fire that an earlier pass tagged keeps that
  tag, version 1 included). A pass counts once it has returned, even if a later pass of the
  day raises.

The flow pass is judged only on a fresh day, one on which no fire is at the current
INVERSION_VERSION yet before the pass ran. Its work set is every fire of NEW_RULE_FROM or later
that is below that version, so a day from then on full of the old rule's values (version 1, or an
untagged cron value) is fresh: the pass redoes the whole day, and one that writes nothing is a
break. On a day some earlier pass already redid at the current version (a night that stopped
part-way, say) the work set is only what that pass left, fires it could not price either, and a
zero there is expected (2026-11-03..05, under the earlier blank-only work set, stamped 244, 322
and 430 and wrote none, and three such days stopped the step with 177 days left).
`inversions_resolved` counts the opposite set, the fires outside that work set (the ones already
at the current version, and every fire of a day before NEW_RULE_FROM), on the day's connection
before the lottery script runs; when it is not 0 the day is a leftover day, and a flow pass that
would have been unpriced is counted in `inversion_leftovers_unpriced` and logged, nothing more.
A day before NEW_RULE_FROM with any fire at all is therefore a leftover day: none of its fires is
in the work set, its flow pass has nothing to do and prices and tags nothing, and it is never
judged. The two outcome passes are judged on every day, so on a leftover day only they can trip.

A day the flow pass refuses because its recompute would blank more than MAX_LOST_VALUE_SHARE
of the values the day holds raises a LostValuesError out of the lottery script: it counts as
`days_failed` like any day's exception, the day is refused again every night, and three such
days stop the step. Only the flow pass wrote nothing: the day's outcome pass ran first and
committed, and set the day's `outcome_tape_version` markers. If the cause was the tape,
those outcomes came from the same bad tape, so once it is fixed the day's markers need
clearing too (README, "Re-trying a day, by hand only"). The exception also leaves the day's
connection block before the silent boom pass and the outcome-share query, so on a refused day
neither runs and the lottery pass's counts are not tallied, until the day passes.

The loop stops, leaving the rest as `days_left`, when `days_failed + null_days +
unpriced_passes` reaches ENRICH_MAX_DAY_FAILURES; each day would cost a download. A total
break trips all three passes on one fresh day when that day's silent boom pass tagged at least
ENRICH_UNPRICED_FLOOR alerts, so the step stops after that day, which limits the stamping to
one day. On a thinner silent boom day only the two lottery passes trip, which makes 2, and the
stop comes on the next broken day. On a leftover day the flow pass is not counted, so a total
break trips at most the two outcome passes and the stop comes on the next broken day. It also
stops when less than ENRICH_DAY_BUDGET_SECONDS is left. Only the setup is not a day's: a
failure of its connection, the marker UPDATE, the listing of the days or the listing of the
tape propagates to `run_steps`.

The step sends no share alert. The outcome check reports the last three sessions, so the
latest session would be reported twice, and a long backfill would send an email a day.

Status: `failed` if a day failed, came back all-NULL or had an unpriced pass, else `partial`
if days are left, else `ok`; the details are fixed phrases (they are part of the Sentry
fingerprint). A leftover day's flow pass is not an unpriced pass.

Logs carry one line per day: the date, a status word (`failed (<ExceptionClass>)`, else
`priced none` for a day with an unpriced pass, else `no outcomes` for a day with an all-NULL
pair, else `ok`), the day's non-zero counts and the seconds. A leftover flow pass shows as
`inversion_leftovers_unpriced=1` and leaves the status word alone. Never an exception's text
(it can carry the Neon host) or row data.

Import order: the lottery script before the silent boom one. The silent boom script puts
<repo>/ml/src first on sys.path, so a module there with the same name as one in scripts/ would
win over it. Importing the lottery script first keeps the scripts/ copy. ml/src holds no
enrich_lottery_outcomes.py today (the legacy copy is gone): the order guards against a
same-named module appearing there, and the image layout's collision test is the standing check.
"""

from __future__ import annotations

import logging
from collections.abc import Sequence
from datetime import date
from time import monotonic
from typing import TYPE_CHECKING

import sentry_sdk
from _tape_reader import FETCH_DEADLINE_SECONDS
from enrich_lottery_outcomes import TAPE_SOURCE, inversion_work_all
from enrich_lottery_outcomes import configure_archive as configure_lottery_archive
from enrich_lottery_outcomes import enrich_one_date as enrich_lottery_day
from enrich_lottery_outcomes import list_work_dates as list_lottery_work_dates
from enrich_silent_boom_outcomes import configure_archive as configure_silent_boom_archive
from enrich_silent_boom_outcomes import enrich_one_date as enrich_silent_boom_day
from enrich_silent_boom_outcomes import list_work_dates as list_silent_boom_work_dates

from constants import (
    ENRICH_CACHE_DIR,
    ENRICH_DAY_BUDGET_SECONDS,
    ENRICH_MAX_DAY_FAILURES,
    ENRICH_UNPRICED_FLOOR,
    TAPE_START,
)
from outcome_check import OUTCOME_TABLES, classify_share, outcome_shares
from resources import connect_db, open_reader
from steps import StepContext, StepResult
from tape_unavailable import unavailable_days

if TYPE_CHECKING:
    from _tape_reader import TapeReader
    from enrich_lottery_outcomes import DayResult as LotteryDayResult
    from enrich_silent_boom_outcomes import DayResult as SilentBoomDayResult
    from psycopg2.extensions import connection

log = logging.getLogger(__name__)

# The `step` tag on a day's exception: the name pipeline.STEPS registers this step under.
_STEP = "enrich-outcomes"
# Fixed phrases: they are part of the `nightly step failed` / `partial` fingerprint.
_FAILED_DETAIL = "a day failed or came back with no outcomes"
_PARTIAL_DETAIL = "days left for the next night"
# A landed day whose file the scripts did not find: the cache layout and the scripts'
# file pattern disagree, or the object vanished. Fixed, so no path or date reaches Sentry.
_MISSING_FILE = "landed tape missing from the enrich cache"

# (DayResult field, step count), per script. The two scripts name their fields differently.
_LOTTERY_COUNTS = (
    ("outcomes_written", "lottery_outcomes_written"),
    ("stamped_no_outcome", "lottery_stamped_no_outcome"),
    ("flow_written", "lottery_inversion_written"),
    ("flow_stamped_undefined", "lottery_inversion_stamped"),
    ("flow_input_missing", "lottery_inversion_input_missing"),
    ("outcomes_replaced", "lottery_outcomes_replaced"),
    ("outcomes_kept", "lottery_outcomes_kept"),
)
_SILENT_BOOM_COUNTS = (
    ("outcomes_written", "silent_boom_outcomes_written"),
    ("stamped_no_outcome", "silent_boom_stamped_no_outcome"),
    ("alerts_replaced", "silent_boom_outcomes_replaced"),
    ("alerts_kept", "silent_boom_outcomes_kept"),
)
# What one day adds to the night's counts, and then every count the step reports.
_DAY_COUNT_NAMES = (
    "null_days",
    "unpriced_passes",
    "inversion_leftovers_unpriced",
    "low_days",
    *(name for _, name in _LOTTERY_COUNTS),
    *(name for _, name in _SILENT_BOOM_COUNTS),
)
_COUNT_NAMES = (
    "days_processed",
    "days_waiting_tape",
    "days_unavailable",  # no tape, and the tape job marked the day unavailable: skipped
    "days_left",
    "days_failed",
    "tape_markers_reset",
    *_DAY_COUNT_NAMES,
)
# The tape job's statuses for a day it put in R2 tonight. A re-land that the ETag probe found
# is `relanded`; a day whose object was deleted by hand lands again as `landed`.
_LANDED_STATUSES = frozenset({"landed", "relanded"})

# One statement for every table, so the clearing is atomic on an autocommit connection: a
# data-modifying CTE per table, each a full UPDATE whatever the final SELECT reads, and
# `%(days)s` (one date[]) in each branch. The table names come only from OUTCOME_TABLES,
# never from input.
_RESET_MARKERS_SQL = (
    "WITH "
    + ", ".join(
        f"t{n} AS (UPDATE {table} SET outcome_tape_version = NULL "
        "WHERE date = ANY(%(days)s::date[]) AND outcome_tape_version IS NOT NULL RETURNING 1)"
        for n, table in enumerate(OUTCOME_TABLES)
    )
    + " SELECT "
    + " + ".join(f"(SELECT count(*) FROM t{n})" for n in range(len(OUTCOME_TABLES)))
)


# The fires of one day outside the flow pass's work set: the ones already at the current
# inversion version, and every fire of a day before NEW_RULE_FROM. The set is the script's own
# text for the Full Tape (every fire of NEW_RULE_FROM or later below INVERSION_VERSION, the
# date and the version written in, so this takes no extra parameter), so it has one definition
# and this is its exact complement (the script's `fetch_flow_unfilled` filters on the date and
# that text alone). The text is built here, at import, before the day's `configure_archive`
# runs, so the source is named, not read from the script's SOURCE_TAG. A constant, never input.
_INVERSIONS_RESOLVED_SQL = (
    "SELECT count(*) FROM lottery_finder_fires WHERE date = %s "
    f"AND NOT ({inversion_work_all(TAPE_SOURCE)})"
)


def reset_tape_markers(conn: connection, days: Sequence[date]) -> int:
    """Clear `outcome_tape_version` on the fires of `days` in both tables; the rows cleared.

    One statement, so both tables clear or neither does. Every row it clears is work again
    for the tape's guard, and stays work until a pass examines it.
    """
    if not days:
        return 0
    with conn.cursor() as cursor:
        # A list, never a tuple: psycopg2 adapts a tuple as a row, which `ANY(...::date[])` rejects.
        cursor.execute(_RESET_MARKERS_SQL, {"days": list(days)})
        (cleared,) = cursor.fetchone()
    return cleared


def inversions_resolved(conn: connection, day: str) -> int:
    """The lottery fires of `day` (ISO date) that are not in the flow pass's work set.

    These are the fires already at the current inversion version, written by a pass that ran
    before, and, for a day before NEW_RULE_FROM, every fire of the day (the pass is not run on
    them). Call it before the day's lottery pass: the pass's own writes would count too. A day
    where this is not 0 is a leftover day, whose flow work set holds only what that pass
    could not price, or nothing at all when the day is before NEW_RULE_FROM, so its flow pass is
    never judged (see the module docstring).
    """
    with conn.cursor() as cursor:
        cursor.execute(_INVERSIONS_RESOLVED_SQL, (day,))
        (resolved,) = cursor.fetchone()
    return resolved


def work_days(conn: connection, through: date) -> list[date]:
    """The days from TAPE_START through `through` with tape outcome work in either table.

    Newest first, each day once. Run after `configure_archive(…, "fulltape")` on both
    scripts: `list_work_dates` reads their SOURCE_TAG at call time.
    """
    since, until = TAPE_START.isoformat(), through.isoformat()
    found = set(list_lottery_work_dates(conn, "all", since, until))
    found.update(list_silent_boom_work_dates(conn, "all", since, until))
    return sorted((date.fromisoformat(day) for day in found), reverse=True)


def run(ctx: StepContext) -> StepResult:
    counts = dict.fromkeys(_COUNT_NAMES, 0)
    for configure in (configure_lottery_archive, configure_silent_boom_archive):
        configure(ENRICH_CACHE_DIR, "fulltape")
    landed = [outcome.day for outcome in ctx.tape if outcome.status in _LANDED_STATUSES]
    # One short connection for the setup; each day opens its own after its download.
    with connect_db(ctx.settings) as conn:
        counts["tape_markers_reset"] = reset_tape_markers(conn, landed)
        days = work_days(conn, ctx.last_session)
    if days:
        _enrich_days(ctx, days, counts)
    return _result(counts)


def _enrich_days(ctx: StepContext, days: Sequence[date], counts: dict[str, int]) -> None:
    """Work `days` (newest first) until the budget, the failure cap or the work runs out."""
    with open_reader(ctx.settings, ENRICH_CACHE_DIR) as reader:
        landed = reader.landed_days()
        unavailable = unavailable_days(ctx.settings, days, landed, "enrich")
        for position, day in enumerate(days):
            if _must_stop(ctx, counts):
                counts["days_left"] = len(days) - position
                return
            if day not in landed:
                _skip_missing_tape(day, day in unavailable, counts)
                continue
            _enrich_day(ctx, reader, day, counts)


def _skip_missing_tape(day: date, unavailable: bool, counts: dict[str, int]) -> None:
    """A day with no tape in R2: skipped, and counted as unavailable (the tape job marked it, no
    tape will land) or as waiting (it may yet land). Neither is an alert."""
    if unavailable:
        counts["days_unavailable"] += 1
        log.info("enrich %s marked unavailable by the tape job, skipped", day.isoformat())
    else:
        counts["days_waiting_tape"] += 1
        log.info("enrich %s waiting for the tape", day.isoformat())


def _must_stop(ctx: StepContext, counts: dict[str, int]) -> bool:
    """Less than a day's budget left, or the failure cap reached (failed days, all-NULL
    pairs and unpriced passes)."""
    broken = counts["days_failed"] + counts["null_days"] + counts["unpriced_passes"]
    return ctx.seconds_left() < ENRICH_DAY_BUDGET_SECONDS or broken >= ENRICH_MAX_DAY_FAILURES


def _enrich_day(ctx: StepContext, reader: TapeReader, day: date, counts: dict[str, int]) -> None:
    """One landed day: its counts join `counts` whether it finished or raised.

    The counts of the passes that returned are kept. A pass that raised reports none of its
    writes, though some may already be committed (the connection is autocommit).
    """
    iso = day.isoformat()
    started = monotonic()
    tally = dict.fromkeys(_DAY_COUNT_NAMES, 0)
    error: str | None = None
    try:
        _write_day(ctx, reader, day, tally)
    except Exception as exc:
        # The event is scrubbed in before_send; the log and the counts keep the class only.
        error = type(exc).__name__
        sentry_sdk.capture_exception(exc, tags={"step": _STEP, "day": iso})
    finally:
        reader.release(day)
    counts["days_failed" if error else "days_processed"] += 1
    for name, n in tally.items():
        counts[name] += n
    _log_day(iso, tally, error, monotonic() - started)


def _write_day(ctx: StepContext, reader: TapeReader, day: date, tally: dict[str, int]) -> None:
    iso = day.isoformat()
    # The download comes first: the connection must not idle through it.
    if reader.fetch_day(day, deadline=_fetch_deadline(ctx)) is None:
        raise RuntimeError(_MISSING_FILE)
    with connect_db(ctx.settings) as conn:
        # Before the lottery pass, whose own writes would otherwise count as resolved.
        resolved = inversions_resolved(conn, iso)
        lottery = enrich_lottery_day(conn, iso, select="all")
        _add_counts(tally, lottery, _LOTTERY_COUNTS)
        _add_lottery_unpriced(tally, lottery, resolved)
        _require_file(lottery)
        silent_boom = enrich_silent_boom_day(conn, iso, select="all")
        _add_counts(tally, silent_boom, _SILENT_BOOM_COUNTS)
        tally["unpriced_passes"] += _silent_boom_unpriced_passes(silent_boom)
        _require_file(silent_boom)
        for share in outcome_shares(conn, [day]):
            kind = classify_share(share)
            if kind == "null":
                tally["null_days"] += 1
            elif kind == "low":
                tally["low_days"] += 1


def _fetch_deadline(ctx: StepContext) -> float:
    """The deadline for one download: FETCH_DEADLINE_SECONDS from now, or the step's if sooner.

    ENRICH_DAY_BUDGET_SECONDS assumes a download of at most that long; without the bound a
    slow one could spend everything up to the step's deadline. "Now" is read off
    `ctx.seconds_left()`, the clock the step's own deadline is on.
    """
    now = ctx.deadline - ctx.seconds_left()
    return min(ctx.deadline, now + FETCH_DEADLINE_SECONDS)


def _add_counts(
    tally: dict[str, int],
    result: LotteryDayResult | SilentBoomDayResult,
    fields: Sequence[tuple[str, str]],
) -> None:
    for field_name, count_name in fields:
        tally[count_name] += getattr(result, field_name)


def _priced_none(written: int, tagged: int) -> int:
    """1 for a pass that wrote nothing and tagged ENRICH_UNPRICED_FLOOR rows or more, else 0.

    Rows tagged, not rows selected: tagging is what marks a fire examined.
    """
    return int(written == 0 and tagged >= ENRICH_UNPRICED_FLOOR)


def _add_lottery_unpriced(tally: dict[str, int], result: LotteryDayResult, resolved: int) -> None:
    """Add the lottery script's two passes that priced nothing, outcomes and flow.

    `resolved` is `inversions_resolved` for the day. The outcome pass is judged on every day.
    The flow pass counts as unpriced only on a fresh day (`resolved` 0); when a fire was
    already at the current version before it, its work set is that earlier pass's leftovers, a
    zero is expected, and it is counted apart, outside the failure cap.
    """
    tally["unpriced_passes"] += _priced_none(
        result.outcomes_written, result.outcomes_kept + result.stamped_no_outcome
    )
    flow = _priced_none(result.flow_written, result.flow_stamped_undefined)
    if resolved:
        tally["inversion_leftovers_unpriced"] += flow
    else:
        tally["unpriced_passes"] += flow


def _silent_boom_unpriced_passes(result: SilentBoomDayResult) -> int:
    """1 if the silent boom script's one pass priced nothing."""
    return _priced_none(result.outcomes_written, result.alerts_kept + result.stamped_no_outcome)


def _require_file(result: LotteryDayResult | SilentBoomDayResult) -> None:
    if result.archive_missing:
        raise RuntimeError(_MISSING_FILE)


def _log_day(iso: str, tally: dict[str, int], error: str | None, seconds: float) -> None:
    if error is not None:
        status = f"failed ({error})"
    elif tally["unpriced_passes"]:
        status = "priced none"  # not "ok": this day fails the step
    elif tally["null_days"]:
        status = "no outcomes"  # not "ok": this day fails the step
    else:
        status = "ok"
    shown = "".join(f" {name}={n}" for name, n in tally.items() if n)
    level = logging.INFO if status == "ok" else logging.WARNING
    log.log(level, "enrich %s %s%s in %.1fs", iso, status, shown, seconds)


def _result(counts: dict[str, int]) -> StepResult:
    if counts["days_failed"] or counts["null_days"] or counts["unpriced_passes"]:
        return StepResult("failed", counts, _FAILED_DETAIL)
    if counts["days_left"]:
        return StepResult("partial", counts, _PARTIAL_DETAIL)
    return StepResult("ok", counts)
