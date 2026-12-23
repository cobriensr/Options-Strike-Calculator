"""The ml and scripts conftests carry two sections twice: the no-database guard and
the research ledger fake.

The two suites run from different roots and ml/ must work without scripts/,
so neither section can be shared through an import. A comment saying "keep them
the same" is all that held them together; this test compares the text instead.

The guard section runs from the "No-database guard" rule line to the "End
no-database guard" rule line in each conftest. The ledger section runs from the
"Research ledger fake" rule line to the "End research ledger fake" one. Run:

    ml/.venv/Scripts/pytest scripts/test_guard_twins.py -q
"""

from __future__ import annotations

import difflib
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parent.parent
START = '# ── No-database guard'
END = '# ── End no-database guard'
LEDGER_START = '# ── Research ledger fake'
LEDGER_END = '# ── End research ledger fake'


def section(text: str, start: str, end: str) -> list[str]:
    """The lines from the start rule to the end rule, both included."""
    lines = text.splitlines()
    starts = [i for i, line in enumerate(lines) if line.startswith(start)]
    ends = [i for i, line in enumerate(lines) if line.startswith(end)]
    if len(starts) != 1 or len(ends) != 1 or starts[0] >= ends[0]:
        raise ValueError(
            f'expected one {start!r} line before one {end!r} line, '
            f'found {len(starts)} and {len(ends)}'
        )
    return lines[starts[0] : ends[0] + 1]


def guard_section(text: str) -> list[str]:
    return section(text, START, END)


def ledger_section(text: str) -> list[str]:
    return section(text, LEDGER_START, LEDGER_END)


def twins(extract) -> tuple[list[str], list[str]]:
    ml = extract((REPO / 'ml' / 'conftest.py').read_text(encoding='utf-8'))
    scripts = extract((REPO / 'scripts' / 'conftest.py').read_text(encoding='utf-8'))
    return ml, scripts


def drift(ml: list[str], scripts: list[str]) -> str:
    return '\n'.join(
        difflib.unified_diff(ml, scripts, 'ml/conftest.py', 'scripts/conftest.py', lineterm='')
    )


def test_the_two_conftests_carry_the_same_guard():
    ml, scripts = twins(guard_section)
    assert ml == scripts, f'the guard sections differ:\n{drift(ml, scripts)}'
    # A guard that shrank to nothing would still "match".
    assert len(ml) > 50


def test_the_two_conftests_carry_the_same_ledger_fixture():
    ml, scripts = twins(ledger_section)
    assert ml == scripts, f'the ledger sections differ:\n{drift(ml, scripts)}'
    # A section that shrank to nothing would still "match".
    assert len(ml) > 50


@pytest.mark.parametrize(
    'text',
    [
        '',
        f'{START}\nbody\n',
        f'{END}\n',
        f'{END}\n{START}\n',
        f'{START}\n{START}\n{END}\n',
    ],
    ids=['empty', 'no-end', 'no-start', 'end-first', 'two-starts'],
)
def test_a_file_without_one_well_ordered_section_is_rejected(text):
    with pytest.raises(ValueError, match='expected one'):
        guard_section(text)


@pytest.mark.parametrize(
    'text',
    [
        '',
        f'{LEDGER_START}\nbody\n',
        f'{LEDGER_END}\n',
        f'{LEDGER_END}\n{LEDGER_START}\n',
        f'{LEDGER_START}\n{LEDGER_START}\n{LEDGER_END}\n',
        f'{START}\nbody\n{END}\n',
    ],
    ids=['empty', 'no-end', 'no-start', 'end-first', 'two-starts', 'guard-only'],
)
def test_a_file_without_one_well_ordered_ledger_section_is_rejected(text):
    with pytest.raises(ValueError, match='expected one'):
        ledger_section(text)
