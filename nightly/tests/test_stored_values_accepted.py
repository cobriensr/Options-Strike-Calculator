"""Tests for the accepted file of the nightly stored-values check. All data is made up."""

from __future__ import annotations

from datetime import date
from typing import get_args

import pytest

from stored_values_accepted import EXEMPTIONS, Accept, Broken, Exemptions, Restart
from stored_values_judge import Finding, Rule
from stored_values_tables import TABLES

SESSION = date(2026, 3, 4)
ADDED = date(2026, 3, 9)


def finding(**changes: str) -> Finding:
    """A made-up finding about one column of one group."""
    parts = {"table": "made_up_feed", "group": "AAA", "column": "price", "rule": "dead column"}
    return Finding(**(parts | changes), session=SESSION, note="made up")


def accept(**changes: str | None) -> Exemptions:
    """One `Accept` of the finding above, or of what `changes` says."""
    parts = {"table": "made_up_feed", "group": "AAA", "column": "price", "rule": "dead column"}
    return Exemptions(accepts=(Accept(**(parts | changes), reason="made up", added=ADDED),))


@pytest.mark.parametrize(
    ("changes", "silenced"),
    [
        pytest.param({}, True, id="its own"),
        pytest.param({"rule": "never negative"}, False, id="another rule"),
        pytest.param({"column": "volume"}, False, id="another column"),
        pytest.param({"column": ""}, False, id="the whole group"),
        pytest.param({"group": "BBB"}, False, id="another group"),
        pytest.param({"table": "made_up_daily"}, False, id="another table"),
    ],
)
def test_an_accept_silences_its_own_rule_and_column_and_no_other(
    changes: dict[str, str], silenced: bool
) -> None:
    assert accept().accepted(finding(**changes)) is silenced


@pytest.mark.parametrize("column", ["price", "volume", ""])
def test_no_column_in_an_accept_means_every_column(column: str) -> None:
    assert accept(column=None).accepted(finding(column=column))
    assert not accept(column=None).accepted(finding(column=column, group="BBB"))


@pytest.mark.parametrize("group", ["AAA", "BBB", "*", ""])
def test_no_group_in_an_accept_means_every_group(group: str) -> None:
    assert accept(group=None).accepted(finding(group=group))
    assert not accept(group=None).accepted(finding(group=group, column="volume"))


def test_an_empty_file_accepts_and_breaks_nothing() -> None:
    assert not Exemptions().accepted(finding())
    assert not Exemptions().is_broken("made_up_feed", "AAA", "price", SESSION)


def broken(group: str | None = "AAA", column: str | None = "price") -> Exemptions:
    first, last = date(2026, 3, 3), date(2026, 3, 5)
    return Exemptions(broken=(Broken("made_up_feed", column, group, first, last, "made up"),))


@pytest.mark.parametrize(
    ("session", "inside"),
    [
        (date(2026, 3, 2), False),
        (date(2026, 3, 3), True),
        (date(2026, 3, 5), True),
        (date(2026, 3, 6), False),
    ],
)
def test_a_broken_range_holds_both_its_ends(session: date, inside: bool) -> None:
    assert broken().is_broken("made_up_feed", "AAA", "price", session) is inside


@pytest.mark.parametrize(
    ("table", "group", "column"),
    [
        ("made_up_daily", "AAA", "price"),
        ("made_up_feed", "BBB", "price"),
        ("made_up_feed", "AAA", "volume"),
        ("made_up_feed", "AAA", ""),  # the group's own entry
    ],
)
def test_a_broken_range_covers_only_what_it_names(table: str, group: str, column: str) -> None:
    assert not broken().is_broken(table, group, column, SESSION)


@pytest.mark.parametrize(("group", "column"), [("AAA", "price"), ("BBB", ""), ("*", ""), ("", "x")])
def test_no_group_and_column_in_a_broken_range_mean_every_one(group: str, column: str) -> None:
    assert broken(group=None, column=None).is_broken("made_up_feed", group, column, SESSION)


# ---------------------------------------------------------------------------
# The file itself
# ---------------------------------------------------------------------------


def problems(exemptions: Exemptions) -> list[str]:
    """What is wrong with the entries of an accepted file."""
    entries = (*exemptions.accepts, *exemptions.restarts, *exemptions.broken)
    return [
        *(f"not a rule: {e.rule}" for e in exemptions.accepts if e.rule not in get_args(Rule)),
        *(f"not a table: {e.table}" for e in entries if e.table not in TABLES),
        *(f"no reason: {e.table}" for e in entries if not e.reason.strip()),
    ]


def test_every_entry_in_the_file_is_sound() -> None:
    assert problems(EXEMPTIONS) == []


@pytest.mark.parametrize(
    "unsound",
    [
        pytest.param(
            Exemptions(accepts=(Accept("flow_data", None, None, "no such", "made up", ADDED),)),
            id="an accept of no rule",
        ),
        pytest.param(
            Exemptions(accepts=(Accept("made_up", None, None, "no rows", "made up", ADDED),)),
            id="an accept of no table",
        ),
        pytest.param(
            Exemptions(accepts=(Accept("flow_data", None, None, "no rows", "", ADDED),)),
            id="an accept without a reason",
        ),
        pytest.param(
            Exemptions(restarts=(Restart("made_up", None, None, ADDED, "made up", ADDED),)),
            id="a restart of no table",
        ),
        pytest.param(
            Exemptions(broken=(Broken("flow_data", None, None, ADDED, ADDED, " "),)),
            id="a broken range without a reason",
        ),
    ],
)
def test_an_unsound_entry_is_caught(unsound: Exemptions) -> None:
    """The file is empty until the first run, so the check above is shown to bite here."""
    assert len(problems(unsound)) == 1
