"""What the nightly stored-values check has been told to leave alone, and why.

A finding ends in one of two ways: a later session passes, or an entry here says why it is
fine. An entry's `column` or `group` of None means every one. `rule` names a rule of
`stored_values_judge`.

Spec: docs/superpowers/specs/2026-12-29-stored-values-check-design.md
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from stored_values_judge import Finding


@dataclass(frozen=True)
class Accept:
    """This rule is fine here, for good."""

    table: str
    column: str | None
    group: str | None
    rule: str
    reason: str
    added: date


@dataclass(frozen=True)
class Restart:
    """Units changed, or a repair rewrote old rows: normal starts again at `since`."""

    table: str
    column: str | None
    group: str | None
    since: date
    reason: str
    added: date


@dataclass(frozen=True)
class Broken:
    """Known-bad sessions, `first` to `last`, never counted as healthy."""

    table: str
    column: str | None
    group: str | None
    first: date
    last: date
    reason: str


def _covers(entry: Accept | Broken, table: str, group: str, column: str) -> bool:
    return (
        entry.table == table
        and (entry.group is None or entry.group == group)
        and (entry.column is None or entry.column == column)
    )


@dataclass(frozen=True)
class Exemptions:
    accepts: tuple[Accept, ...] = ()
    restarts: tuple[Restart, ...] = ()
    broken: tuple[Broken, ...] = ()

    def accepted(self, finding: Finding) -> bool:
        return any(
            entry.rule == finding.rule
            and _covers(entry, finding.table, finding.group, finding.column)
            for entry in self.accepts
        )

    def is_broken(self, table: str, group: str, column: str, session: date) -> bool:
        """Whether the session is known bad for this series. A group's own has column ""."""
        return any(
            entry.first <= session <= entry.last and _covers(entry, table, group, column)
            for entry in self.broken
        )


EXEMPTIONS = Exemptions()  # filled by the first sweep
