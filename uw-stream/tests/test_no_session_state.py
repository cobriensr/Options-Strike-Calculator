"""Nothing in ``src/`` keeps server session state on a pooled connection.

``db.init_pool`` creates the pool with a no-op ``reset=`` (``db._no_reset``), so a
connection goes back to the pool without asyncpg's default reset:
``pg_advisory_unlock_all(); CLOSE ALL; UNLISTEN *; RESET ALL;``. That saves one round
trip to Neon on every flush, and it is safe only while no code leaves session state for
the next acquirer: an advisory lock, a ``LISTEN``, an open cursor, a ``SET`` or
``set_config``. asyncpg still rolls back an open transaction before it calls the reset
(``Connection._reset``), which is why ``db.py``'s transaction blocks need no reset.

This test fails when a file under ``src/`` uses one of those. The fix is to scope the
state to a transaction (``SET LOCAL``, ``pg_advisory_xact_lock``, or ``set_config``
with ``true`` as its third argument) or to put the default reset back in ``init_pool``.
Spec: docs/superpowers/specs/2026-12-21-uw-stream-tier2-design.md, P4 step 2.

``set_config`` is allowed when the call ends in the literal ``true`` (its ``is_local``
argument): the setting then reverts when the transaction ends, so nothing is left on the
connection for the reset to clear. ``db.execute_in_transaction`` sends the trade-volume
rollup's planner settings that way (spec
docs/superpowers/specs/2026-12-23-trade-volume-ticker-read-design.md). The scan reads the
text, in any letter case and with any space before the parenthesis, so ``is_local`` passed
as a parameter or ``false`` still fails it.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

SRC = Path(__file__).resolve().parents[1] / "src"

# The name of the ``set_config`` pattern, which the scan and the matcher tests both use.
_SET_CONFIG_SESSION = "set_config( that is not transaction-local"

# What each pattern stands for. The SQL-literal pattern looks at the opening quote, so
# ``DO UPDATE SET`` inside a statement and a docstring that says "Set ..." do not match.
_PATTERNS: dict[str, re.Pattern[str]] = {
    "pg_advisory_lock(": re.compile(re.escape("pg_advisory_lock(")),
    "pg_try_advisory_lock(": re.compile(re.escape("pg_try_advisory_lock(")),
    "add_listener(": re.compile(re.escape("add_listener(")),
    ".cursor(": re.compile(re.escape(".cursor(")),
    _SET_CONFIG_SESSION: re.compile(r"set_config\s*\((?![^()]*,\s*true\s*\))", re.IGNORECASE),
    "a SET / LISTEN / DECLARE string literal": re.compile(r"[\"']\s*(SET|LISTEN|DECLARE)\s"),
}


def _in(text: str) -> list[tuple[int, str]]:
    """Each ``(line number, pattern name)`` the text matches, in order.

    The whole text is searched, not line by line: the SQL-literal pattern's whitespace
    run reaches across a newline, so a ``SET`` on the line after an opening triple quote
    counts, and its line is the quote's.
    """
    found = [
        (text.count("\n", 0, match.start()) + 1, name)
        for name, pattern in _PATTERNS.items()
        for match in pattern.finditer(text)
    ]
    return sorted(found)


def _scan(root: Path) -> list[str]:
    """``path:line: pattern`` for every match in a ``.py`` file under ``root``."""
    return [
        f"{path.relative_to(root).as_posix()}:{line_number}: {name}"
        for path in sorted(root.rglob("*.py"))
        for line_number, name in _in(path.read_text(encoding="utf-8"))
    ]


def test_no_source_file_keeps_session_state():
    assert _scan(SRC) == []


def test_the_scan_reads_the_source_tree():
    """A wrong ``SRC`` would scan nothing and pass: the tree it reads has ``db.py``."""
    assert (SRC / "db.py").is_file()
    assert len(list(SRC.rglob("*.py"))) > 20


@pytest.mark.parametrize(
    ("sample", "name"),
    [
        pytest.param(
            'await conn.fetchval("SELECT pg_advisory_lock(1)")', "pg_advisory_lock(", id="lock"
        ),
        pytest.param(
            'ok = await conn.fetchval("SELECT pg_try_advisory_lock($1)", key)',
            "pg_try_advisory_lock(",
            id="try-lock",
        ),
        pytest.param('await conn.add_listener("chan", on_notify)', "add_listener(", id="listener"),
        pytest.param('async for row in conn.cursor("SELECT 1"):', ".cursor(", id="cursor"),
        pytest.param(
            "await conn.execute(\"SELECT set_config('statement_timeout', '0', false)\")",
            _SET_CONFIG_SESSION,
            id="set-config",
        ),
        pytest.param(
            'await conn.execute("SELECT set_config($1, $2, $3)", name, value, local)',
            _SET_CONFIG_SESSION,
            id="set-config-is-local-not-a-literal",
        ),
        pytest.param(
            'await conn.execute("SELECT set_config($1, $2, true) , set_config($3, $4, false)")',
            _SET_CONFIG_SESSION,
            id="set-config-one-local-and-one-session-wide",
        ),
        pytest.param(
            'await conn.execute("SELECT SET_CONFIG($1, $2, false)", name, value)',
            _SET_CONFIG_SESSION,
            id="set-config-upper-case",
        ),
        pytest.param(
            'await conn.execute("SELECT set_config ($1, $2, false)", name, value)',
            _SET_CONFIG_SESSION,
            id="set-config-space-before-the-parenthesis",
        ),
        pytest.param(
            'await conn.execute("SET statement_timeout = 0")',
            "a SET / LISTEN / DECLARE string literal",
            id="set-literal",
        ),
        pytest.param(
            "await conn.execute('LISTEN channel')",
            "a SET / LISTEN / DECLARE string literal",
            id="listen-literal",
        ),
        pytest.param(
            'await conn.execute("DECLARE c CURSOR FOR SELECT 1")',
            "a SET / LISTEN / DECLARE string literal",
            id="declare-literal",
        ),
        pytest.param(
            'await conn.execute(" SET search_path = x")',
            "a SET / LISTEN / DECLARE string literal",
            id="literal-with-leading-space",
        ),
        pytest.param(
            'SQL = """\n    SET LOCAL x = 1\n"""',
            "a SET / LISTEN / DECLARE string literal",
            id="triple-quoted-literal-on-the-next-line",
        ),
    ],
)
def test_the_matcher_catches_each_pattern(sample: str, name: str):
    assert name in [found for _line, found in _in(sample)]


@pytest.mark.parametrize(
    "sample",
    [
        pytest.param(
            '"INSERT INTO t (a, b) VALUES ($1, $2) ON CONFLICT (a) DO UPDATE SET b = EXCLUDED.b"',
            id="do-update-set",
        ),
        pytest.param('"""Set ``held_rows`` to the rows of every running hold."""', id="docstring"),
        pytest.param("# SET LOCAL statement_timeout is a transaction-scoped setting", id="comment"),
        pytest.param(
            '"pg_advisory_xact_lock is released at the end of the transaction"', id="xact-lock"
        ),
        pytest.param('"SELECT set_config($1, $2, true)"', id="set-config-local"),
        pytest.param('"SELECT set_config($1, $2, TRUE)"', id="set-config-local-upper-case"),
        pytest.param('"SELECT SET_CONFIG($1, $2, TRUE)"', id="set-config-upper-case-local"),
        pytest.param('"SELECT set_config ($1, $2, true)"', id="set-config-space-then-local"),
        pytest.param("\"SELECT set_config('work_mem', '64MB', true)\"", id="set-config-literals"),
        pytest.param('"""SELECT set_config(\n    $1, $2, true\n)"""', id="set-config-on-two-lines"),
    ],
)
def test_the_matcher_leaves_ordinary_text_alone(sample: str):
    assert _in(sample) == []


def test_the_scan_names_the_file_and_line_of_a_match(tmp_path: Path):
    (tmp_path / "pkg").mkdir()
    (tmp_path / "pkg" / "clean.py").write_text('x = "SELECT 1"\n', encoding="utf-8")
    (tmp_path / "pkg" / "dirty.py").write_text(
        'x = 1\nawait conn.execute("LISTEN chan")\n', encoding="utf-8"
    )

    assert _scan(tmp_path) == ["pkg/dirty.py:2: a SET / LISTEN / DECLARE string literal"]
