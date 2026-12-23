"""The research ledger's command line: `init` and `verify-lock`.

Run it from `ml/src`: `../.venv/Scripts/python -m research_ledger <command>`
(`../.venv/bin/python` off Windows).

Exit codes: 0 ok, 1 a check failed, 2 the ledger was unavailable or the usage
was wrong. Lines about the ledger go to stdout, one per check; the reason a
command failed goes to stderr, prefixed `research-ledger:`. A message names a
key, a variable or an error code, never a value: the store sees to that.

`init` writes the three lock canaries once, after the bucket's lock rule on
`research-ledger/` exists. `verify-lock` asks the bucket whether the rule holds,
and writes no run record. Its probes are real writes, though: without the lock
rule the overwrite probe rewrites a canary (same body and checksum) and the
delete probe deletes it, so the run then needs `init` again.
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


def _report(key: str, check: str, result: str) -> str:
    """Print one check's line and return its result."""
    print(f"{key}: {check}: {result}")
    return result


def _verify_lock() -> int:
    """Check each canary is there and refuses an overwrite and a delete.

    The probes are real writes. Without the bucket's lock rule the overwrite
    probe rewrites the canary (same body and checksum as `init` wrote) and the
    delete probe deletes it, so the run then needs `init` again; the failure
    message says so.

    A canary that `head` does not find is not probed: a probe over a key that is
    not there would create it, and a lock rule would then keep it.
    """
    ledger = store.open_store()
    missing = unlocked = False
    for key in constants.CANARY_KEYS:
        if ledger.head(key) is None:
            _report(key, "head", "missing: run init")
            missing = True
            continue
        _report(key, "head", "present")
        probes = [
            _report(
                key,
                "overwrite",
                ledger.probe_overwrite(key, store.canary_body(key)),
            ),
            _report(key, "delete", ledger.probe_delete(key)),
        ]
        unlocked = unlocked or probes != ["locked", "locked"]
    if missing or unlocked:
        print("research-ledger: verify-lock failed", file=sys.stderr)
    if unlocked:
        print(
            "research-ledger: a probe is a real write: without the lock rule it "
            "rewrote or deleted a canary, so run init again",
            file=sys.stderr,
        )
    return 1 if missing or unlocked else 0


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
        help=(
            "check each canary is present and refuses an overwrite and a delete. "
            "The probes are real writes: without the lock rule they rewrite and "
            "delete the canaries, so run init again"
        ),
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
