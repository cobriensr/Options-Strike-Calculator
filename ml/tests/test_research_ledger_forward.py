"""The forward test's shared session rule (`research_ledger.forward`).

Which sessions are eligible after a lock, where a candidate's set stops or starves,
when a plan is due, and how a stored plan's forward terms are read. Every date,
name and number here is made up. Nothing reaches R2, a database or the network.
"""

from __future__ import annotations

import ast
import json
import sys
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from research_ledger import forward
from research_ledger import plan as plan_module
from research_ledger.store import LedgerError

WEEK = (date(2027, 1, 5), date(2027, 1, 6), date(2027, 1, 7))


def at(*parts: int) -> datetime:
    return datetime(*parts, tzinfo=UTC)


def some_days(count: int) -> list[date]:
    return [date(2027, 1, 4) + timedelta(days=i) for i in range(count)]


def counted(*trades: int) -> list[tuple[date, int]]:
    return list(zip(some_days(len(trades)), trades, strict=True))


# ── the eligible sessions ───────────────────────────────────────────────────


def test_session_open_is_0930_new_york_in_both_seasons() -> None:
    winter = forward.session_open(date(2027, 1, 5))
    summer = forward.session_open(date(2027, 7, 6))

    assert (winter, summer) == (at(2027, 1, 5, 14, 30), at(2027, 7, 6, 13, 30))
    assert (winter.tzinfo, summer.tzinfo) == (UTC, UTC)


def test_lock_day_is_the_new_york_date() -> None:
    assert forward.lock_day(at(2027, 1, 6, 3, 0)) == date(2027, 1, 5)
    assert forward.lock_day(at(2027, 7, 7, 3, 30)) == date(2027, 7, 6)


def test_a_lock_mid_session_excludes_that_session() -> None:
    eligible = forward.eligible_sessions(at(2027, 1, 5, 15, 0), WEEK)

    assert eligible == (date(2027, 1, 6), date(2027, 1, 7))


def test_a_lock_at_the_open_exactly_excludes_that_session() -> None:
    assert forward.eligible_sessions(at(2027, 1, 5, 14, 30), WEEK) == WEEK[1:]


def test_a_lock_before_the_open_includes_that_session() -> None:
    assert forward.eligible_sessions(at(2027, 1, 5, 14, 29, 59), WEEK) == WEEK


def test_a_weekend_lock_starts_on_monday() -> None:
    days = (date(2027, 1, 8), date(2027, 1, 11), date(2027, 1, 12))

    eligible = forward.eligible_sessions(at(2027, 1, 9, 15, 0), days)  # a Saturday

    assert eligible == (date(2027, 1, 11), date(2027, 1, 12))


def test_a_lock_across_the_dst_change() -> None:
    days = (date(2027, 3, 12), date(2027, 3, 15), date(2027, 3, 16))

    # 09:31 EDT on the first Monday of daylight time.
    assert forward.eligible_sessions(at(2027, 3, 15, 13, 31), days) == days[2:]
    # 09:31 EST on the Friday before it.
    assert forward.eligible_sessions(at(2027, 3, 12, 14, 31), days) == days[1:]


def test_eligible_sessions_are_ascending_and_deduplicated() -> None:
    given = (WEEK[2], WEEK[0], WEEK[2], WEEK[1])

    assert forward.eligible_sessions(at(2027, 1, 5, 12, 0), given) == WEEK


def test_naive_datetimes_are_refused() -> None:
    naive = datetime(2027, 1, 5, 9, 30)

    with pytest.raises(ValueError, match="time zone"):
        forward.lock_day(naive)
    with pytest.raises(ValueError, match="time zone"):
        forward.eligible_sessions(naive, WEEK)
    # No day to compare it with, so only a check of the argument itself refuses it.
    with pytest.raises(ValueError, match="time zone"):
        forward.eligible_sessions(naive, ())


# ── the set ─────────────────────────────────────────────────────────────────


def test_set_completes_at_the_first_session_reaching_both_floors() -> None:
    counts = counted(2, 0, 2, 0, 1)
    expected = forward.ForwardSet("complete", tuple(some_days(5)), 3, 5)

    assert forward.select_set(counts, n_sessions=3, min_trades=5) == expected
    longer = counted(2, 0, 2, 0, 1, 4)
    assert forward.select_set(longer, n_sessions=3, min_trades=5) == expected


def test_trades_floor_keeps_the_set_open() -> None:
    found = forward.select_set(counted(1, 1, 8), n_sessions=2, min_trades=10)

    assert found == forward.ForwardSet("complete", tuple(some_days(3)), 3, 10)


def test_set_starves_after_twice_n_sessions() -> None:
    found = forward.select_set(counted(0, 0, 0, 0, 9), n_sessions=2, min_trades=1)

    assert found == forward.ForwardSet("starved", tuple(some_days(4)), 0, 0)


def test_a_set_completing_on_its_last_session_before_starving_is_complete() -> None:
    found = forward.select_set(counted(0, 0, 1, 1), n_sessions=2, min_trades=1)

    assert found == forward.ForwardSet("complete", tuple(some_days(4)), 2, 2)


def test_set_is_growing_when_the_sessions_run_out() -> None:
    found = forward.select_set(counted(2, 0), n_sessions=3, min_trades=5)
    none_yet = forward.select_set([], n_sessions=3, min_trades=5)

    assert found == forward.ForwardSet("growing", tuple(some_days(2)), 1, 2)
    assert none_yet == forward.ForwardSet("growing", (), 0, 0)


D1, D2 = some_days(2)


@pytest.mark.parametrize(
    "counts",
    [
        pytest.param([(D2, 1), (D1, 1)], id="out-of-order"),
        pytest.param([(D1, 1), (D1, 1)], id="a-session-twice"),
        pytest.param([(D1, -1)], id="negative"),
        pytest.param([(D1, 1.5)], id="a-fraction"),
        pytest.param([(D1, True)], id="a-bool"),
        # The first pair already completes the set; the rest is checked all the same.
        pytest.param([(D1, 9), (D2, -1)], id="negative-after-completion"),
    ],
)
def test_counts_out_of_order_or_negative_are_refused(counts) -> None:
    with pytest.raises(ValueError, match="^counts: "):
        forward.select_set(counts, n_sessions=1, min_trades=1)


# ── due, overdue, stuck ─────────────────────────────────────────────────────


def test_notice_is_due_once_then_overdue_then_none() -> None:
    expected = {
        39: None,
        40: "due",
        41: None,
        42: None,
        43: None,
        44: None,
        45: "overdue",
        60: "overdue",
        85: "overdue",
        86: None,
    }

    assert {count: forward.notice_for(count, 40) for count in expected} == expected


def test_sessions_after_counts_the_eligible_sessions_that_follow() -> None:
    eligible = some_days(12)
    before_all = eligible[0] - timedelta(days=1)

    counted = [
        forward.sessions_after(day, eligible)
        for day in (before_all, eligible[0], eligible[2], eligible[-1])
    ]

    assert counted == [12, 11, 9, 0]


def test_stuck_counts_sessions_closed_after() -> None:
    eligible = some_days(12)
    first, second, third = eligible[:3]

    # Ten sessions closed after the second, nine after the third.
    assert forward.stuck({second, third}, eligible) == (second,)
    assert forward.stuck([second, first], eligible) == (first, second)


# ── a stored plan's forward terms ───────────────────────────────────────────

PLAN_YAML = """\
study: demo-study
plan_id: demo-v2
supersedes: SUPERSEDES
related_studies: []
question: Is any of this made up?
hypothesis: {statement: All of it is made up., direction: above}
population: {description: Made-up alerts., code_ref: "ml/src/demo/load.py:load"}
windows:
  tune: {start: 2026-01-05, end: 2026-03-31}
  holdout: null
  forward: {n_sessions: 41, min_trades: 33, fill_check: made-up-check}
outcome: {definition: realized-nonnegative, exit_policy: made up}
variants: {space: {}, max_variants: 1}
rivals: []
seeds: [1]
verdict: {rule: rate_above, thresholds: {min_rate: 0.5, min_n: 41}}
params: {}
code: [ml/src/demo/]
"""


@pytest.mark.parametrize("supersedes", [None, "demo-v1"])
def test_forward_terms_reads_a_stored_plan(supersedes) -> None:
    # The record `lock` writes, after the trip through JSON that storing it takes.
    text = PLAN_YAML.replace("SUPERSEDES", supersedes or "null")
    written = plan_module.plan_object(
        plan_module.parse_plan(text),
        text,
        "0" * 40,
        "made-up signature",
        claudecode=None,
        client_time_utc="2027-01-04T15:00:00+00:00",
    )
    record = json.loads(json.dumps(written))

    terms = forward.forward_terms(record, study="demo-study", plan_id="demo-v2")

    assert terms == forward.ForwardTerms(
        study="demo-study",
        plan_id="demo-v2",
        n_sessions=41,
        min_trades=33,
        fill_check="made-up-check",
        supersedes=supersedes,
    )


DROP = object()
FORWARD = "plan.windows.forward"


def a_record() -> dict[str, Any]:
    terms = {"n_sessions": 41, "min_trades": 33, "fill_check": "made-up-check"}
    return {
        "study": "demo-study",
        "plan_id": "demo-v2",
        "plan": {"supersedes": None, "windows": {"forward": terms}},
    }


def changed(path: str, value: Any) -> dict[str, Any]:
    """`a_record()` with the field at the dotted `path` replaced, or dropped."""
    record = a_record()
    *parents, last = path.split(".")
    node = record
    for key in parents:
        node = node[key]
    if value is DROP:
        del node[last]
    else:
        node[last] = value
    return record


def values_in(value: Any) -> list[Any]:
    """Every value of a record that is not itself a mapping or a list."""
    if isinstance(value, dict):
        value = list(value.values())
    if isinstance(value, list):
        return [found for item in value for found in values_in(item)]
    return [value]


@pytest.mark.parametrize(
    "record, field",
    [
        pytest.param(changed("study", "other-study"), "study", id="wrong-study"),
        pytest.param(changed("plan_id", "demo-v9"), "plan_id", id="wrong-plan-id"),
        pytest.param(changed(FORWARD, DROP), FORWARD, id="no-forward"),
        pytest.param(
            changed(f"{FORWARD}.n_sessions", True),
            f"{FORWARD}.n_sessions",
            id="n-sessions-a-bool",
        ),
        pytest.param(
            changed(f"{FORWARD}.n_sessions", "40"),
            f"{FORWARD}.n_sessions",
            id="n-sessions-text",
        ),
        pytest.param(
            changed("plan.supersedes", "Not An Id"),
            "plan.supersedes",
            id="supersedes-not-an-id",
        ),
        pytest.param([a_record()], "the plan object", id="a-list-for-the-record"),
        pytest.param(changed("study", DROP), "study", id="no-study"),
        pytest.param(changed("plan", "not-a-mapping"), "plan", id="plan-text"),
        pytest.param(
            changed("plan.windows", ["not-a-mapping"]),
            "plan.windows",
            id="windows-a-list",
        ),
        pytest.param(
            changed(f"{FORWARD}.min_trades", 33.0),
            f"{FORWARD}.min_trades",
            id="min-trades-a-float",
        ),
        pytest.param(
            changed(f"{FORWARD}.fill_check", DROP),
            f"{FORWARD}.fill_check",
            id="no-fill-check",
        ),
        pytest.param(
            changed(f"{FORWARD}.fill_check", 7),
            f"{FORWARD}.fill_check",
            id="fill-check-a-number",
        ),
        pytest.param(
            changed("plan.supersedes", DROP), "plan.supersedes", id="no-supersedes"
        ),
        pytest.param(
            changed("plan.supersedes", 7),
            "plan.supersedes",
            id="supersedes-a-number",
        ),
        pytest.param(
            changed("plan.supersedes", "demo-v1\n"),
            "plan.supersedes",
            id="supersedes-with-a-newline",
        ),
    ],
)
def test_forward_terms_refuses_a_mismatched_or_malformed_record(record, field) -> None:
    with pytest.raises(forward.ForwardTermsInvalid) as refused:
        forward.forward_terms(record, study="demo-study", plan_id="demo-v2")

    message = str(refused.value)
    assert isinstance(refused.value, LedgerError)
    assert message.startswith(f"{field}: ")
    assert [v for v in values_in(record) if v is not None and str(v) in message] == []


# ── the image boundary ──────────────────────────────────────────────────────


def test_forward_imports_only_the_standard_library_and_two_package_modules() -> None:
    tree = ast.parse(Path(forward.__file__).read_text(encoding="utf-8"))
    imported: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            dots = "." * node.level
            if node.module is None:
                imported.update(f"{dots}{alias.name}" for alias in node.names)
            else:
                imported.add(f"{dots}{node.module}")

    # A relative name starts with a dot, so its first part is never a stdlib name.
    outside = {
        name for name in imported if name.split(".")[0] not in sys.stdlib_module_names
    }
    assert ".store" in imported  # the walk sees the module's own relative imports
    assert outside <= {".constants", ".store"}
