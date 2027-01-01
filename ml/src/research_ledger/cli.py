"""The research ledger's command line: `init`, `verify-lock`, `note`, `list`,
`report`, `init-signer`, `lock` and `checkout`.

Run it from `ml/src`: `../.venv/Scripts/python -m research_ledger <command>`
(`../.venv/bin/python` off Windows).

Exit codes: 0 ok, 1 a check failed, 2 the ledger was unavailable or the usage
was wrong. Lines about the ledger go to stdout, one per check; the reason a
command failed goes to stderr, prefixed `research-ledger:`. A message names a
key, a variable or an error code, never a value: the store sees to that.

`init` writes the three lock canaries once, after the bucket's lock rule on
`research-ledger/` exists. `verify-lock` asks the bucket whether the rule holds,
and writes no run record. Its probes are real writes, though: without the lock
rule the overwrite probe may rewrite a canary (same body and checksum) and the
delete probe deletes it, so the run may then need `init` again.

`note` adds an explanation to a run that exists, as a record of its own: a run's
records are never edited, so a mistake is corrected by a note. `list` prints one
line per run, newest first. It exits 1 when a record it read was unreadable (its
integrity check failed, or it is not the JSON the helper writes), or when the
listing holds an object that belongs to no run (a run folder with no start.json,
or a key the helper never writes: tampering or a bug). It prints every run line
first. A field it could not read shows as `unreadable`, and one bad record hides
no other run. The message about stray objects gives their count and never a key,
since a forged key could hold anything. Only the three lock canaries are left out
of the listing, so a forged key, even one that looks like a canary, is counted.

What the helper writes inside `runs/{study}/{run_id}/` is `start.json`,
`finish.json`, `files/{name}` (a name `attach` takes, or `daily.parquet`) and
`notes/{run id shaped}.json`; any other key there is counted, a run folder with a
start.json included. That is a check of key names only. A forgery that fits a
name the helper writes (a `files/` name finish.json does not list, a note the
CLI did not write) is not flagged: the spec leaves it to the transcript audit
(Phase 6a), which detects it and does not prevent it. `list` does not look outside
`runs/`; `report` counts the strays under `plans/`.

`report <study>` prints the study report (`report.study_report`) to stdout as
UTF-8 bytes: every run behind the study, how many candidates they tried, and its
locked plans. `report --family <study>` prints the family report
(`report.family_report`): the same for every study in the study's families. Both
read one run at a time, build the whole text, and only then print it, so a ledger
that fails part-way (exit 2) prints nothing. They exit 1, after printing, when a
record or field could not be read, an object is one the helper never writes, a
plan object does not count, a confirmatory run cannot be accounted for or a
historical verdict could not be computed; and, before printing, when `ssh-keygen`
fails. The study must be in the registry.

`list` and `report` read the ledger through `records`: listing passes that read no
body, then each run's records as that run is shown.

`init-signer` and `lock` are the owner's: with `CLAUDECODE=1` they exit 2 before
they read anything. `init-signer` stores the public half of the owner's lock key,
once. `lock` checks a plan, shows the family it would join, asks the owner to
confirm, and writes the signed plan object; the first check that fails ends it
with nothing written. `checkout` writes nothing to the ledger and signs nothing,
so a Claude session may run it: it checks out a locked plan's commit in a locked
worktree under the main folder's `.worktrees/`. git runs through `_git_run`, and
every `ssh-keygen` call through `signing`.

Every argument is checked before the store is opened, so a usage error (exit 2)
reads and writes nothing. The commands read the clock only through `_now`,
so a test can set it. Times shown are America/Chicago; records store UTC. The one
record text `list` prints that is not ASCII already is a command name, which it
escapes: a narrow stdout (a cp1252 pipe) would otherwise fail in the middle of a
listing. `report` writes UTF-8 bytes whatever the console's encoding, and escapes
only a character UTF-8 cannot encode (a lone surrogate).
"""

from __future__ import annotations

import argparse
import ast
import json
import ntpath
import os
import re
import socket
import subprocess
import sys
import tempfile
import warnings
from collections.abc import Iterator, Mapping, Sequence
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from . import (
    constants,
    envfiles,
    family,
    forward,
    ledger,
    records,
    redact,
    registry,
    report,
    sessions,
    signing,
    store,
)
from . import plan as plan_module

_AUTHOR_KINDS = ("owner", "claude", "other")
_DATE_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
_DEFAULT_LOCK_KEY = "~/.ssh/research_lock"
# A commit without it cannot run its own forward test, so no plan is locked at one.
_FORWARD_MODULE = "ml/src/research_ledger/forward.py"
_GIT_SECONDS = 60
_FETCH_SECONDS = 120
_WORKTREE_SECONDS = 600  # `worktree add` writes the whole tree to disk


def _now() -> datetime:
    """The current time, tz-aware UTC. Every command reads the clock only here."""
    return datetime.now(UTC)


def _central_time(moment: datetime) -> str:
    return f"{moment.astimezone(ZoneInfo('America/Chicago')):%Y-%m-%d %H:%M} CT"


# ── arguments: each is checked before the store is opened ───────────────────


def _study_slug(value: str) -> str:
    if constants.STUDY_SLUG_RE.fullmatch(value) is None:
        raise argparse.ArgumentTypeError(
            f"{value[:60]!r} is not a study slug "
            f"(it must match {constants.STUDY_SLUG_RE.pattern})"
        )
    return value


def _registered_study(value: str) -> str:
    """A study slug that is in the registry: `report` shows a study the helper has
    run, and an unknown one is a usage error that reads nothing."""
    _study_slug(value)
    try:
        registry.require_registered(value)
    except store.LedgerError as error:
        raise argparse.ArgumentTypeError(str(error)) from None
    return value


def _run_id(value: str) -> str:
    if constants.RUN_ID_RE.fullmatch(value) is None:
        raise argparse.ArgumentTypeError(
            f"{value[:60]!r} is not a run id "
            f"(it must match {constants.RUN_ID_RE.pattern})"
        )
    return value


def _plan_id(value: str) -> str:
    if constants.PLAN_ID_RE.fullmatch(value) is None:
        raise argparse.ArgumentTypeError(
            f"{value[:60]!r} is not a plan id "
            f"(it must match {constants.PLAN_ID_RE.pattern})"
        )
    return value


def _since(value: str) -> date:
    # `fromisoformat` alone also takes `20261201` and week dates; the shape is
    # checked first so only `YYYY-MM-DD` is a date here.
    if _DATE_RE.fullmatch(value) is not None:
        try:
            return date.fromisoformat(value)
        except ValueError:  # 2026-02-30
            pass
    raise argparse.ArgumentTypeError(
        f"{value[:30]!r} is not a date: write it as YYYY-MM-DD"
    )


def _note_text(value: str) -> str:
    if not value.strip():
        raise argparse.ArgumentTypeError("a note needs some text")
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        # Raw bytes the shell could not decode: the record cannot hold them.
        raise argparse.ArgumentTypeError("the note text is not valid text") from None
    return value


# ── init and verify-lock ────────────────────────────────────────────────────


def _init(args: argparse.Namespace) -> int:
    """Write each canary with `If-None-Match: *`; a repeat reads `already`."""
    ledger_store = store.open_store()
    for key in constants.CANARY_KEYS:
        result = ledger_store.put_new(
            key, store.canary_body(key), content_type="application/json"
        )
        print(f"{key}: {result}")
    return 0


def _report(key: str, check: str, result: str) -> str:
    """Print one check's line and return its result."""
    print(f"{key}: {check}: {result}")
    return result


def _verify_lock(args: argparse.Namespace) -> int:
    """Check each canary is there and refuses an overwrite and a delete.

    The probes are real writes. Without the bucket's lock rule the overwrite
    probe may rewrite the canary (same body and checksum as `init` wrote) and the
    delete probe deletes it, so the run may then need `init` again; the failure
    message says so. A refused overwrite probe (412) rewrote nothing, which is
    why it only says "may".

    A canary that `head` does not find is not probed: a probe over a key that is
    not there would create it, and a lock rule would then keep it.
    """
    ledger_store = store.open_store()
    missing = unlocked = False
    for key in constants.CANARY_KEYS:
        if ledger_store.head(key) is None:
            _report(key, "head", "missing: run init")
            missing = True
            continue
        _report(key, "head", "present")
        probes = [
            _report(
                key,
                "overwrite",
                ledger_store.probe_overwrite(key, store.canary_body(key)),
            ),
            _report(key, "delete", ledger_store.probe_delete(key)),
        ]
        unlocked = unlocked or probes != ["locked", "locked"]
    if missing or unlocked:
        print("research-ledger: verify-lock failed", file=sys.stderr)
    if unlocked:
        print(
            "research-ledger: a probe is a real write: without the lock rule it "
            "may have rewritten or deleted a canary, so run init again",
            file=sys.stderr,
        )
    return 1 if missing or unlocked else 0


# ── note ────────────────────────────────────────────────────────────────────


def _note(args: argparse.Namespace) -> int:
    """Write one note under a run that exists.

    A Claude Code session (`CLAUDECODE=1`) must say `--author-kind claude`. The
    kind is self-declared, so the record also carries `CLAUDECODE`, for whoever
    reads the note. The run is looked up with `head`: a run that is not there is
    a normal answer, exit 1. The note goes through `ledger.put_record`, the one
    record writer, so its text is redacted and scanned like any other record.
    """
    if os.environ.get("CLAUDECODE") == "1" and args.author_kind != "claude":
        print(
            "research-ledger: a Claude Code session (CLAUDECODE=1) must pass "
            "--author-kind claude",
            file=sys.stderr,
        )
        return 2
    ledger_store = store.open_store()
    if (
        ledger_store.head(records.run_key(args.study, args.run_id, "start.json"))
        is None
    ):
        print(
            f"research-ledger: run {args.run_id} of {args.study} has no start.json "
            "in the ledger",
            file=sys.stderr,
        )
        return 1
    moment = _now()
    # The name has a run id's shape: UTC to the millisecond, then four random bytes.
    key = records.run_key(
        args.study, args.run_id, f"notes/{ledger.mint_run_id(moment)}.json"
    )
    record: dict[str, redact.JsonValue] = {
        "schema": constants.SCHEMA_VERSION,
        "study": args.study,
        "run_id": args.run_id,
        "text": args.text,
        "author_kind": args.author_kind,
        "claudecode": os.environ.get("CLAUDECODE"),
        "hostname": socket.gethostname(),
        "client_time_utc": ledger.utc_text(moment),
    }
    result = ledger.put_record(ledger_store, key, record, redact.secret_values())
    print(f"{key}: {result}")
    return 0


# ── list ────────────────────────────────────────────────────────────────────


def _argv0(start: dict[str, Any] | None) -> str | None:
    """The basename of the command's first word, as a Windows or a POSIX path.

    `ntpath` splits on `/` and on `\\`, so a record written on one system reads
    the same on the other. None (unreadable) for a name with a control character
    in it. Any other non-ASCII character is escaped (`caf\\xe9.py`), because a
    record's text is the one thing `list` prints that may not be ASCII, and a
    narrow stdout would raise in the middle of the listing.
    """
    argv = records.field_of(start, "argv")
    if not isinstance(argv, list) or not argv or not isinstance(argv[0], str):
        return None
    name = ntpath.basename(argv[0])
    if not name.isprintable():
        return None
    return (name or "-").encode("ascii", "backslashreplace").decode("ascii")


def _list(args: argparse.Namespace) -> int:
    """One line per run, newest first, from the listing and then each record.

    The order and the `--since` filter come from the listing alone (the start
    object's time). The start and finish records are read one run at a time, as
    their lines are printed (`records.read_run`), so no body waits in memory: an
    unfiltered `list` reads up to two records per run, and `--study` and `--since`
    bound the reads.

    An object that belongs to no run (a loose key, a folder that is not a study
    and a run id, a run folder with no start.json, or a name in a run folder that
    the helper never writes: `records.list_runs`) is counted, in the listed prefix
    only; `--since` never hides one. After every line, one stderr line gives the
    count, and the exit is 1.
    """
    ledger_store = store.open_store()
    now = _now()
    central = ZoneInfo("America/Chicago")
    prefix = records.runs_prefix(args.study)
    listing = records.list_runs(ledger_store, study=args.study)
    shown: list[tuple[datetime, records.RunKeys]] = []
    for keys in listing.runs:
        if keys.started is None:
            continue
        if (
            args.since is not None
            and keys.started.astimezone(central).date() < args.since
        ):
            continue
        shown.append((keys.started, keys))
    # Newest first; runs that tie keep the listing's order.
    shown.sort(key=lambda item: (item[0], item[1].run_id), reverse=True)

    unreadable = 0
    for started, keys in shown:
        view = records.read_run(ledger_store, keys)
        mode = records.word(view.start, "mode")
        status = records.run_status(view, now)
        lock = records.lock_state(view.start)
        argv0 = _argv0(view.start)
        print(
            "  ".join(
                (
                    keys.run_id,
                    keys.study,
                    mode or records.UNREADABLE,
                    status,
                    f"lock={lock or records.UNREADABLE}",
                    _central_time(started),
                    f"notes={view.note_count}",
                    argv0 or records.UNREADABLE,
                )
            )
        )
        # A field is unreadable where `word`, `lock_state` or `_argv0` says None,
        # or `run_status` says so; the text a field prints is a different thing (a
        # script can be named `unreadable`).
        unreadable += None in (mode, lock, argv0) or status == records.UNREADABLE
    if unreadable:
        print(
            f"research-ledger: {unreadable} run(s) have a record that could not be "
            f"read (shown as {records.UNREADABLE})",
            file=sys.stderr,
        )
    if listing.strays:
        print(
            f"research-ledger: {listing.strays} object(s) under {prefix} belong to "
            "no run: a run folder with no start.json, or a key the helper never "
            "writes. That is tampering or a bug; look in the bucket (the keys are "
            "not shown). list checks key names only: a forgery under a name the "
            "helper does write is for the later audit. It checks only keys under "
            "runs/: report counts the strays under plans/",
            file=sys.stderr,
        )
    return 1 if unreadable or listing.strays else 0


# ── report ──────────────────────────────────────────────────────────────────


def _study_report(args: argparse.Namespace) -> int:
    """Print the study report, or with `--family` the family report, as UTF-8
    bytes, then exit 1 if it found a problem.

    The whole text is built before a byte is written, so a ledger that fails part-way
    (`LedgerUnavailable`, exit 2), or an ssh-keygen that cannot check a plan's
    signature (`SigningError`, exit 1), prints nothing. The bytes go to
    `stdout.buffer` and are not encoded by the console: a console in cp1252 would
    fail in the middle of the text. Only a character UTF-8 cannot encode (a lone
    surrogate in a record) is written as a backslash escape.
    """
    ledger_store = store.open_store()
    build = report.family_report if args.family else report.study_report
    result = build(ledger_store, args.study, now=_now())
    sys.stdout.flush()
    sys.stdout.buffer.write(result.text.encode("utf-8", errors="backslashreplace"))
    sys.stdout.buffer.flush()
    if result.problems:
        print(
            f"research-ledger: the report found {result.problems} problem(s): runs "
            "with a record or field that could not be read (shown as "
            f"{records.UNREADABLE}), objects the helper never writes (counted, their "
            "keys not shown), plan objects that do not count, confirmatory and forward "
            "runs the report cannot account for, forward runs that record the wrong "
            "variants or params, candidates it could not pick, later runs whose rows "
            "it could not compare and historical and forward verdicts it could not "
            "compute",
            file=sys.stderr,
        )
    return 1 if result.problems else 0


# ── git, and who may run the owner's commands ───────────────────────────────


class _GitFailed(store.LedgerError):
    """A git command of `lock` or `checkout` failed; `returncode` is None when git
    gave no answer."""

    def __init__(self, message: str, returncode: int | None = None) -> None:
        super().__init__(message)
        self.returncode = returncode


def _git_run(*args: str, timeout: float) -> bytes:
    """The output of `git -C <REPO_ROOT> <args>`, or `_GitFailed` with git's message.

    `ledger._git` swallows every failure and allows 10 s, so it does not serve
    here. git writes into files, not pipes: on Windows a timeout would otherwise
    wait until every process git started had closed its pipe, such as the one
    that talks to the remote in a fetch.
    """
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        try:
            done = subprocess.run(
                ["git", "-C", str(constants.REPO_ROOT), *args],
                check=False,
                timeout=timeout,
                stdin=subprocess.DEVNULL,
                stdout=out,
                stderr=err,
                env={**os.environ, "GIT_OPTIONAL_LOCKS": "0"},
            )
        except subprocess.TimeoutExpired:
            raise _GitFailed(
                f"git {args[0]} did not answer within {timeout:g} s"
            ) from None
        except OSError as error:
            raise _GitFailed(
                f"git could not be started ({type(error).__name__})"
            ) from None
        out.seek(0)
        err.seek(0)
        output, said = out.read(), err.read()
    if done.returncode != 0:
        # A remote's URL can hold a credential, and git's message can quote it.
        message = redact.redact(
            said.decode("utf-8", errors="replace").strip(), redact.secret_values()
        )
        raise _GitFailed(
            f"git {args[0]} failed (exit {done.returncode}): {message or 'no message'}",
            done.returncode,
        )
    return output


def _claude_refused(command: str) -> bool:
    """True, with the reason on stderr, in a Claude Code session: `init-signer` and
    `lock` are the owner's. A tripwire only: the passphrase of the lock key is what
    makes a lock the owner's."""
    if os.environ.get("CLAUDECODE") != "1":
        return False
    print(
        f"research-ledger: {command} is the owner's to run, and this is a Claude "
        "Code session (CLAUDECODE=1)",
        file=sys.stderr,
    )
    return True


# ── init-signer ─────────────────────────────────────────────────────────────


def _init_signer(args: argparse.Namespace) -> int:
    """Store the owner's public lock key at `SIGNER_KEY`, once.

    The write cannot be undone and that key then signs every plan, so the private
    half is tried first: it signs a probe, which asks for its passphrase, and the
    probe must verify against the line to be stored.
    """
    if _claude_refused("init-signer"):
        return 2
    key = Path(args.key).expanduser()
    public = Path(f"{key}.pub")
    try:
        text = public.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as error:
        raise store.LedgerError(
            f"cannot read the public key {public} ({type(error).__name__})"
        ) from None
    line = signing.allowed_signers_line(text)
    probe = signing.lock_message("signer-probe", "probe", "0" * 64, "0" * 40)
    if not signing.verify(probe, signing.sign(probe, key), line):
        raise store.LedgerError(
            f"the probe signed with {key} does not verify against {public}: they "
            "are not one key pair. Nothing was written"
        )
    ledger_store = store.open_store()
    if ledger_store.head(constants.SIGNER_KEY) is None:
        shown = signing.fingerprint(line)
        result = ledger_store.put_new(
            constants.SIGNER_KEY, line, content_type="text/plain; charset=utf-8"
        )
    else:
        stored = ledger_store.get(constants.SIGNER_KEY)
        if stored != line:
            try:
                held = signing.fingerprint(stored)
            except signing.SigningError as error:
                held = str(error)
            raise store.LedgerError(
                f"a different signer key is already stored ({held}). It signs "
                "every plan and cannot be replaced: tell the owner"
            )
        shown, result = signing.fingerprint(line), "already"
    print(f"{result} {shown}")
    return 0


# ── lock ────────────────────────────────────────────────────────────────────


def _refusal(why: str) -> store.LedgerError:
    return store.LedgerError(f"lock refused: {why}")


def _plan_path(plan: plan_module.Plan) -> str:
    return f"ml/plans/{plan.study}/{plan.plan_id}.yaml"


def _committed_plan(path: Path, sha: str) -> tuple[plan_module.Plan, str]:
    """The plan as `sha` holds it, and that text: what is hashed, stored and signed.
    The file on disk must pass today's policy and hash the same."""
    on_disk, _ = plan_module.load_plan_file(path)
    where = _plan_path(on_disk)
    try:
        body = _git_run("show", f"{sha}:{where}", timeout=_GIT_SECONDS)
        text = body.decode("utf-8")
    except (_GitFailed, UnicodeDecodeError) as error:
        raise _refusal(
            f"{where} is not committed at {sha[:12]} as a plan: {error}"
        ) from None
    plan = plan_module.parse_plan(text)
    if plan_module.plan_sha256(plan) != plan_module.plan_sha256(on_disk):
        raise _refusal(
            f"{where} differs from its committed text at {sha[:12]}: commit the "
            "change, or undo it"
        )
    return plan, text


def _refuse_secrets(plan: plan_module.Plan, text: str, known: dict[str, str]) -> None:
    """Neither the text nor the parsed plan holds a secret value. `put_record` would
    redact it inside the stored object, whose text would then no longer hash to
    `plan_sha256`: the plan would fail its integrity check for good, with its
    `plan_id` used up."""
    for body in (text, plan_module.canonical_plan(plan.raw).decode("utf-8")):
        name = redact.find_secret(body, known)
        if name is not None:
            raise _refusal(
                f"the plan holds the value of {name}: a locked plan is permanent, "
                "so take the value out"
            )


def _callee(call: ast.Call) -> str | None:
    """The name a call gives its callee: `f(...)` and `m.f(...)` are both "f"."""
    match call.func:
        case ast.Name(id=name) | ast.Attribute(attr=name):
            return name
    return None


def _imported(node: ast.AST) -> list[str | None]:
    """The modules `node` imports: none for most nodes, and None for one that a call
    does not name with a constant."""
    match node:
        case ast.Import():
            return [alias.name for alias in node.names]
        case ast.ImportFrom():
            return ["." * node.level + (node.module or "")]
        case ast.Call() if _callee(node) in ("__import__", "import_module"):
            match node.args[:1]:
                case [ast.Constant(value=str(name))]:
                    return [name]
            return [None]
    return []


def _walk(tree: ast.Module) -> Iterator[tuple[ast.AST, str | None]]:
    """Every node of the file, with the name of the function whose body holds it, or
    None for a node that runs when the file loads. A function's decorators and
    defaults are not its body: they run where its `def` runs, as a class body does.

    A stack, not a recursive visitor, so a deep tree cannot raise RecursionError.
    """
    todo: list[tuple[ast.AST, str | None]] = [(tree, None)]
    while todo:
        node, inside = todo.pop()
        yield node, inside
        name, body = inside, []
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            name, body = node.name, node.body
        elif isinstance(node, ast.Lambda):
            name, body = "a lambda", [node.body]
        in_body = {id(child) for child in body}
        todo += [
            (child, name if id(child) in in_body else inside)
            for child in ast.iter_child_nodes(node)
        ]


def _shown(text: str) -> str:
    """Text from a scanned file, as a problem line holds it."""
    return report.ascii_inline(text)[:80]


def _import_problems(sources: Mapping[str, bytes]) -> list[str]:
    """What breaks the import rule in `sources` (repo path to the file's bytes), one
    line each, sorted by path and line: an import inside a function, a
    `research_run` call outside one, or a file that does not parse. The bytes go to
    the parser, so a BOM or a coding cookie is read as Python reads it.
    """
    found: list[tuple[str, int, str]] = []
    for path, source in sources.items():
        where = report.ascii_inline(path)
        try:
            # A warning about an invalid escape would print a character of the file
            # raw, and where warnings are errors the file would not parse.
            with warnings.catch_warnings():
                warnings.simplefilter("ignore", SyntaxWarning)
                tree = ast.parse(source, filename=where)
        except (SyntaxError, ValueError, MemoryError, RecursionError) as error:
            line = getattr(error, "lineno", None) or "unknown"
            found.append((path, 0, f"{where} cannot be parsed (line {line})"))
            continue
        for node, inside in _walk(tree):
            if not isinstance(node, (ast.stmt, ast.expr)):
                continue
            problems: list[str] = []
            if inside is not None:
                problems = [
                    f"imports {'a module' if name is None else _shown(name)} "
                    f"inside {_shown(inside)}"
                    for name in _imported(node)
                ]
            elif isinstance(node, ast.Call) and _callee(node) == "research_run":
                problems = ["opens research_run outside a function"]
            found += [
                (path, node.lineno, f"{where}:{node.lineno}: {problem}")
                for problem in problems
            ]
    return [text for _, _, text in sorted(found)]


def _refuse_late_imports(sha: str, tracked: Sequence[str]) -> None:
    """Refuse a study file that imports inside a function or opens the run outside
    one. Each `.py` file among `tracked` is read as `sha` holds it. Start check 6 of
    a confirmatory run compares what is loaded by then; a module imported later is
    compared only at the finish, after the held-back days were read.
    """
    problems = _import_problems(
        {
            name: _git_run("cat-file", "blob", f"{sha}:{name}", timeout=_GIT_SECONDS)
            for name in tracked
            if name.endswith(".py")
        }
    )
    if not problems:
        return
    if len(problems) > 20:
        problems[20:] = [f"and {len(problems) - 20} more"]
    raise _refusal(
        "the plan's code and the study's entry files must import everything at the "
        "top, and open research_run inside a function:\n" + "\n".join(problems)
    )


def _check_tree(sha: str, paths: Sequence[str]) -> None:
    """HEAD is still the pinned commit and nothing under `paths` differs from it.

    `status` compares the files on disk with HEAD, which another session can move,
    so a clean answer says nothing about `sha` unless HEAD is still it."""
    state = _git_run(
        "status",
        "--porcelain=v2",
        "--branch",
        "--untracked-files=all",
        "--",
        *paths,
        timeout=_GIT_SECONDS,
    )
    lines = state.decode("utf-8", errors="replace").splitlines()
    oid = "# branch.oid "
    head = next((line[len(oid) :] for line in lines if line.startswith(oid)), "")
    if head != sha:
        raise _refusal(
            f"HEAD is no longer at {sha[:12]} (git status reads "
            f"{head[:12] or 'no commit'}), so the files on disk cannot be checked "
            "against the commit being locked: run lock again"
        )
    dirty = [line for line in lines if not line.startswith("#")]
    if dirty:
        raise _refusal(
            "the plan file, its code paths, the holiday table and the study's entry "
            "files must be clean:\n" + "\n".join(dirty)
        )


def _check_commit(sha: str, plan: plan_module.Plan) -> list[str]:
    """The pinned commit is on origin/main, holds the plan, its code and its study's
    entry files exactly as they are on disk, and can run its own forward test.
    The holiday table on disk is the commit's too: the coverage checks that
    follow read that file, so an uncommitted extension would lock a SHA whose
    table is short. Returns the names git tracks under the plan's paths."""
    _git_run("fetch", "origin", timeout=_FETCH_SECONDS)
    try:
        _git_run(
            "merge-base", "--is-ancestor", sha, "origin/main", timeout=_GIT_SECONDS
        )
    except _GitFailed as error:
        if error.returncode != 1:  # 1 is git's "no"; anything else is a failure
            raise
        raise _refusal(
            f"commit {sha[:12]} is not on origin/main: push it first, so a later "
            "rebase cannot strand the locked commit"
        ) from None
    paths = [_plan_path(plan), *plan.code, *registry.STUDIES[plan.study].entry_files]
    listed = _git_run(
        "ls-tree", "-r", "-z", "--name-only", sha, "--", *paths, timeout=_GIT_SECONDS
    )
    tracked = listed.decode("utf-8", errors="replace").split("\0")
    for path in paths:
        folder = path.endswith("/")
        if not any(
            name == path or (folder and name.startswith(path)) for name in tracked
        ):
            raise _refusal(f"{path} is not tracked at {sha[:12]}")
    _check_tree(sha, [*paths, sessions.TABLE_PATH])
    try:
        _git_run("cat-file", "-e", f"{sha}:{_FORWARD_MODULE}", timeout=_GIT_SECONDS)
    except _GitFailed as error:
        raise _refusal(
            f"commit {sha[:12]} has no {_FORWARD_MODULE}, so it could not run its "
            f"own forward test: lock at the tip of main ({error})"
        ) from None
    return tracked


def _check_forward_room(plan: plan_module.Plan, now: datetime) -> None:
    """The holiday table holds, after a lock at `now`, every session a forward set
    may walk. A forward run reads the table of the locked commit, which never
    changes, so a table that ends too soon would refuse every later forward run."""
    last = sessions.table_last_year()
    needed = forward.STARVED_FACTOR * plan.n_sessions
    after_lock = sessions.trading_days(forward.lock_day(now), date(last, 12, 31))
    count = len(forward.eligible_sessions(now, after_lock))
    if count < needed:
        raise _refusal(
            "windows.forward: the holiday table (nightly/src/calendar_nyse.py) ends "
            f"in {last} and holds only {count} sessions after the lock, fewer than "
            f"the {needed} a forward set may walk, so extend the table on main before "
            "this plan is locked"
        )


def _check_history(plan: plan_module.Plan, now: datetime) -> None:
    """Both history windows end before the lock day in New York, the holiday table
    covers the forward test (`_check_forward_room`), and the holdout holds enough
    sessions to judge: each gives at most one observation."""
    lock_day = now.astimezone(ZoneInfo("America/New_York")).date()
    plan_module.check_lock_windows(plan, lock_day)
    _check_forward_room(plan, now)
    holdout = plan.holdout
    if holdout is None:
        return
    try:
        count = len(sessions.trading_days(holdout.start, holdout.end))
    except sessions.CalendarOutOfRange as error:
        raise _refusal(
            f"windows.holdout: the session calendar cannot cover it ({error})"
        ) from None
    needed = plan.thresholds["min_n"]
    if count < needed:
        raise _refusal(
            f"windows.holdout: {count} NYSE sessions, fewer than "
            f"verdict.thresholds.min_n ({needed}), so it could never have enough "
            "observations"
        )


def _refuse_unreadable(scan: records.PlanScan) -> None:
    """Every plan with a verified signature can be read: the forward candidates of
    one that can't are unknown, so no family's m is known. A plan object that is
    not verified blocks nothing: it cannot be removed, so it would block for good."""
    found = [
        f"{records.plan_key(view.study, view.plan_id)} ({view.unreadable_reason})"
        for view in scan.plans
        if view.signature == "verified" and view.locked is None
    ]
    if found:
        raise _refusal(
            f"{len(found)} plan(s) with a verified signature cannot be read, so no "
            f"family's m can be known: {'; '.join(found)}"
        )


def _show_family(
    ledger_store: store.LedgerStore,
    plan: plan_module.Plan,
    sha: str,
    scan: records.PlanScan,
    now: datetime,
) -> None:
    """Print what the owner is about to sign and join: the commit first, then the
    family with this plan in it, its m and threshold, the holdout's state and every
    plan object ignored."""
    runs = report.facts_of(ledger_store, scan, now, joining={plan.study})
    plans = [(locked.plan, view.last_modified) for view, locked in scan.counted()]
    [mine] = [
        one
        for one in family.families([*plans, (plan, now)], runs)
        if any(member is plan for member, _ in one.plans)
    ]
    m, bar = family.threshold(mine)
    holdout = family.holdout_status(
        plan, None, None, mine, runs, epoch=constants.LEDGER_EPOCH
    )
    lines = [
        f"Locking {plan.study}/{plan.plan_id} at commit {sha}",
        "The family this plan would join, in lock order:",
    ]
    for member, locked_at in mine.plans:
        when = (
            "this plan, not yet locked"
            if member is plan
            else f"locked {_central_time(locked_at)}"
        )
        lines.append(
            f"  {member.study}/{member.plan_id}: {member.forward_candidates} "
            f"forward candidate(s), {when}"
        )
    lines.append(f"m = {m}, forward p <= {bar:.6g}")
    lines.append(f"Holdout: {holdout.state}")
    lines += [f"  - {reason}" for reason in holdout.reasons]
    lines += report.understated_lines(scan)
    lines.append(f"Unpinned params: {', '.join(plan.unpinned_params) or 'none'}")
    ignored = scan.uncounted()
    if ignored:
        lines.append("Plan objects that do not count (ignored: they block nothing):")
        lines += [
            f"  {records.plan_key(view.study, view.plan_id)}: {view.signature} "
            f"({view.signature_reason})"
            for view in ignored
        ]
    # Escaped line by line: a plan's own text must not move the cursor or add a
    # line above the owner's prompt. ASCII, because a redirected Windows console
    # cannot encode every character.
    print("\n".join(report.ascii_inline(line) for line in lines))


def _ask(prompt: str) -> str:
    """The owner's answer; "" when there is no input left to read."""
    try:
        return input(prompt).strip()
    except EOFError:
        return ""


def _refuse_redaction(record: dict[str, Any], key: str, known: dict[str, str]) -> None:
    """Redaction leaves the whole object as it is, the signature, hashes and time
    included: a changed object could never verify, and would use up the plan_id."""
    body = ledger._clean_body(record, key, known)
    if body == ledger._canonical_json(record):
        return
    redacted = json.loads(body)
    changed = ", ".join(
        sorted(name for name, value in record.items() if redacted.get(name) != value)
    )
    raise _refusal(
        f"redaction would change the object's {changed} field(s), which hold a "
        "secret value: nothing was written, and the plan id is still free"
    )


def _print_locked(ledger_store: store.LedgerStore, key: str, name: str) -> None:
    """Say the plan is locked, with the time R2 gave its object. The object is
    written and permanent by now, so a look-up that fails, or finds nothing, must
    not read as a failed lock."""
    try:
        written = ledger_store.head(key)
    except store.LedgerUnavailable:
        written = None
    if written is None:
        print(f"locked {name}; its lock time could not be read")
    else:
        print(f"locked {name} at {_central_time(written.last_modified)}")


def _lock(args: argparse.Namespace) -> int:
    """Sign a plan and write it to the ledger once every check has passed.

    The checks run in this order, and the first that fails ends the command with
    nothing written: the plan file and the commit, the study files' imports, the
    ledger's plans and signer, the owner's two answers, then the signature and the
    object itself.
    """
    if _claude_refused("lock"):
        return 2
    # Read once and named from then on: other sessions share the main folder, so
    # HEAD can move while the owner reads and types.
    sha = _git_run("rev-parse", "HEAD", timeout=_GIT_SECONDS).decode("ascii").strip()
    plan, text = _committed_plan(Path(args.plan), sha)
    known = redact.secret_values()
    _refuse_secrets(plan, text, known)
    _refuse_late_imports(sha, _check_commit(sha, plan))

    ledger_store = store.open_store()
    key = records.plan_key(plan.study, plan.plan_id)
    if ledger_store.head(key) is not None:
        raise _refusal(
            f"{key} is already locked, and a plan object is written once: a changed "
            "plan takes a new plan_id and names this one in supersedes"
        )
    if plan.supersedes is not None:
        older = records.plan_key(plan.study, plan.supersedes)
        if ledger_store.head(older) is None:
            raise _refusal(
                f"supersedes: {plan.supersedes} names no plan object of this study "
                f"({older})"
            )
    now = _now()
    _check_history(plan, now)
    if ledger_store.head(constants.SIGNER_KEY) is None:
        raise _refusal("no signer key is stored: run init-signer once first")
    signer = ledger_store.get(constants.SIGNER_KEY)
    scan = records.scan_plans(ledger_store)
    _refuse_unreadable(scan)
    _show_family(ledger_store, plan, sha, scan, now)

    if _ask("Type the plan id to lock it: ") != plan.plan_id:
        raise _refusal("that is not the plan id: nothing was signed or written")
    if _ask("Sign and lock? Type yes: ") != "yes":
        raise _refusal("not confirmed with yes: nothing was signed or written")
    message = signing.lock_message(
        plan.study, plan.plan_id, plan_module.plan_sha256(plan), sha
    )
    signature = signing.sign(message, Path(args.key).expanduser())
    if not signing.verify(message, signature, signer):
        raise _refusal(
            "the stored signer rejects this signature (is --key the key that "
            "init-signer stored?): nothing was written, and the plan id is still free"
        )
    record = plan_module.plan_object(
        plan,
        text,
        sha,
        signature,
        claudecode=os.environ.get("CLAUDECODE"),
        client_time_utc=ledger.utc_text(_now()),
    )
    _refuse_redaction(record, key, known)
    ledger.put_record(ledger_store, key, record, known)
    _print_locked(ledger_store, key, f"{plan.study}/{plan.plan_id}")
    return 0


# ── checkout ────────────────────────────────────────────────────────────────


def _stored_plan(
    ledger_store: store.LedgerStore, study: str, plan_id: str
) -> plan_module.LockedPlan:
    """The locked plan at plans/{study}/{plan_id}.json, verified and read as
    `report` does it."""
    key = records.plan_key(study, plan_id)
    for view in records.scan_plans(ledger_store).plans:
        if (view.study, view.plan_id) != (study, plan_id):
            continue
        if view.locked is not None:
            return view.locked
        why = (
            view.unreadable_reason
            if view.signature == "verified"
            else view.signature_reason
        )
        raise store.LedgerError(
            f"checkout refused: {key} does not count (signature {view.signature}): "
            f"{why}"
        )
    raise store.LedgerError(f"checkout refused: no plan object at {key}")


def _worktree_at(target: Path) -> dict[str, str] | None:
    """git's entry for the worktree at `target`, by field name, or None."""
    listed = _git_run("worktree", "list", "--porcelain", timeout=_GIT_SECONDS)
    for block in listed.decode("utf-8", errors="replace").split("\n\n"):
        parts = (line.partition(" ") for line in block.splitlines())
        entry = {name: value for name, _, value in parts}
        path = entry.get("worktree")
        if path is not None and envfiles._same_folder(Path(path), target):
            return entry
    return None


def _checkout(args: argparse.Namespace) -> int:
    """Check out a locked plan's commit, detached and locked, under the main
    checkout's `.worktrees/`. It writes nothing to the ledger and signs nothing,
    so a Claude session may run it."""
    study, plan_id = args.study, args.plan_id
    sha = _stored_plan(store.open_store(), study, plan_id).locked_sha
    main_folder = envfiles._main_checkout(constants.REPO_ROOT) or constants.REPO_ROOT
    # Dots part the name: neither a study slug nor a plan id can hold one.
    target = main_folder / ".worktrees" / f"research.{study}.{plan_id}"
    found = _worktree_at(target) if target.is_dir() else None
    if found is None:
        _git_run(
            "worktree",
            "add",
            "--detach",
            str(target),
            sha,
            timeout=_WORKTREE_SECONDS,
        )
    elif found.get("HEAD") != sha:
        raise store.LedgerError(
            f"checkout refused: {target} is a worktree at "
            f"{found.get('HEAD', '')[:12]}, not at the locked {sha[:12]}"
        )
    if found is None or "locked" not in found:
        # Unlocked, a detached worktree at a commit of main is pruned a day later.
        _git_run(
            "worktree",
            "lock",
            "--reason",
            f"research plan {study}/{plan_id}: keep while the plan is open",
            str(target),
            timeout=_GIT_SECONDS,
        )
    # A folder's name comes from the disk, so it is escaped like any outside text.
    print(report.inline(str(target)))
    print(
        f"is at the locked commit {sha}. It links no data and no venv: ml/data/ "
        f"and the venvs live in the main folder, {report.inline(str(main_folder))}"
    )
    return 0


# ── the parser and main ─────────────────────────────────────────────────────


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
            "The probes are real writes: without the lock rule they may rewrite "
            "and delete the canaries, so run init again"
        ),
    ).set_defaults(run=_verify_lock)

    note = commands.add_parser(
        "note",
        help="add a note to a run that exists (records are never edited)",
        description=(
            "Add a note to a run. A note explains a run, such as an abandoned or "
            "errored one; it never changes a record."
        ),
    )
    note.add_argument("study", type=_study_slug, help="the run's study slug")
    note.add_argument("run_id", type=_run_id, help="the run's id")
    note.add_argument(
        "--text",
        required=True,
        type=_note_text,
        help="what to say (secret values are redacted)",
    )
    note.add_argument(
        "--author-kind",
        required=True,
        choices=_AUTHOR_KINDS,
        help="who is writing; a Claude Code session must say claude",
    )
    note.set_defaults(run=_note)

    runs = commands.add_parser(
        "list",
        help="one line per run, newest first",
        description=(
            "One line per run, newest first: run id, study, mode, status, "
            "lock=yes|no, start time (Chicago), note count, command."
        ),
    )
    runs.add_argument("--study", type=_study_slug, help="only this study's runs")
    runs.add_argument(
        "--since",
        type=_since,
        metavar="YYYY-MM-DD",
        help="only runs that started on this Chicago date or later",
    )
    runs.set_defaults(run=_list)

    study_report = commands.add_parser(
        "report",
        help="every run and plan behind a study, from the ledger alone",
        description=(
            "Print the study report: every run behind a study, its candidates, "
            "notes and metrics, how many variants the runs tried in all, and each "
            "plan locked for it with its family, holdout and historical verdict. It "
            "reads the ledger only, one run at a time. Exit 1 when a record could "
            "not be read, an object belongs to no run, a plan object does not "
            "count, a confirmatory run cannot be accounted for or a verdict cannot "
            "be computed."
        ),
    )
    study_report.add_argument(
        "study", type=_registered_study, help="a study slug in the registry"
    )
    study_report.add_argument(
        "--family",
        action="store_true",
        help="report every study in the study's families of locked plans",
    )
    study_report.set_defaults(run=_study_report)

    signer = commands.add_parser(
        "init-signer",
        help="store the public lock key, once (the owner's to run)",
        description=(
            "Store the public half of the owner's lock key. It signs every plan and "
            "cannot be replaced. ssh-keygen asks for the key's passphrase, to show "
            "the private half is the owner's. Refused in a Claude Code session."
        ),
    )
    signer.add_argument(
        "--key", required=True, help="the private key; its .pub lies beside it"
    )
    signer.set_defaults(run=_init_signer)

    lock = commands.add_parser(
        "lock",
        help="sign a plan and lock it into the ledger (the owner's to run)",
        description=(
            "Check a committed and pushed plan, show the family it would join, ask "
            "for the plan id and a yes, then sign it and write it once. Refused in "
            "a Claude Code session."
        ),
    )
    lock.add_argument("plan", help="the plan file, ml/plans/{study}/{plan_id}.yaml")
    lock.add_argument(
        "--key",
        default=_DEFAULT_LOCK_KEY,
        help=f"the private lock key (default {_DEFAULT_LOCK_KEY})",
    )
    lock.set_defaults(run=_lock)

    checkout = commands.add_parser(
        "checkout",
        help="check out a locked plan's commit in a worktree of the main folder",
        description=(
            "Check out the commit a plan was locked at, detached, in a locked "
            "worktree .worktrees/research.{study}.{plan_id} of the main folder. It "
            "links no data and no venv."
        ),
    )
    checkout.add_argument("study", type=_study_slug, help="the plan's study slug")
    checkout.add_argument("plan_id", type=_plan_id, help="the plan's id")
    checkout.set_defaults(run=_checkout)
    return parser


def _print_error(error: Exception) -> None:
    # An error can quote git, a remote or an object in the bucket: its control
    # characters must not reach the terminal. Its own line breaks stay.
    shown = report.clean(str(error), keep_newlines=True)
    print(f"research-ledger: {shown}", file=sys.stderr)


def main(argv: Sequence[str] | None = None) -> int:
    """Run one command and return its exit code."""
    try:
        args = _parser().parse_args(argv)
    except SystemExit as stop:  # --help (0) or a usage error (2)
        return int(stop.code or 0)
    try:
        return args.run(args)
    except store.LedgerConflict as error:
        _print_error(error)
        return 1
    except store.LedgerUnavailable as error:
        _print_error(error)
        return 2
    except store.LedgerError as error:  # a record the writer refused
        _print_error(error)
        return 1
