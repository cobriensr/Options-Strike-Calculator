"""Study plans: what a test depends on, fixed before its results count.

A plan is a YAML file at `ml/plans/{study}/{plan_id}.yaml` (`ml/plans/README.md`
explains each field). The owner signs it and locks it into the ledger. Its
`plan_sha256` is the sha256 of the parsed plan as canonical JSON, so layout,
comments and line endings change nothing and any value does.

Two layers, kept apart:

- `parse_plan` applies the YAML rules and each field's shape and type.
- `check_policy` applies every rule that names a list or a floor that may change
  later: the registry, the id patterns, the forward floors, the fill checks, the
  outcomes a verdict accepts, the verdict rules and their thresholds,
  `INFRA_MODULES`, and how fields relate.

Three rules of that second kind are `parse_plan`'s all the same:
`hypothesis.direction` is `above`, `multiple_comparisons.method` is `bh` or
`bonferroni`, and `bonferroni` takes no `q`. As with everything `parse_plan`
refuses, a later change may allow more there and must not refuse more.

`load_plan_file` (what `lock` uses) applies both. `parse_plan_object`, which reads
a stored plan, applies only `parse_plan` and the floor of 1 on
`forward_candidates`: a plan held to today's policy would become unreadable when a
rule changes, drop out of its family and lower the family's m, which loosens the
threshold. So a change to `parse_plan` must still accept every plan a past `lock`
wrote.

Importing this module reads no file. yaml is imported inside `_load_yaml`.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from types import MappingProxyType
from typing import Any

from . import constants, registry, signing, verdict
from .store import LedgerError


class PlanInvalid(LedgerError):
    """A plan that cannot be used. The message starts with the field's path."""


@dataclass(frozen=True)
class Outcome:
    """One of the outcome definitions the owner's rule names."""

    name: str
    number: int
    words: str
    verdict_ok: bool  # whether a verdict may be judged on it
    needs_threshold: bool  # whether it takes outcome.threshold_pct


OUTCOMES: Mapping[str, Outcome] = MappingProxyType(
    {
        outcome.name: outcome
        for outcome in (
            Outcome("peak-above-entry", 1, "peak above entry", False, False),
            Outcome("peak-multiple", 2, "peak ≥ N×", False, True),
            Outcome(
                "realized-nonnegative",
                3,
                "realized exit ≥ 0% under a stated policy",
                True,
                False,
            ),
            Outcome("realized-above", 4, "realized exit ≥ +N%", True, True),
        )
    }
)

# The names a plan's windows.forward.fill_check may take. A new one is an owner read.
# `fills.py` holds what each one asks the database; a test keeps the two in step.
# A fire is settled once the pass has examined it, so a settled value may be NULL.
FILL_CHECKS: Mapping[str, str] = MappingProxyType(
    {
        "lottery-trail30-10-settled": (
            "every lottery_finder_fires row that session is settled for "
            "realized_trail30_10_pct (outcome_tape_version)"
        ),
        "lottery-hard30m-settled": (
            "every lottery_finder_fires row that session is settled for "
            "realized_hard30m_pct (outcome_tape_version)"
        ),
        "lottery-tier50-holdeod-settled": (
            "every lottery_finder_fires row that session is settled for "
            "realized_tier50_holdeod_pct (outcome_tape_version)"
        ),
        "lottery-eod-settled": (
            "every lottery_finder_fires row that session is settled for "
            "realized_eod_pct (outcome_tape_version)"
        ),
        "lottery-flow-inversion-settled": (
            "every lottery_finder_fires row that session is settled for "
            "realized_flow_inversion_pct (inversion_version)"
        ),
        "final-at-close": (
            "the session has closed: for an outcome known at the 16:00 New York close"
        ),
    }
)

_MIN_FORWARD_SESSIONS = 40  # sessions with trades
_MIN_FORWARD_TRADES = 30


@dataclass(frozen=True)
class Window:
    """Both ends included."""

    start: date
    end: date


@dataclass(frozen=True)
class Plan:
    """A parsed plan. `raw` is the parsed YAML mapping, which the hash covers."""

    study: str
    plan_id: str
    supersedes: str | None
    why_superseded: str | None
    related_studies: tuple[str, ...]
    question: str
    hypothesis: str  # its statement; the direction is always "above"
    population: Mapping[str, str]
    tune: Window
    holdout: Window | None
    n_sessions: int
    min_trades: int
    fill_check: str
    outcome: str
    threshold_pct: float | None
    exit_policy: str
    variant_space: Mapping[str, Any]
    max_variants: int  # every variant a run records, rivals included
    forward_candidates: int
    rivals: tuple[tuple[str, int], ...]  # (variant, tuning budget)
    budget_asymmetry: str | None
    seeds: tuple[int, ...]
    rule: str
    thresholds: Mapping[str, Any]
    correction: verdict.Correction
    params: Mapping[str, Any]
    unpinned_params: tuple[str, ...]
    code: tuple[str, ...]
    raw: Mapping[str, Any]


# ── reading the YAML ────────────────────────────────────────────────────────

_TAG = "tag:yaml.org,2002:"
_PLAIN_TAGS = frozenset({"str", "int", "float", "bool", "null", "timestamp"})
_PLAIN_INT = re.compile(r"-?(0|[1-9][0-9]*)")
# The exponent's sign is required because PyYAML reads `1.0e5` as text.
_PLAIN_FLOAT = re.compile(r"-?(0|[1-9][0-9]*)\.[0-9]+([eE][-+][0-9]+)?")
# A number written so that PyYAML reads it as text, such as 1e5.
_NUMBER_AS_TEXT = re.compile(r"[-+]?[0-9._]*[0-9][0-9._]*([eE][-+]?[0-9]+)?")
_PLAIN_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")


def _join(path: str, key: str) -> str:
    return f"{path}.{key}" if path else key


def _load_yaml(text: str) -> Any:
    """The one YAML document in `text`, or `PlanInvalid`.

    PyYAML's SafeLoader alone would keep the last of two equal keys, read `off` as
    False and `010` as 8, and let an alias repeat a value in several places. Each of
    these can change a plan unseen, so each is refused: duplicate keys, keys that
    are not text, anchors, aliases, merge keys, written tags, numbers that are not
    plain decimal, booleans not written `true` or `false`, and timestamps with a
    time.
    """
    import yaml

    class Loader(yaml.SafeLoader):
        def compose_node(self, parent: Any, index: Any) -> Any:
            event = self.peek_event()
            what = None
            if isinstance(event, yaml.AliasEvent):
                what = "an alias"
            elif event.anchor is not None:
                what = "an anchor"
            elif event.tag is not None:
                what = "a tag"
            if what is not None:
                line = event.start_mark.line + 1
                raise PlanInvalid(f"line {line}: {what} is not allowed in a plan")
            return super().compose_node(parent, index)

    try:
        loader = Loader(text)
        try:
            node = loader.get_single_node()
            if node is None:
                raise PlanInvalid("the plan is empty")
            _check_node(node, "")
            return loader.construct_document(node)
        finally:
            loader.dispose()
    except yaml.YAMLError as error:
        raise PlanInvalid(f"not valid YAML: {error}") from None
    except ValueError as error:  # the scanner's own, as for the escape \U99999999
        raise PlanInvalid(f"not valid YAML: {error}") from None
    except RecursionError:
        raise PlanInvalid("the plan is nested too deeply") from None


def _check_node(node: Any, path: str) -> None:
    """Refuse what `_load_yaml` lists, on a composed node and all it holds."""
    name = path or "the plan"
    if node.id == "sequence":
        for position, item in enumerate(node.value):
            _check_node(item, f"{path}[{position}]")
        return
    if node.id == "mapping":
        seen: set[str] = set()
        for key, value in node.value:
            if key.tag == f"{_TAG}merge":
                raise PlanInvalid(f"{name}: a merge key (<<) is not allowed")
            if key.tag != f"{_TAG}str":
                written = key.value if key.id == "scalar" else "a collection"
                raise PlanInvalid(f"{name}: the key {written!r:.60} is not text")
            inside = _join(path, key.value)
            if key.value in seen:
                raise PlanInvalid(f"{inside}: duplicate key")
            seen.add(key.value)
            _check_node(key, inside)
            _check_node(value, inside)
        return
    _check_scalar(node, name)


def _check_scalar(node: Any, name: str) -> None:
    kind = node.tag.removeprefix(_TAG)
    text = node.value
    shown = f"{text!r:.60}"
    if kind not in _PLAIN_TAGS:
        raise PlanInvalid(f"{name}: {shown} is not allowed in a plan")
    plain = {"int": _PLAIN_INT, "float": _PLAIN_FLOAT}.get(kind)
    # Finite as a float, whole numbers too: every threshold is computed as one.
    if plain is not None and not (plain.fullmatch(text) and math.isfinite(float(text))):
        raise PlanInvalid(f"{name}: write {shown} as a plain decimal number")
    if kind == "bool" and text not in ("true", "false"):
        raise PlanInvalid(
            f"{name}: YAML reads {shown} as a boolean; "
            "write true or false, or quote it as text"
        )
    if kind == "timestamp":
        if not _PLAIN_DATE.fullmatch(text):
            raise PlanInvalid(f"{name}: a time is not allowed; write YYYY-MM-DD")
        try:
            date.fromisoformat(text)
        except ValueError:
            raise PlanInvalid(f"{name}: {shown} is not on the calendar") from None
    if kind == "str":
        if node.style is None and _NUMBER_AS_TEXT.fullmatch(text):
            raise PlanInvalid(
                f"{name}: {shown} reads as text; "
                "write a plain decimal number, or quote it as text"
            )
        try:
            text.encode("utf-8")
        except UnicodeEncodeError:
            raise PlanInvalid(f"{name}: not valid Unicode text") from None


# ── each field's shape and type ─────────────────────────────────────────────


def _mapping(
    value: Any,
    path: str,
    required: set[str],
    optional: set[str] | frozenset[str] = frozenset(),
) -> dict[str, Any]:
    """`value` as a mapping with every `required` key and no key outside both."""
    if not isinstance(value, dict):
        raise PlanInvalid(f"{path or 'the plan'}: must be a mapping")
    unknown = sorted(set(value) - required - optional)
    if unknown:
        raise PlanInvalid(f"{_join(path, unknown[0])}: unknown key")
    missing = sorted(required - set(value))
    if missing:
        raise PlanInvalid(f"{_join(path, missing[0])}: missing")
    return value


def _list(value: Any, path: str) -> list[Any]:
    if not isinstance(value, list):
        raise PlanInvalid(f"{path}: must be a list")
    return value


def _text(value: Any, path: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise PlanInvalid(f"{path}: must be non-empty text")
    return value


def _optional_text(value: Any, path: str) -> str | None:
    return None if value is None else _text(value, path)


def _whole(value: Any, path: str) -> int:
    """A plain int: not a bool (an int subclass) and not a float such as 40.0."""
    if type(value) is not int:
        raise PlanInvalid(f"{path}: must be a whole number")
    return value


def _number(value: Any, path: str) -> int | float:
    if type(value) not in (int, float):
        raise PlanInvalid(f"{path}: must be a number")
    return value


def _date(value: Any, path: str) -> date:
    if type(value) is not date:
        raise PlanInvalid(f"{path}: must be a date (YYYY-MM-DD, not quoted)")
    return value


def _plain(value: Any, path: str) -> None:
    """Text, a number, a boolean, null, or lists and mappings of these."""
    if isinstance(value, dict):
        for key, entry in value.items():
            _plain(entry, f"{path}.{key}")
    elif isinstance(value, list):
        for position, entry in enumerate(value):
            _plain(entry, f"{path}[{position}]")
    elif value is not None and not isinstance(value, (str, int, float)):
        raise PlanInvalid(
            f"{path}: must be text, a number, true, false, null, or a list or "
            "mapping of these (write a date as quoted text)"
        )


def _window(value: Any, path: str) -> Window:
    ends = _mapping(value, path, {"start", "end"})
    return Window(
        _date(ends["start"], f"{path}.start"), _date(ends["end"], f"{path}.end")
    )


def _repo_path(value: Any, path: str) -> str:
    text = _text(value, path)
    parts = text.removesuffix("/").split("/")
    if any(part in ("", ".", "..") for part in parts) or set(text) & set("\\:*?["):
        raise PlanInvalid(
            f"{path}: must be a repo-relative path with / separators, no . or .. "
            "part and none of \\ : * ? [ (a folder ends in /); for a path that "
            "holds one, list the nearest folder above it that holds none"
        )
    return text


# The thresholds of today's rules. One a later rule adds is only checked to be plain.
_THRESHOLD_TYPES = {
    "rival": _text,
    "min_rate": _number,
    "min_mean": _number,
    "margin": _number,
    "min_n": _whole,
    "block_days": _whole,
}


def _correction(value: Any) -> verdict.Correction:
    path = "multiple_comparisons"
    entry = _mapping(value, path, {"method"}, {"q"})
    method = entry["method"]
    if method not in ("bh", "bonferroni"):
        raise PlanInvalid(f"{path}.method: must be bh or bonferroni")
    if method == "bonferroni" and "q" in entry:
        raise PlanInvalid(f"{path}.q: bonferroni takes no q")
    q = _number(entry["q"], f"{path}.q") if "q" in entry else None
    return verdict.Correction(method, q)


def parse_plan(text: str) -> Plan:
    """The plan in `text`: the YAML rules, then each field's shape and type.

    No registry or floor is consulted here. Three fixed rules are applied: the
    direction, the correction's methods, and no q for bonferroni (see the module
    docstring).
    """
    raw = _load_yaml(text)
    top = _mapping(
        raw,
        "",
        {
            "study",
            "plan_id",
            "supersedes",
            "related_studies",
            "question",
            "hypothesis",
            "population",
            "windows",
            "outcome",
            "variants",
            "rivals",
            "seeds",
            "verdict",
            "params",
            "code",
        },
        {
            "why_superseded",
            "forward_candidates",
            "budget_asymmetry",
            "multiple_comparisons",
            "unpinned_params",
        },
    )
    hypothesis = _mapping(top["hypothesis"], "hypothesis", {"statement", "direction"})
    if hypothesis["direction"] != "above":
        raise PlanInvalid(
            "hypothesis.direction: must be above; state a downward claim as one "
            "that is above, such as a win rate"
        )
    population = _mapping(top["population"], "population", {"description", "code_ref"})
    windows = _mapping(top["windows"], "windows", {"tune", "holdout", "forward"})
    forward = _mapping(
        windows["forward"],
        "windows.forward",
        {"n_sessions", "min_trades", "fill_check"},
    )
    outcome = _mapping(
        top["outcome"], "outcome", {"definition", "exit_policy"}, {"threshold_pct"}
    )
    threshold_pct = outcome.get("threshold_pct")
    if threshold_pct is not None:
        threshold_pct = float(_number(threshold_pct, "outcome.threshold_pct"))
    variants = _mapping(top["variants"], "variants", {"space", "max_variants"})
    if not isinstance(variants["space"], dict):
        raise PlanInvalid("variants.space: must be a mapping")
    max_variants = _whole(variants["max_variants"], "variants.max_variants")
    rivals = []
    for position, entry in enumerate(_list(top["rivals"], "rivals")):
        path = f"rivals[{position}]"
        rival = _mapping(entry, path, {"variant", "tuning_budget"})
        rivals.append(
            (
                _text(rival["variant"], f"{path}.variant"),
                _whole(rival["tuning_budget"], f"{path}.tuning_budget"),
            )
        )
    judged = _mapping(top["verdict"], "verdict", {"rule", "thresholds"})
    thresholds = judged["thresholds"]
    if not isinstance(thresholds, dict):
        raise PlanInvalid("verdict.thresholds: must be a mapping")
    for key, value in thresholds.items():
        _THRESHOLD_TYPES.get(key, _plain)(value, f"verdict.thresholds.{key}")
    if "multiple_comparisons" in top:
        correction = _correction(top["multiple_comparisons"])
    else:
        correction = verdict.Correction("none", None)
    params = top["params"]
    if not isinstance(params, dict):
        raise PlanInvalid("params: must be a mapping (it may be empty)")
    _plain(params, "params")
    code = tuple(
        _repo_path(entry, f"code[{position}]")
        for position, entry in enumerate(_list(top["code"], "code"))
    )
    if not code:
        raise PlanInvalid("code: name at least one path")
    return Plan(
        study=_text(top["study"], "study"),
        plan_id=_text(top["plan_id"], "plan_id"),
        supersedes=_optional_text(top["supersedes"], "supersedes"),
        why_superseded=_optional_text(top.get("why_superseded"), "why_superseded"),
        related_studies=tuple(
            _text(slug, f"related_studies[{position}]")
            for position, slug in enumerate(
                _list(top["related_studies"], "related_studies")
            )
        ),
        question=_text(top["question"], "question"),
        hypothesis=_text(hypothesis["statement"], "hypothesis.statement"),
        population={
            key: _text(population[key], f"population.{key}")
            for key in ("description", "code_ref")
        },
        tune=_window(windows["tune"], "windows.tune"),
        holdout=None
        if windows["holdout"] is None
        else _window(windows["holdout"], "windows.holdout"),
        n_sessions=_whole(forward["n_sessions"], "windows.forward.n_sessions"),
        min_trades=_whole(forward["min_trades"], "windows.forward.min_trades"),
        fill_check=_text(forward["fill_check"], "windows.forward.fill_check"),
        outcome=_text(outcome["definition"], "outcome.definition"),
        threshold_pct=threshold_pct,
        exit_policy=_text(outcome["exit_policy"], "outcome.exit_policy"),
        variant_space=variants["space"],
        max_variants=max_variants,
        forward_candidates=_whole(
            top.get("forward_candidates", 1), "forward_candidates"
        ),
        rivals=tuple(rivals),
        budget_asymmetry=_optional_text(
            top.get("budget_asymmetry"), "budget_asymmetry"
        ),
        seeds=tuple(
            _whole(seed, f"seeds[{position}]")
            for position, seed in enumerate(_list(top["seeds"], "seeds"))
        ),
        rule=_text(judged["rule"], "verdict.rule"),
        thresholds=thresholds,
        correction=correction,
        params=params,
        unpinned_params=tuple(
            _text(entry, f"unpinned_params[{position}]")
            for position, entry in enumerate(
                _list(top.get("unpinned_params", []), "unpinned_params")
            )
        ),
        code=code,
        raw=raw,
    )


# ── today's policy ──────────────────────────────────────────────────────────


def check_policy(plan: Plan) -> None:
    """Today's rules for a plan about to be locked, or `PlanInvalid`.

    A stored plan is never held to these (see the module docstring).
    """
    try:
        registry.require_registered(plan.study)
    except LedgerError as error:
        raise PlanInvalid(f"study: {error}") from None
    _check_identity(plan)
    _check_windows(plan)
    _check_outcome(plan)
    _check_variants(plan)
    _check_verdict(plan)
    _check_unpinned(plan)
    _check_code(plan)


def _check_identity(plan: Plan) -> None:
    for field, value in (("plan_id", plan.plan_id), ("supersedes", plan.supersedes)):
        if value is not None and not constants.PLAN_ID_RE.fullmatch(value):
            raise PlanInvalid(
                f"{field}: {value!r:.80} does not match {constants.PLAN_ID_RE.pattern}"
            )
    if (plan.supersedes is None) != (plan.why_superseded is None):
        raise PlanInvalid(
            "why_superseded: give it when, and only when, supersedes is set"
        )
    for position, slug in enumerate(plan.related_studies):
        if not constants.STUDY_SLUG_RE.fullmatch(slug):
            raise PlanInvalid(
                f"related_studies[{position}]: {slug!r:.80} is not a study slug"
            )


def _check_windows(plan: Plan) -> None:
    if plan.tune.start > plan.tune.end:
        raise PlanInvalid("windows.tune: starts after it ends")
    if plan.holdout is not None:
        if plan.holdout.start > plan.holdout.end:
            raise PlanInvalid("windows.holdout: starts after it ends")
        if plan.holdout.start <= plan.tune.end:
            raise PlanInvalid("windows.holdout.start: must be after windows.tune.end")
    if plan.n_sessions < _MIN_FORWARD_SESSIONS:
        raise PlanInvalid(
            f"windows.forward.n_sessions: at least {_MIN_FORWARD_SESSIONS}"
        )
    if plan.min_trades < _MIN_FORWARD_TRADES:
        raise PlanInvalid(f"windows.forward.min_trades: at least {_MIN_FORWARD_TRADES}")
    if plan.fill_check not in FILL_CHECKS:
        raise PlanInvalid(
            f"windows.forward.fill_check: must be one of {sorted(FILL_CHECKS)}"
        )


def _check_outcome(plan: Plan) -> None:
    outcome = OUTCOMES.get(plan.outcome)
    if outcome is None or not outcome.verdict_ok:
        accepted = sorted(name for name, one in OUTCOMES.items() if one.verdict_ok)
        raise PlanInvalid(f"outcome.definition: verdicts accept only {accepted}")
    if not outcome.needs_threshold:
        if plan.threshold_pct is not None:
            raise PlanInvalid(f"outcome.threshold_pct: {plan.outcome} takes none")
    elif plan.threshold_pct is None or not plan.threshold_pct > 0:
        raise PlanInvalid(f"outcome.threshold_pct: {plan.outcome} needs one above 0")


def _check_variants(plan: Plan) -> None:
    if plan.max_variants < 1:
        raise PlanInvalid("variants.max_variants: at least 1")
    names: set[str] = set()
    for position, (name, budget) in enumerate(plan.rivals):
        if not constants.VARIANT_RE.fullmatch(name):
            raise PlanInvalid(f"rivals[{position}].variant: not a variant name")
        if name in names:
            raise PlanInvalid(f"rivals[{position}].variant: listed twice")
        names.add(name)
        if budget < 0:
            raise PlanInvalid(f"rivals[{position}].tuning_budget: at least 0")
    # max_variants counts the rivals too; what is left are the candidates.
    candidate_cap = plan.max_variants - len(plan.rivals)
    if not 1 <= plan.forward_candidates <= candidate_cap:
        raise PlanInvalid(
            "forward_candidates: must be from 1 to max_variants minus the rivals "
            f"({candidate_cap})"
        )
    if plan.holdout is None and plan.forward_candidates != candidate_cap:
        raise PlanInvalid(
            "forward_candidates: with no holdout every candidate goes forward, "
            f"so it must be {candidate_cap}"
        )
    uneven = any(budget != candidate_cap for _, budget in plan.rivals)
    if uneven and plan.budget_asymmetry is None:
        raise PlanInvalid(
            "budget_asymmetry: required, because a tuning_budget differs from "
            f"the candidates' {candidate_cap}"
        )
    correction = plan.correction
    if correction.method == "none" and candidate_cap > 1:
        raise PlanInvalid("multiple_comparisons: required with more than one candidate")
    if correction.q is not None and not 0 < correction.q < 1:
        raise PlanInvalid("multiple_comparisons.q: must be between 0 and 1")


def _check_verdict(plan: Plan) -> None:
    rule = verdict.RULES.get(plan.rule)
    if rule is None:
        raise PlanInvalid(f"verdict.rule: must be one of {sorted(verdict.RULES)}")
    given = set(plan.thresholds)
    for key in sorted(rule.keys - given):
        raise PlanInvalid(f"verdict.thresholds.{key}: {rule.name} needs it")
    for key in sorted(given - rule.keys):
        raise PlanInvalid(f"verdict.thresholds.{key}: {rule.name} takes no such key")
    thresholds = plan.thresholds
    if "min_rate" in rule.keys and not 0 < thresholds["min_rate"] < 1:
        raise PlanInvalid("verdict.thresholds.min_rate: must be between 0 and 1")
    for key in ("min_n", "block_days"):
        if key in rule.keys and thresholds[key] < 1:
            raise PlanInvalid(f"verdict.thresholds.{key}: at least 1")
    # A forward set usually ends at n_sessions sessions with trades, so a
    # candidate that needs more days than that would almost always fail on too few.
    if thresholds["min_n"] > plan.n_sessions:
        raise PlanInvalid(
            "verdict.thresholds.min_n: at most windows.forward.n_sessions "
            f"({plan.n_sessions}), where a forward set usually ends"
        )
    if rule.bootstrap and thresholds["min_n"] < 2 * thresholds["block_days"]:
        raise PlanInvalid(
            "verdict.thresholds.min_n: at least twice block_days, "
            "below which the bootstrap has no p"
        )
    if "rival" in rule.keys and thresholds["rival"] not in dict(plan.rivals):
        raise PlanInvalid("verdict.thresholds.rival: must name a listed rival")
    if rule.bootstrap and not plan.seeds:
        raise PlanInvalid(f"seeds: {rule.name} needs one; the verdict uses the first")
    for position, seed in enumerate(plan.seeds):
        if seed < 0:
            raise PlanInvalid(f"seeds[{position}]: at least 0")


def _check_unpinned(plan: Plan) -> None:
    seen: set[str] = set()
    for name in plan.unpinned_params:
        if name in seen:
            raise PlanInvalid(f"unpinned_params: {name!r:.60} is listed twice")
        seen.add(name)
        if name in plan.params:
            raise PlanInvalid(f"unpinned_params: {name!r:.60} is pinned in params")


def _infra_entry(path: str) -> str | None:
    """The `INFRA_MODULES` entry that `path` is, lies under or holds, or None.

    A folder written without its slash still counts.
    """
    folder = path if path.endswith("/") else f"{path}/"
    for entry in constants.INFRA_MODULES:
        under = entry.endswith("/") and path.startswith(entry)
        if path == entry or under or entry.startswith(folder):
            return entry
    return None


def _check_code(plan: Plan) -> None:
    for position, path in enumerate(plan.code):
        entry = _infra_entry(path)
        if entry is not None:
            raise PlanInvalid(
                f"code[{position}]: {path!r:.80} is or holds {entry}, which "
                "INFRA_MODULES lists as shared by every study"
            )
        if not path.endswith("/") and (constants.REPO_ROOT / path).is_dir():
            raise PlanInvalid(f"code[{position}]: a folder ends in /")


# ── the file, the hash and the helpers ──────────────────────────────────────


def load_plan_file(path: Path) -> tuple[Plan, str]:
    """The plan in the file and its text, under today's policy.

    The file must be `ml/plans/{study}/{plan_id}.yaml` in the checkout.
    """
    try:
        text = Path(path).read_bytes().decode("utf-8")
    except (OSError, UnicodeDecodeError) as error:
        raise PlanInvalid(
            f"{path}: cannot be read as UTF-8 text ({type(error).__name__})"
        ) from None
    plan = parse_plan(text)
    check_policy(plan)
    home = Path("ml", "plans", plan.study, f"{plan.plan_id}.yaml")
    if Path(path).resolve() != (constants.REPO_ROOT / home).resolve():
        raise PlanInvalid(f"plan_id: this plan's file is {home.as_posix()}")
    return plan, text


def _iso_date(value: Any) -> str:
    if isinstance(value, date):
        return value.isoformat()
    raise TypeError(f"a plan cannot hold a {type(value).__name__}")


def canonical_plan(raw: Mapping[str, Any]) -> bytes:
    """`raw` as the canonical JSON the ledger writes, with dates as ISO text.

    The same options as `ledger._canonical_json`, written out here on purpose: a
    stored plan's hash must not move when the writer of run records changes.
    """
    return json.dumps(
        raw,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
        default=_iso_date,
    ).encode("utf-8")


def _sha256(raw: Mapping[str, Any]) -> str:
    return hashlib.sha256(canonical_plan(raw)).hexdigest()


def plan_sha256(plan: Plan) -> str:
    return _sha256(plan.raw)


def hit_threshold_pct(plan: Plan) -> float:
    """The day return at or above which a day counts as a hit."""
    if plan.outcome == "realized-nonnegative":
        return 0.0
    if plan.outcome == "realized-above" and plan.threshold_pct is not None:
        return plan.threshold_pct
    raise PlanInvalid(
        f"outcome.definition: {plan.outcome!r:.60} has no threshold for a verdict"
    )


def candidates(plan: Plan, recorded: Sequence[str]) -> tuple[str, ...]:
    """The recorded variants that are not rivals, in the order recorded."""
    rivals = dict(plan.rivals)
    return tuple(name for name in recorded if name not in rivals)


def check_lock_windows(plan: Plan, lock_day: date) -> None:
    """Both history windows must end before `lock_day`, the New York date of the
    lock, so no history window overlaps the forward sessions."""
    ends = [("windows.tune.end", plan.tune.end)]
    if plan.holdout is not None:
        ends.append(("windows.holdout.end", plan.holdout.end))
    for field, end in ends:
        if not end < lock_day:
            raise PlanInvalid(
                f"{field}: {end.isoformat()} must be before the lock day, "
                f"{lock_day.isoformat()}"
            )


# ── the stored plan object ──────────────────────────────────────────────────


@dataclass(frozen=True)
class LockedPlan:
    """A plan read back from its ledger object."""

    plan: Plan
    raw_text: str
    plan_sha256: str
    locked_sha: str
    signature: str
    claudecode: str | None
    client_time_utc: str


def plan_object(
    plan: Plan,
    raw_text: str,
    locked_sha: str,
    signature: str,
    *,
    claudecode: str | None,
    client_time_utc: str,
) -> dict[str, Any]:
    """The record `lock` writes at plans/{study}/{plan_id}.json."""
    return {
        "schema": constants.SCHEMA_VERSION,
        "study": plan.study,
        "plan_id": plan.plan_id,
        "plan": json.loads(canonical_plan(plan.raw)),
        "raw_text": raw_text,
        "plan_sha256": plan_sha256(plan),
        "locked_sha": locked_sha,
        "signature": signature,
        "signer_principal": signing.SIGNER_PRINCIPAL,
        "claudecode": claudecode,
        "client_time_utc": client_time_utc,
    }


def parse_plan_object(
    record: Mapping[str, Any], *, study: str, plan_id: str
) -> LockedPlan:
    """The locked plan in `record`, read from the key of `study` and `plan_id`.

    Integrity only: the record and its text name that study and plan, and its text,
    its `plan` field and its `plan_sha256` agree. Never `check_policy`. The
    signature is not verified here. Anything wrong raises `PlanInvalid`.

    One floor besides: `forward_candidates` at least 1, because the family's m is
    their sum. `check_policy` has required it since the first lock, so this refuses
    no plan a lock wrote.
    """
    if not isinstance(record, Mapping):
        raise PlanInvalid("the plan object: must be a mapping")
    for field in (
        "raw_text",
        "plan_sha256",
        "locked_sha",
        "signature",
        "client_time_utc",
    ):
        if not isinstance(record.get(field), str):
            raise PlanInvalid(f"{field}: the plan object has no such text")
    claudecode = record.get("claudecode")
    if claudecode is not None and not isinstance(claudecode, str):
        raise PlanInvalid("claudecode: must be text or null")
    plan = parse_plan(record["raw_text"])
    for field, key, parsed in (
        ("study", study, plan.study),
        ("plan_id", plan_id, plan.plan_id),
    ):
        if record.get(field) != key or parsed != key:
            raise PlanInvalid(
                f"{field}: the key says {key!r:.80}, the object "
                f"{record.get(field)!r:.80} and its text {parsed!r:.80}"
            )
    digest = plan_sha256(plan)
    if record["plan_sha256"] != digest:
        raise PlanInvalid("plan_sha256: does not match the plan's text")
    stored = record.get("plan")
    mismatch = "plan: does not match the plan's text"
    if not isinstance(stored, dict):
        raise PlanInvalid(mismatch)
    try:
        agrees = _sha256(stored) == digest
    except (TypeError, ValueError, RecursionError):
        agrees = False
    if not agrees:
        raise PlanInvalid(mismatch)
    if plan.forward_candidates < 1:
        raise PlanInvalid("forward_candidates: at least 1")
    return LockedPlan(
        plan,
        record["raw_text"],
        digest,
        record["locked_sha"],
        record["signature"],
        claudecode,
        record["client_time_utc"],
    )
