"""What the write-clock tests of two files share: a spy on ``_mark_written`` and a row check.

``test_flush_isolation.py`` (the plain flush and the split) and ``test_flush_hold.py`` (a held
retry) both check which rows ``Handler._mark_written`` was given, by identity: a row's equal
twin is not the row that landed. They import these from here, as they do
``tests.handler_scan``, so the two cannot drift apart.

Not a test module (no ``test_`` prefix): pytest does not collect it, nor rewrite its asserts,
so each assert here carries its own message.
"""

from __future__ import annotations

import pytest

from handlers.base import Handler


def spy_mark_written(h: Handler, monkeypatch: pytest.MonkeyPatch) -> list[list[tuple]]:
    """Record the rows of each ``h._mark_written`` call; the real method still runs.

    Each entry is a copy of the list the call got, holding the same row objects.
    """
    calls: list[list[tuple]] = []
    real = h._mark_written

    def spy(rows) -> None:
        calls.append(list(rows))
        real(rows)

    monkeypatch.setattr(h, "_mark_written", spy)
    return calls


def assert_the_same_rows(got: list[tuple], expected: list[tuple]) -> None:
    """The same row objects, in the same order: compared by identity, not equality."""
    assert len(got) == len(expected), f"got {len(got)} rows, expected {len(expected)}"
    for index, (g, e) in enumerate(zip(got, expected, strict=True)):
        assert g is e, f"row {index} is {g!r}, not the row object {e!r}"
