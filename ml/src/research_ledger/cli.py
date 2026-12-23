"""The research ledger's command line: `init` and `verify-lock`.

Run it from `ml/src`: `../.venv/Scripts/python -m research_ledger <command>`
(`../.venv/bin/python` off Windows).

Exit codes: 0 ok, 1 a check failed, 2 the ledger was unavailable or the usage
was wrong. Lines about the ledger go to stdout, one per check; the reason a
command failed goes to stderr, prefixed `research-ledger:`. A message names a
key, a variable or an error code, never a value: the store sees to that.

`init` writes the three lock canaries once, after the bucket's lock rule on
`research-ledger/` exists. `verify-lock` asks the bucket whether the rule holds,
and writes no run record.
"""

from __future__ import annotations

import argparse
import sys
from collections.abc import Sequence

from . import constants, store


def _init() -> int:
    """Write each canary with `If-None-Match: *`; a repeat reads `already`."""
    ledger = store.open_store()
    for key in constants.CANARY_KEYS:
        result = ledger.put_new(
            key, store.canary_body(key), content_type="application/json"
        )
        print(f"{key}: {result}")
    return 0


def _report(key: str, check: str, result: str) -> bool:
    """Print one check's line; True when the check passed."""
    print(f"{key}: {check}: {result}")
    return result in ("present", "locked")


def _verify_lock() -> int:
    """Check each canary is there and refuses an overwrite and a delete.

    A canary that `head` does not find is not probed. A plain PUT over a key that
    is not there would create it with no sha256 metadata, so `init` would later
    call it a conflict, and the lock rule would keep it for good.
    """
    ledger = store.open_store()
    passed = True
    for key in constants.CANARY_KEYS:
        if ledger.head(key) is None:
            _report(key, "head", "missing: run init")
            passed = False
            continue
        checks = [
            _report(key, "head", "present"),
            _report(
                key,
                "overwrite",
                ledger.probe_overwrite(key, store.canary_body(key)),
            ),
            _report(key, "delete", ledger.probe_delete(key)),
        ]
        passed = passed and all(checks)
    if not passed:
        print("research-ledger: verify-lock failed", file=sys.stderr)
    return 0 if passed else 1


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m research_ledger",
        description="The research ledger's write-once run log.",
    )
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser(
        "init",
        help="write the three lock canaries, once, after the lock rule exists",
    ).set_defaults(run=_init)
    commands.add_parser(
        "verify-lock",
        help="check each canary is present and refuses an overwrite and a delete",
    ).set_defaults(run=_verify_lock)
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    """Run one command and return its exit code."""
    try:
        args = _parser().parse_args(argv)
    except SystemExit as stop:  # --help (0) or a usage error (2)
        return int(stop.code or 0)
    try:
        return args.run()
    except store.LedgerConflict as error:
        print(f"research-ledger: {error}", file=sys.stderr)
        return 1
    except store.LedgerUnavailable as error:
        print(f"research-ledger: {error}", file=sys.stderr)
        return 2
