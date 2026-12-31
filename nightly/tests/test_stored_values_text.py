"""The email and the report: the design's words, the folding and the line cap, and no stored
value anywhere."""

from __future__ import annotations

from dataclasses import replace
from datetime import date

import stored_values_run as run
import stored_values_text as text
from stored_values_accepted import Exemptions
from stored_values_figures import Column, PairDay, SessionFigures
from stored_values_judge import Finding
from stored_values_tables import Table
from tests._stored_values import col, day, rows

WHEN = date(2026, 12, 28)


def opened(
    table: str,
    group: str = "",
    column: str = "",
    rule: str = "zero",
    note: str = "made up",
    *,
    since: date = WHEN,
    mailed: bool = False,
) -> run.OpenFinding:
    finding = Finding(table, group, column, rule, WHEN, note)
    return run.OpenFinding(finding, since, WHEN, mailed)


def result(**changes) -> run.RunResult:
    empty = {
        "findings": (),
        "new": (),
        "passed": (),
        "still_open": (),
        "closed": (),
        "on_trial": (),
        "judged": {},
        "columns": {},
        "stopped": "",
        "failed": (),
        "left": (),
        "seconds": {},
        "columns_without_history": 0,
        "restarting": (),
    }
    return run.RunResult(**(empty | changes))


def singles(count: int, **kwargs) -> tuple[run.OpenFinding, ...]:
    return tuple(opened(f"made_up_{i:02d}", **kwargs) for i in range(count))


def columns_of(count: int, table: str = "made_up", group: str = "AAA", **kwargs):
    return tuple(opened(table, group, f"column_{i:02d}", **kwargs) for i in range(count))


def body_lines(body: str) -> list[str]:
    return [line for line in body.splitlines() if line.startswith("  ")]


# -- the example ------------------------------------------------------------------------


def test_the_designs_example_email():
    new = (
        opened("flow_data", "spy_etf_tide", "ncp", "zero", "all zero (usually 1% zero)"),
        opened("futures_bars", "DX", "", "no rows", "no rows (usually 1,380)"),
        opened("strike_exposures", "SPX 0DTE", "call_vanna", "size", "6x its usual size"),
    )
    still = (
        opened(
            "zero_gamma_levels",
            "QQQ",
            "confidence",
            "frozen",
            "one value all day",
            since=date(2026, 12, 22),
            mailed=True,
        ),
    )

    title, body = text.email(result(new=new, still_open=still), weekly=False)

    assert title == "Stored values look wrong: flow_data spy_etf_tide +2 more"
    assert body == (
        "NEW\n"
        "  flow_data · spy_etf_tide · ncp: all zero (usually 1% zero)\n"
        "  futures_bars · DX: no rows (usually 1,380)\n"
        "  strike_exposures · SPX 0DTE · call_vanna: 6x its usual size\n"
        "STILL OPEN (1)\n"
        "  zero_gamma_levels · QQQ · confidence: one value all day, since 12-22"
    )


# -- folding -----------------------------------------------------------------------------


def test_forty_one_of_forty_one_columns_is_one_line():
    found = columns_of(20, group="AAA", rule="dead column")
    found += tuple(
        opened("made_up", "BBB", f"column_{i:02d}", "dead column") for i in range(20, 41)
    )

    assert text.finding_lines(found, {"made_up": 41}) == [
        "made_up: dead column in 41 of 41 columns"
    ]


def test_half_of_a_tables_columns_folds_and_fewer_does_not():
    spread = tuple(opened("made_up", f"G{i}", f"column_{i}") for i in range(5))

    assert text.finding_lines(spread, {"made_up": 10}) == ["made_up: zero in 5 of 10 columns"]
    assert len(text.finding_lines(spread[:4], {"made_up": 10})) == 4


def test_a_table_not_judged_tonight_is_not_folded_by_half():
    spread = tuple(opened("made_up", f"G{i}", f"column_{i}") for i in range(5))

    assert len(text.finding_lines(spread, {})) == 5


def test_one_column_is_never_a_table_line():
    found = (opened("made_up", "AAA", "price", note="all zero (usually 1% zero)"),)

    assert text.finding_lines(found, {"made_up": 1}) == [
        "made_up · AAA · price: all zero (usually 1% zero)"
    ]


def test_two_columns_of_a_group_are_one_line_that_names_them():
    two = columns_of(2)

    assert text.finding_lines(two, {"made_up": 40}) == [
        "made_up · AAA: zero in 2 columns (column_00, column_01)"
    ]
    assert text.finding_lines(columns_of(5), {"made_up": 40}) == [
        "made_up · AAA: zero in 5 columns (column_00, column_01, column_02 and 2 more)"
    ]


def test_different_rules_and_groups_are_not_folded_together():
    found = (
        opened("made_up", "AAA", "price", "zero"),
        opened("made_up", "AAA", "volume", "empty"),
        opened("made_up", "BBB", "price", "zero"),
    )

    assert len(text.finding_lines(found, {"made_up": 40})) == 3


def test_a_group_of_no_name_and_the_whole_table_are_left_out_of_a_line():
    found = (
        opened("made_up", "", "price", note="one"),
        opened("other", "*", "", "no rows", "no rows"),
    )

    assert text.finding_lines(found, {}) == ["made_up · price: one", "other: no rows"]


def test_an_already_mailed_line_says_since_when():
    found = (
        opened("made_up", "AAA", "a", since=date(2026, 12, 24), mailed=True),
        opened("made_up", "AAA", "b", since=date(2026, 12, 3), mailed=True),
    )

    assert text.finding_lines(found, {}) == ["made_up · AAA: zero in 2 columns (a, b), since 12-03"]


def test_a_not_checked_line_names_the_error_class():
    found = (opened("made_up", rule="not checked", note="TableTooSlow"),)

    assert text.finding_lines(found, {}) == ["made_up: not checked (TableTooSlow)"]


# -- the email -----------------------------------------------------------------------------


def test_thirty_lines_become_twenty():
    title, body = text.email(result(new=singles(30)), weekly=False)

    lines = body_lines(body)
    assert len(lines) == text.EMAIL_MAX_LINES == 20
    assert lines[-1] == "  … and 11 more in the report"
    assert lines[18].startswith("  made_up_18")
    assert title == "Stored values look wrong: made_up_00 +29 more"


def test_twenty_lines_are_all_shown():
    _, body = text.email(result(new=singles(20)), weekly=False)

    assert len(body_lines(body)) == 20
    assert "more in the report" not in body


def test_the_cap_runs_across_new_and_still_open():
    still = tuple(opened(f"still_{i:02d}", mailed=True) for i in range(15))

    _, body = text.email(result(new=singles(15), still_open=still), weekly=False)

    lines = body_lines(body)
    assert len(lines) == 20
    assert lines[-2].startswith("  still_03")
    assert lines[-1] == "  … and 11 more in the report"
    assert "STILL OPEN (15)" in body


def test_still_open_keeps_its_count_when_no_line_of_it_fits():
    still = (opened("still", mailed=True),)

    _, body = text.email(result(new=singles(30), still_open=still), weekly=False)

    assert "STILL OPEN (1)" in body
    assert body_lines(body)[-1] == "  … and 12 more in the report"


def test_a_passed_finding_is_listed_as_passed_since():
    passed = (opened("made_up", "AAA", "price", note="6x its usual size"),)

    title, body = text.email(result(passed=passed), weekly=False)

    assert title == "Stored values look wrong: made_up AAA"
    assert body == "NEW\n  made_up · AAA · price: 6x its usual size, passed since"


def test_trial_findings_are_only_counted_in_an_email_that_goes_out_anyway():
    trial = (opened("trial_table", "AAA", "price"), opened("trial_table", "BBB", "price"))

    _, body = text.email(result(new=singles(1), on_trial=trial), weekly=False)

    assert body.endswith("\nOn trial, in the report only: 2")
    assert "trial_table" not in body


def test_only_trial_findings_make_a_weekly_email_and_no_other():
    trial = (opened("trial_table", "AAA", "price"), opened("trial_table", "BBB", "price"))

    assert text.email(result(on_trial=trial), weekly=False) == ("", "")
    assert text.email(result(on_trial=trial), weekly=True) == (
        "Stored values: 2 findings on trial",
        "On trial, in the report only: 2",
    )


def test_an_email_that_goes_out_names_the_restarts_that_are_stuck():
    stuck = ("made_up · price since 2026-12-01", "other since 2026-12-02")

    _, body = text.email(result(new=singles(1), stuck=stuck), weekly=False)

    assert body.endswith(
        "\nRestarts not finished: made_up · price since 2026-12-01, other since 2026-12-02"
    )
    assert "Restarts" not in text.email(result(new=singles(1)), weekly=False)[1]


def test_a_stuck_restart_alone_sends_nothing():
    assert text.email(result(stuck=("made_up since 2026-12-01",)), weekly=True) == ("", "")


def test_findings_already_mailed_go_out_only_in_the_weekly_one():
    still = (opened("made_up", "AAA", "price", mailed=True, since=date(2026, 12, 22)),)

    assert text.email(result(still_open=still), weekly=False) == ("", "")
    title, body = text.email(result(still_open=still), weekly=True)

    assert title == "Stored values look wrong: made_up AAA"
    assert body == "STILL OPEN (1)\n  made_up · AAA · price: made up, since 12-22"


def test_nothing_open_sends_nothing():
    assert text.email(result(), weekly=True) == ("", "")
    closed = (opened("made_up", mailed=True),)
    assert text.email(result(closed=closed), weekly=True) == ("", "")


# -- the report -----------------------------------------------------------------------------


def test_the_report_has_every_finding_and_what_the_email_leaves_out():
    report = text.report_markdown(
        result(
            new=columns_of(30, note="all zero"),
            still_open=(opened("still", "AAA", "price", mailed=True, since=date(2026, 12, 22)),),
            passed=(opened("passed", "AAA", "price"),),
            closed=(opened("closed", "AAA", "price", mailed=True),),
            on_trial=(opened("trial", "AAA", "price"),),
            judged={"made_up": (date(2026, 12, 24), WHEN)},
            columns={"made_up": 30},
            stopped="ran out of time",
            left=("left_table",),
            failed=("failed_table",),
            restarting=("made_up · price since 2026-12-01: RuntimeError",),
            seconds={"made_up": 3.14159, "failed_table": 0.0},
            columns_without_history=7,
        ),
        WHEN,
    )

    assert report.startswith("# Stored values, 2026-12-28\n")
    assert all(f"column_{i:02d}" in report for i in range(30))
    for heading, line in (
        ("New", "- made_up · AAA · column_00: all zero"),
        ("Still open", "- still · AAA · price: made up, since 12-22"),
        ("Opened and passed in this run", "- passed · AAA · price: made up"),
        ("Closed", "- closed · AAA · price: made up"),
        ("On trial", "- trial · AAA · price: made up"),
        ("Stopped", "- ran out of time"),
        ("Tables left for next time", "- left_table"),
        ("Tables that failed", "- failed_table"),
        ("Restarts not finished", "- made_up · price since 2026-12-01: RuntimeError"),
        ("Seconds per table", "- made_up: 3.1 s, 2 sessions judged"),
        ("Columns without history", "7"),
    ):
        section = report.split(f"## {heading}\n", 1)[1].split("\n## ", 1)[0]
        assert line in section, heading


def test_an_empty_run_reports_nothing_found():
    report = text.report_markdown(result(), WHEN)

    assert "## New\n\nnone\n" in report
    assert "## Stopped" not in report


# -- no stored value --------------------------------------------------------------------------

VALUE = 6123.45


class Made:
    """Every number that is a stored value, in any figure, is `VALUE` or ten times it."""

    def __init__(self, broken_from: int):
        self.broken_from = broken_from

    def columns(self):
        names = ("id", "frozen_one", "resized", "emptied", "zeroed", "signed_one")
        return {name: tuple(Column(c, "number") for c in names) for name in LISTED}

    def has(self, table, session):
        return True

    def session(self, table, session, *, only=None):
        i = next(n for n in range(100) if day(n) == session)
        healthy = col(i, low=VALUE - 1, high=VALUE + 1, total=VALUE * 390 + i, size=VALUE)
        columns = {
            "frozen_one": healthy,
            "resized": healthy,
            "emptied": healthy,
            "zeroed": healthy,
            "signed_one": replace(healthy, negative=0, low=VALUE, high=VALUE + 1),
        }
        groups = {"AAA": rows(i), "BBB": rows(i)}
        if i >= self.broken_from:
            columns["frozen_one"] = replace(healthy, low=VALUE, high=VALUE, total=VALUE * 390)
            columns["resized"] = replace(healthy, size=VALUE * 10)
            columns["emptied"] = replace(healthy, empty=390, zero=0)
            columns["zeroed"] = replace(healthy, zero=390, low=0.0, high=0.0, total=0.0, size=0.0)
            del groups["BBB"]
        return SessionFigures(
            session,
            groups,
            {(group, name): found for group in groups for name, found in columns.items()},
        )

    def etf_ratio(self, session):
        return {"SPX": (390, 390)}

    def pairs(self, session):
        return PairDay(session, frozenset({"TSLA"}), frozenset(), frozenset())


LISTED = {
    name: Table(
        name,
        "feed",
        ts="ts",
        group=("ticker",),
        must=("AAA", "BBB"),
        signed=(("*", "signed_one"),),
    )
    for name in (
        "made_up",
        "index_candles_1m",
        "lottery_finder_fires",
        "silent_boom_alerts",
    )
}


def test_no_stored_value_reaches_the_text(monkeypatch):
    monkeypatch.setattr(run, "TABLES", LISTED)
    monkeypatch.setattr(run, "SKIPPED", {})
    state = run.State()
    since = {"ETF ratio": day(40), "trades and fires": day(11)}
    found = run.run_check(
        Made(broken_from=41),
        state,
        Exemptions(),
        last_session=day(41),
        tape_days=set(),
        since=since,
        tables=LISTED,
    )
    rules = {finding.rule for finding in found.findings}
    assert {"no rows", "never negative", "empty", "zero", "frozen", "size"} <= rules
    assert {"index is a multiple of its ETF", "input without output"} <= rules

    title, body = text.email(found, weekly=True)
    report = text.report_markdown(found, day(41))
    notes = " ".join(finding.note for finding in found.findings)

    assert title and body and report
    for written in (title, body, report, notes):
        assert "6123" not in written and "6,123" not in written
        assert "61234" not in written and "61,234" not in written
