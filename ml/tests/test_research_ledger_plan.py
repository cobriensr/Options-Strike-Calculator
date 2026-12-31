"""Study plans: the YAML schema, today's policy, the canonical hash and the stored object.

Every plan here is the template (`ml/plans/_template.yaml`), a plan for the made-up
study `example-study`, with one thing changed. The study is registered for each test
with `monkeypatch`, no test touches R2 (the conftest's in-memory ledger stays in
place), and every name, date and number is made up.
"""

from __future__ import annotations

import copy
import json
from datetime import date
from pathlib import Path
from typing import Any

import pytest
import yaml

from research_ledger import constants, ledger, plan, registry
from research_ledger.plan import PlanInvalid, Window
from research_ledger.registry import Study
from research_ledger.verdict import Correction

STUDY = "example-study"
PLAN_ID = "exit-rules-v1"
TEMPLATE = Path(__file__).resolve().parents[1] / "plans" / "_template.yaml"
QUESTION = (
    "question: Does one of 14 new exit rules return more per day than the rule in use?"
)
SIGNATURE = "-----BEGIN SSH SIGNATURE-----\nmade-up\n-----END SSH SIGNATURE-----\n"
DROP = object()  # in `changed`: take the field out


@pytest.fixture(autouse=True)
def _example_study(monkeypatch):
    monkeypatch.setitem(registry.STUDIES, STUDY, Study(STUDY, (), (), ()))


def template_text() -> str:
    return TEMPLATE.read_text(encoding="utf-8")


def template_data() -> dict[str, Any]:
    return yaml.safe_load(template_text())


def dumped(data: Any) -> str:
    return yaml.safe_dump(data, sort_keys=False)


def edited(old: str, new: str) -> str:
    """The template's text with its one `old` replaced, for how a value is written."""
    text = template_text()
    assert text.count(old) == 1, old
    return text.replace(old, new)


def changed(changes: dict[str, Any]) -> str:
    """The template with each dotted path set to its value (`DROP` removes it)."""
    data = template_data()
    for dotted, value in changes.items():
        *parents, last = dotted.split(".")
        node: Any = data
        for part in parents:
            node = node[int(part)] if isinstance(node, list) else node[part]
        if value is DROP:
            del node[last]
        else:
            node[last] = copy.deepcopy(value)  # a later path may edit inside it
    return dumped(data)


def load(text: str) -> plan.Plan:
    """`parse_plan` and `check_policy`: `load_plan_file` without the file."""
    parsed = plan.parse_plan(text)
    plan.check_policy(parsed)
    return parsed


def refused(text: str, field: str, *, by=load) -> str:
    with pytest.raises(PlanInvalid) as caught:
        by(text)
    message = str(caught.value)
    assert message.startswith(f"{field}: "), message
    return message


def plan_file(root: Path, text: str, name: str = f"{PLAN_ID}.yaml") -> Path:
    path = root / "ml" / "plans" / STUDY / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(text.encode("utf-8"))
    return path


def stored(text: str | None = None) -> dict[str, Any]:
    """The plan object `lock` would write for `text`."""
    text = template_text() if text is None else text
    return plan.plan_object(
        plan.parse_plan(text),
        text,
        "a" * 40,
        SIGNATURE,
        claudecode=None,
        client_time_utc="2026-07-01T14:00:00Z",
    )


def read_object(record: Any, study: str = STUDY, plan_id: str = PLAN_ID):
    return plan.parse_plan_object(record, study=study, plan_id=plan_id)


# ── the template and the file rules ─────────────────────────────────────────


def test_the_template_is_a_valid_plan(tmp_path, monkeypatch):
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)

    parsed, text = plan.load_plan_file(plan_file(tmp_path, template_text()))

    assert text == template_text()
    assert (parsed.study, parsed.plan_id) == (STUDY, PLAN_ID)
    assert (parsed.supersedes, parsed.why_superseded) == (None, None)
    assert parsed.related_studies == ()
    assert parsed.hypothesis == "The best new exit rule beats the rule in use."
    assert parsed.tune == Window(date(2026, 1, 5), date(2026, 3, 31))
    assert parsed.holdout == Window(date(2026, 4, 1), date(2026, 6, 30))
    assert (parsed.n_sessions, parsed.min_trades) == (40, 30)
    assert parsed.fill_check in plan.FILL_CHECKS
    assert (parsed.outcome, parsed.threshold_pct) == ("realized-nonnegative", None)
    assert (parsed.max_variants, parsed.forward_candidates) == (15, 1)
    assert parsed.rivals == (("current-rule", 0),)
    assert parsed.budget_asymmetry
    assert parsed.seeds == (20260105,)
    assert parsed.rule == "beats_rival"
    assert parsed.thresholds == {
        "rival": "current-rule",
        "margin": 0.0,
        "min_n": 40,
        "block_days": 5,
    }
    assert parsed.correction == Correction("bh", 0.1)
    assert parsed.unpinned_params == ("data_dir", "out_dir", "forward")
    assert parsed.code == ("ml/src/example_study/",)
    assert parsed.raw == template_data()


def test_load_plan_file_wants_the_plans_own_path(tmp_path, monkeypatch):
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)

    with pytest.raises(PlanInvalid, match="^plan_id: "):
        plan.load_plan_file(plan_file(tmp_path, template_text(), "other.yaml"))
    crlf = template_text().replace("\n", "\r\n")
    _, text = plan.load_plan_file(plan_file(tmp_path, crlf))
    assert text == crlf  # the file as it is, line endings and all


@pytest.mark.parametrize("body", [None, b"question: \xff\xfe\n"])
def test_a_plan_file_that_cannot_be_read_raises_plan_invalid(tmp_path, body):
    path = tmp_path / "plan.yaml"
    if body is not None:
        path.write_bytes(body)

    with pytest.raises(PlanInvalid, match="cannot be read"):
        plan.load_plan_file(path)


# ── each rule, with the field named ─────────────────────────────────────────

RATE_RULE = {"rule": "rate_above", "thresholds": {"min_rate": 0.5, "min_n": 30}}
RIVAL_ROW = {"variant": "current-rule", "tuning_budget": 0}

REFUSALS: list[tuple[dict[str, Any], str]] = [
    ({"study": "unregistered-study"}, "study"),
    ({"study": DROP}, "study"),
    ({"plan_id": "Exit_Rules"}, "plan_id"),
    ({"supersedes": "Not A Plan", "why_superseded": "a data bug"}, "supersedes"),
    ({"supersedes": DROP}, "supersedes"),
    ({"supersedes": "exit-rules-v0"}, "why_superseded"),
    ({"why_superseded": "a data bug"}, "why_superseded"),
    ({"related_studies": ["Other Study"]}, "related_studies[0]"),
    ({"related_studies": "other-study"}, "related_studies"),
    ({"question": "  "}, "question"),
    ({"question": DROP}, "question"),
    ({"hypothesis.direction": "below"}, "hypothesis.direction"),
    ({"hypothesis.statement": DROP}, "hypothesis.statement"),
    ({"population.code_ref": ""}, "population.code_ref"),
    ({"population.description": DROP}, "population.description"),
    ({"windows.tune.start": date(2026, 4, 1)}, "windows.tune"),
    ({"windows.holdout.start": date(2026, 7, 1)}, "windows.holdout"),
    ({"windows.holdout.start": date(2026, 3, 31)}, "windows.holdout.start"),
    ({"windows.holdout": DROP}, "windows.holdout"),
    ({"windows.forward.n_sessions": 39}, "windows.forward.n_sessions"),
    ({"windows.forward.min_trades": 29}, "windows.forward.min_trades"),
    ({"windows.forward.fill_check": "made-up"}, "windows.forward.fill_check"),
    ({"outcome.definition": "made-up"}, "outcome.definition"),
    ({"outcome.exit_policy": ""}, "outcome.exit_policy"),
    ({"outcome.threshold_pct": 10}, "outcome.threshold_pct"),
    ({"variants.space": ["a"]}, "variants.space"),
    ({"variants.max_variants": 0}, "variants.max_variants"),
    ({"forward_candidates": 0}, "forward_candidates"),
    ({"forward_candidates": 15}, "forward_candidates"),
    ({"windows.holdout": None, "forward_candidates": 13}, "forward_candidates"),
    ({"rivals.0.tuning_budget": -1}, "rivals[0].tuning_budget"),
    ({"rivals.0.variant": "current rule"}, "rivals[0].variant"),
    ({"rivals": [dict(RIVAL_ROW), dict(RIVAL_ROW)]}, "rivals[1].variant"),
    ({"budget_asymmetry": DROP}, "budget_asymmetry"),
    ({"seeds": []}, "seeds"),
    ({"seeds": [-1]}, "seeds[0]"),
    ({"seeds": ["1"]}, "seeds[0]"),
    ({"verdict.rule": "made_up"}, "verdict.rule"),
    ({"verdict.thresholds": ["min_n"]}, "verdict.thresholds"),
    ({"verdict.thresholds.min_n": DROP}, "verdict.thresholds.min_n"),
    ({"verdict.thresholds.min_rate": 0.5}, "verdict.thresholds.min_rate"),
    ({"verdict.thresholds.rival": "someone-else"}, "verdict.thresholds.rival"),
    ({"verdict.thresholds.block_days": 0}, "verdict.thresholds.block_days"),
    (
        {"verdict": RATE_RULE, "verdict.thresholds.min_rate": 1.0},
        "verdict.thresholds.min_rate",
    ),
    (
        {"verdict": RATE_RULE, "verdict.thresholds.min_rate": 0.0},
        "verdict.thresholds.min_rate",
    ),
    (
        {"verdict": RATE_RULE, "verdict.thresholds.min_n": 0},
        "verdict.thresholds.min_n",
    ),
    ({"multiple_comparisons": DROP}, "multiple_comparisons"),
    ({"multiple_comparisons.q": 1.0}, "multiple_comparisons.q"),
    ({"multiple_comparisons.method": "none"}, "multiple_comparisons.method"),
    ({"multiple_comparisons.method": "bonferroni"}, "multiple_comparisons.q"),
    ({"params": DROP}, "params"),
    ({"code": []}, "code"),
    ({"code": ["ml\\src\\example_study\\"]}, "code[0]"),
    ({"code": ["/ml/src/example_study/"]}, "code[0]"),
    ({"code": ["ml/src/../utils/"]}, "code[0]"),
    ({"code": ["ml/src/*/"]}, "code[0]"),
    ({"extra": 1}, "extra"),
    ({"windows.forward.extra": 1}, "windows.forward.extra"),
    ({"verdict.extra": 1}, "verdict.extra"),
    # A value of the wrong type: not text, a mapping, a number or a whole number.
    ({"verdict.thresholds.min_n": 40.0}, "verdict.thresholds.min_n"),
    ({"question": 5}, "question"),
    ({"hypothesis": "it beats the rule"}, "hypothesis"),
    ({"windows.tune": None}, "windows.tune"),
    ({"verdict.thresholds.margin": "0"}, "verdict.thresholds.margin"),
    (
        {"outcome.definition": "realized-above", "outcome.threshold_pct": "10"},
        "outcome.threshold_pct",
    ),
    ({"multiple_comparisons.q": "0.1"}, "multiple_comparisons.q"),
]


@pytest.mark.parametrize(("changes", "field"), REFUSALS)
def test_each_rule_refuses_with_the_field_named(changes, field):
    refused(changed(changes), field)


@pytest.mark.parametrize(
    "changes",
    [
        {"supersedes": "exit-rules-v0", "why_superseded": "a data bug"},
        {"windows.holdout": None, "forward_candidates": 14},
        {
            "verdict": {
                "rule": "rate_above",
                "thresholds": {"min_rate": 0.5, "min_n": 1},
            },
            "seeds": [],
        },
        {
            "verdict": {
                "rule": "mean_return_above",
                "thresholds": {"min_mean": 0, "min_n": 10, "block_days": 5},
            }
        },
        # A shared path counts by whole segments: ml/src/research holds none.
        {"code": ["ml/src/spread_regime/", "ml/src/utils_of_mine.py"]},
        {"code": ["ml/src/research"]},
    ],
)
def test_the_other_shapes_a_plan_may_take(changes, tmp_path, monkeypatch):
    # An empty checkout: no made-up code path is taken for a folder that is there.
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)

    load(changed(changes))


def test_left_out_fields_take_their_defaults():
    parsed = load(
        changed(
            {
                "why_superseded": DROP,
                "variants.max_variants": 2,
                "rivals.0.tuning_budget": 1,
                "budget_asymmetry": DROP,
                "forward_candidates": DROP,
                "multiple_comparisons": DROP,
                "unpinned_params": DROP,
            }
        )
    )

    assert parsed.why_superseded is None
    assert parsed.budget_asymmetry is None
    assert parsed.forward_candidates == 1
    assert parsed.correction == Correction("none", None)
    assert parsed.unpinned_params == ()
    assert "forward_candidates" not in parsed.raw  # the hash covers the file alone


# ── what YAML would read as something else ──────────────────────────────────


def test_a_duplicate_key_is_refused():
    top = template_text() + "question: a second question\n"
    assert "duplicate" in refused(top, "question", by=plan.parse_plan)
    nested = edited("    min_n: 40\n", "    min_n: 40\n    min_n: 10\n")
    refused(nested, "verdict.thresholds.min_n", by=plan.parse_plan)


@pytest.mark.parametrize(
    ("old", "new", "field"),
    [
        (QUESTION, "question: off", "question"),
        (QUESTION, "question: no", "question"),
        (QUESTION, "question: true", "question"),
        ("rival: current-rule", "rival: on", "verdict.thresholds.rival"),
        (
            "fill_check: lottery-eod-settled",
            "fill_check: yes",
            "windows.forward.fill_check",
        ),
        ("min_n: 40", "min_n: true", "verdict.thresholds.min_n"),
        (
            "activation_pct: [10, 20]",
            "activation_pct: [on]",
            "variants.space.activation_pct[0]",
        ),
        ("  direction: above", "  on: above", "hypothesis"),
    ],
)
def test_a_yaml_boolean_where_text_is_expected_is_refused(old, new, field):
    refused(edited(old, new), field, by=plan.parse_plan)


@pytest.mark.parametrize(
    ("old", "new", "field"),
    [
        ("min_n: 40", "min_n: 010", "verdict.thresholds.min_n"),
        ("min_n: 40", "min_n: 1:30", "verdict.thresholds.min_n"),
        ("min_n: 40", "min_n: 1_000", "verdict.thresholds.min_n"),
        ("min_n: 40", "min_n: +40", "verdict.thresholds.min_n"),
        ("min_n: 40", "min_n: 0x28", "verdict.thresholds.min_n"),
        ("margin: 0.0", "margin: .nan", "verdict.thresholds.margin"),
        ("margin: 0.0", "margin: .inf", "verdict.thresholds.margin"),
        ("margin: 0.0", "margin: 1.0e+999", "verdict.thresholds.margin"),
        ("margin: 0.0", "margin: .5", "verdict.thresholds.margin"),
    ],
)
def test_yaml_1_1_number_forms_are_refused(old, new, field):
    message = refused(edited(old, new), field, by=plan.parse_plan)
    assert "plain decimal" in message


@pytest.mark.parametrize("new", ["margin: 1.0e5", "margin: 1e5"])
def test_a_number_that_yaml_reads_as_text_is_refused(new):
    message = refused(
        edited("margin: 0.0", new), "verdict.thresholds.margin", by=plan.parse_plan
    )
    assert "reads as text" in message


def test_a_signed_exponent_is_a_number_and_quoted_text_stays_text():
    margin = load(edited("margin: 0.0", "margin: 1.0e+5")).thresholds["margin"]

    assert (margin, type(margin)) == (100000.0, float)
    assert load(edited(QUESTION, 'question: "1e5"')).question == "1e5"


@pytest.mark.parametrize(
    ("new", "word"),
    [
        ("end: 2026-03-31 16:00:00", "time"),
        ("end: 2026-02-30", "calendar"),
        ('end: "2026-03-31"', "date"),
        ("end: 2026-3-31", "date"),
    ],
)
def test_only_a_plain_date_is_a_date(new, word):
    message = refused(
        edited("end: 2026-03-31", new), "windows.tune.end", by=plan.parse_plan
    )
    assert word in message


@pytest.mark.parametrize(
    ("old", "new", "word"),
    [
        (QUESTION, "question: &a Is it?", "anchor"),
        ("related_studies: []", "related_studies: *a", "alias"),
        ("max_variants: 15", "max_variants: 15\n  <<: *a", "alias"),
        ("max_variants: 15", "max_variants: 15\n  <<: {extra: 1}", "merge"),
        ("related_studies: []", "related_studies: !!set {a: null}", "tag"),
        (QUESTION, "question: !!binary aGVsbG8=", "tag"),
        (QUESTION, "question: !!python/name:os.system ''", "tag"),
        (QUESTION, "question: !!str Is it?", "tag"),
        ("end: 2026-03-31", "end: !!timestamp 2026-03-31", "tag"),
        ("max_variants: 15", "max_variants: =", "not allowed"),
    ],
)
def test_anchors_aliases_merge_keys_and_tags_are_refused(old, new, word):
    with pytest.raises(PlanInvalid) as caught:
        plan.parse_plan(edited(old, new))

    assert word in str(caught.value)


@pytest.mark.parametrize(
    "text",
    [
        "",
        "- a\n- b\n",
        "study: [unclosed\n",
        "study: a\n---\nstudy: b\n",
        "study: \x00\n",
        'study: "\\U99999999"\n',  # PyYAML raises a bare ValueError here
        "[" * 5000 + "]" * 5000,
    ],
    ids=["empty", "list", "syntax", "two-documents", "nul", "bad-escape", "deep"],
)
def test_text_that_is_no_plan_raises_plan_invalid(text):
    with pytest.raises(PlanInvalid):
        plan.parse_plan(text)


def test_a_whole_number_too_large_for_a_float_is_refused():
    huge = "threshold_pct: " + "1" + "0" * 400
    text = edited("  exit_policy:", f"  {huge}\n  exit_policy:")

    refused(text, "outcome.threshold_pct", by=plan.parse_plan)


def test_text_that_is_not_unicode_is_refused():
    refused(edited(QUESTION, 'question: "\\uD800"'), "question", by=plan.parse_plan)


# ── params ──────────────────────────────────────────────────────────────────


def with_params(block: str) -> str:
    data = template_data()
    del data["params"]
    data["unpinned_params"] = []
    return dumped(data) + block


@pytest.mark.parametrize(
    ("block", "field"),
    [
        ("", "params"),
        ("params: [1]\n", "params"),
        ("params:\n  1: a\n", "params"),
        ("params:\n  flag: off\n", "params.flag"),
        ("params:\n  flag: True\n", "params.flag"),
        ("params:\n  since: 2026-01-05\n", "params.since"),
        ("params:\n  cap: .inf\n", "params.cap"),
        ("params:\n  outer: {inner: [2026-01-05]}\n", "params.outer.inner[0]"),
    ],
)
def test_params_hold_plain_values_only(block, field):
    refused(with_params(block), field, by=plan.parse_plan)


@pytest.mark.parametrize(
    "block",
    [
        "params: {}\n",
        "params:\n  a: text\n  b: 5\n  c: 1.5\n  d: true\n  e: null\n"
        "  f: {g: [false, '2026-01-05']}\n",
    ],
)
def test_params_take_text_numbers_booleans_null_and_nests_of_these(block):
    assert load(with_params(block)).params == yaml.safe_load(block)["params"]


@pytest.mark.parametrize(
    ("names", "field"),
    [
        (["data_dir", "data_dir"], "unpinned_params"),
        (["min_premium"], "unpinned_params"),
        ([5], "unpinned_params[0]"),
    ],
)
def test_unpinned_params_are_names_outside_params(names, field):
    refused(changed({"unpinned_params": names}), field)
    assert load(template_text()).unpinned_params == ("data_dir", "out_dir", "forward")


# ── the forward window: fill checks and the min_n ceiling ───────────────────


@pytest.mark.parametrize(
    "name",
    [
        "lottery-trail30-10-settled",
        "lottery-hard30m-settled",
        "lottery-tier50-holdeod-settled",
        "lottery-eod-settled",
        "lottery-flow-inversion-settled",
        "final-at-close",
    ],
)
def test_check_policy_accepts_each_fill_check(name):
    assert load(changed({"windows.forward.fill_check": name})).fill_check == name


def test_check_policy_refuses_the_old_fill_check_name():
    text = changed({"windows.forward.fill_check": "lottery-fire-outcome-filled"})

    message = refused(text, "windows.forward.fill_check")

    assert "lottery-eod-settled" in message  # it says what a plan may name


def test_check_policy_refuses_min_n_above_the_forward_sessions():
    message = refused(edited("min_n: 40", "min_n: 41"), "verdict.thresholds.min_n")

    assert "windows.forward.n_sessions" in message
    load(template_text())  # 40 of 40 sessions is allowed
    # The ceiling is the plan's own n_sessions, not the floor of 40.
    load(changed({"windows.forward.n_sessions": 41, "verdict.thresholds.min_n": 41}))
    # A rule that does not bootstrap has the same ceiling.
    rated = changed({"verdict": RATE_RULE, "verdict.thresholds.min_n": 41})
    refused(rated, "verdict.thresholds.min_n")


# ── verdicts and outcomes ───────────────────────────────────────────────────


def test_a_bootstrap_rule_needs_twice_the_block_length():
    refused(edited("min_n: 40", "min_n: 9"), "verdict.thresholds.min_n")
    load(edited("min_n: 40", "min_n: 10"))


@pytest.mark.parametrize("definition", ["peak-above-entry", "peak-multiple"])
def test_a_peak_outcome_is_refused(definition):
    message = refused(changed({"outcome.definition": definition}), "outcome.definition")
    assert "verdicts accept only" in message


def test_realized_above_needs_its_threshold():
    above = {"outcome.definition": "realized-above"}
    refused(changed(above), "outcome.threshold_pct")
    refused(changed({**above, "outcome.threshold_pct": 0}), "outcome.threshold_pct")
    parsed = load(changed({**above, "outcome.threshold_pct": 10}))

    assert plan.hit_threshold_pct(parsed) == 10.0
    assert plan.hit_threshold_pct(load(template_text())) == 0.0


def test_hit_threshold_of_an_outcome_verdicts_refuse():
    # A stored plan is never held to today's policy, so it can reach here.
    parsed = plan.parse_plan(changed({"outcome.definition": "peak-above-entry"}))

    with pytest.raises(PlanInvalid, match="^outcome.definition: "):
        plan.hit_threshold_pct(parsed)


def test_the_outcomes_are_the_four_the_owner_named():
    assert [(one.number, one.words) for one in plan.OUTCOMES.values()] == [
        (1, "peak above entry"),
        (2, "peak ≥ N×"),
        (3, "realized exit ≥ 0% under a stated policy"),
        (4, "realized exit ≥ +N%"),
    ]
    assert [one.verdict_ok for one in plan.OUTCOMES.values()] == [
        False,
        False,
        True,
        True,
    ]


def test_candidates_are_the_recorded_variants_without_the_rivals():
    parsed = load(template_text())

    assert plan.candidates(parsed, ["b", "current-rule", "a"]) == ("b", "a")


# ── code paths ──────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "path",
    [
        "ml/src/utils/__init__.py",
        "ml/src/research_ledger/",
        "ml/src/research_ledger/plan.py",
        "ml/src/__init__.py",
        "nightly/src/calendar_nyse.py",
        "ml/src/",
        "scripts/",
        "ml/src/utils",
        "ml/src",
    ],
)
def test_infra_paths_are_refused_in_code(path):
    message = refused(changed({"code": ["ml/src/spread_regime/", path]}), "code[1]")
    assert "INFRA_MODULES" in message


def test_a_code_folder_must_end_in_a_slash(tmp_path, monkeypatch):
    (tmp_path / "ml" / "src" / "example_study").mkdir(parents=True)
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)

    message = refused(changed({"code": ["ml/src/example_study"]}), "code[0]")

    assert "ends in /" in message
    load(template_text())


@pytest.mark.parametrize(
    "path",
    [
        # Next-style route names: the brackets may sit in the file or a folder.
        "api/widgets/[id].ts",
        "api/widgets/[id]/ack.ts",
    ],
)
def test_a_refused_path_character_is_named_and_the_folder_offered(
    path, tmp_path, monkeypatch
):
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)

    message = refused(changed({"code": [path]}), "code[0]")

    assert r"\ : * ? [" in message
    assert "list the nearest folder above it that holds none" in message
    load(changed({"code": ["api/widgets/"]}))


# ── the hash ────────────────────────────────────────────────────────────────


def _reversed(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: _reversed(value[key]) for key in reversed(list(value))}
    return value


def _hash(text: str) -> str:
    return plan.plan_sha256(plan.parse_plan(text))


def test_the_hash_ignores_layout_and_tracks_every_value():
    base = _hash(template_text())
    crlf = template_text().replace("\n", "\r\n")
    reordered = dumped(_reversed(template_data()))
    commented = "# a note\n" + edited("seeds: [20260105]", "seeds: [20260105] # one")

    assert "\r\n" in crlf
    assert reordered.startswith("code:")
    for same in (crlf, reordered, commented):
        assert _hash(same) == base
    for old, new in (
        ("min_n: 40", "min_n: 41"),
        ("end: 2026-03-31", "end: 2026-03-30"),
    ):
        assert _hash(edited(old, new)) != base


def test_canonical_bytes_match_the_ledger_writer():
    sample = {"z": [1, 2.5, True, None], "a": {"é": "≥ 10%", "b": "x"}}

    assert plan.canonical_plan(sample) == ledger._canonical_json(sample)
    assert plan.canonical_plan({"d": date(2026, 1, 5)}) == ledger._canonical_json(
        {"d": "2026-01-05"}
    )
    with pytest.raises(ValueError):
        plan.canonical_plan({"x": float("nan")})
    with pytest.raises(TypeError, match="cannot hold a set"):
        plan.canonical_plan({"x": {1}})


def test_lock_windows_must_end_before_the_lock_day():
    parsed = load(template_text())
    with pytest.raises(PlanInvalid, match="^windows.holdout.end: "):
        plan.check_lock_windows(parsed, date(2026, 6, 30))
    plan.check_lock_windows(parsed, date(2026, 7, 1))

    no_holdout = load(changed({"windows.holdout": None, "forward_candidates": 14}))
    with pytest.raises(PlanInvalid, match="^windows.tune.end: "):
        plan.check_lock_windows(no_holdout, date(2026, 3, 31))
    plan.check_lock_windows(no_holdout, date(2026, 4, 1))


# ── the stored plan object ──────────────────────────────────────────────────


def test_a_plan_object_written_by_the_ledger_reads_back(ledger_store):
    record = stored()
    key = f"{constants.PLANS_PREFIX}{STUDY}/{PLAN_ID}.json"

    ledger.put_record(ledger_store, key, record, {})
    written = json.loads(ledger_store.get(key))
    locked = read_object(written)

    assert set(written) == {
        "schema",
        "study",
        "plan_id",
        "plan",
        "raw_text",
        "plan_sha256",
        "locked_sha",
        "signature",
        "signer_principal",
        "claudecode",
        "client_time_utc",
    }
    assert written["schema"] == constants.SCHEMA_VERSION
    assert written["signer_principal"] == "research-ledger-owner"
    assert written["plan"]["windows"]["tune"]["start"] == "2026-01-05"
    assert locked.plan == plan.parse_plan(template_text())
    assert locked.raw_text == template_text()
    assert locked.plan_sha256 == _hash(template_text())
    assert (locked.locked_sha, locked.signature) == ("a" * 40, SIGNATURE)
    assert (locked.claudecode, locked.client_time_utc) == (None, "2026-07-01T14:00:00Z")


# The template's plan as a past `lock` could have stored it, with its hash frozen.
# A later change to `parse_plan` or to the canonical form that refuses it, or hashes
# it differently, would drop every plan like it out of its family.
STORED_TEXT = """\
study: example-study
plan_id: exit-rules-v1
supersedes: null
why_superseded: null
related_studies: []
question: Does one of 14 new exit rules return more per day than the rule in use?
hypothesis: {statement: The best new rule beats the rule in use., direction: above}
population: {description: Made-up alerts., code_ref: ml/src/example_study/load.py}
windows:
  tune: {start: 2026-01-05, end: 2026-03-31}
  holdout: {start: 2026-04-01, end: 2026-06-30}
  forward: {n_sessions: 40, min_trades: 30, fill_check: lottery-fire-outcome-filled}
outcome: {definition: realized-nonnegative, exit_policy: filled at the bid}
variants: {space: {trail_pct: [10, 20]}, max_variants: 15}
forward_candidates: 1
rivals: [{variant: current-rule, tuning_budget: 0}]
budget_asymmetry: The rule in use is not tuned.
seeds: [20260105]
verdict:
  rule: beats_rival
  thresholds: {rival: current-rule, margin: 0.0, min_n: 40, block_days: 5}
multiple_comparisons: {method: bh, q: 0.1}
params: {min_premium: 100000, include_puts: true}
unpinned_params: [data_dir, out_dir]
code: [ml/src/example_study/]
"""
STORED_SHA256 = "0fa92e23dcca0eb911faab7601783ec4405cf0566556cc84d963fe41ba3eaba6"


def test_a_stored_template_object_still_parses():
    record = {
        "schema": 1,
        "study": STUDY,
        "plan_id": PLAN_ID,
        "plan": json.loads(json.dumps(yaml.safe_load(STORED_TEXT), default=str)),
        "raw_text": STORED_TEXT,
        "plan_sha256": STORED_SHA256,
        "locked_sha": "b" * 40,
        "signature": SIGNATURE,
        "signer_principal": "research-ledger-owner",
        "claudecode": None,
        "client_time_utc": "2026-07-01T14:00:00Z",
    }

    locked = read_object(record)

    assert locked.plan_sha256 == STORED_SHA256
    assert locked.plan.thresholds["min_n"] == 40
    assert locked.plan.holdout == Window(date(2026, 4, 1), date(2026, 6, 30))


def test_policy_is_checked_on_load_but_not_on_a_stored_object(tmp_path, monkeypatch):
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)
    text = edited("n_sessions: 40", "n_sessions: 39")
    record = stored(text)

    with pytest.raises(PlanInvalid, match="^windows.forward.n_sessions: "):
        plan.load_plan_file(plan_file(tmp_path, text))
    monkeypatch.delitem(registry.STUDIES, STUDY)  # a study dropped since the lock
    assert read_object(record).plan.n_sessions == 39


@pytest.mark.parametrize(
    ("study", "plan_id", "field"),
    [("other-study", PLAN_ID, "study"), (STUDY, "other-id", "plan_id")],
)
def test_a_plan_object_under_another_key_is_refused(study, plan_id, field):
    with pytest.raises(PlanInvalid, match=f"^{field}: "):
        read_object(stored(), study, plan_id)


@pytest.mark.parametrize(
    ("claimed", "field"),
    [({"study": "other-study"}, "study"), ({"plan_id": "other-id"}, "plan_id")],
)
def test_a_plan_object_is_checked_against_its_own_text_too(claimed, field):
    # The record and the key agree, and the text says otherwise, and the reverse.
    record = {**stored(), **claimed}
    keys = {"study": STUDY, "plan_id": PLAN_ID, **claimed}

    with pytest.raises(PlanInvalid, match=f"^{field}: "):
        read_object(record, **keys)
    with pytest.raises(PlanInvalid, match=f"^{field}: "):
        read_object(record)


@pytest.mark.parametrize(
    ("change", "field"),
    [
        (lambda record: record.update(plan_sha256="0" * 64), "plan_sha256"),
        (
            lambda record: record.update(
                raw_text=record["raw_text"].replace("min_n: 40", "min_n: 41")
            ),
            "plan_sha256",
        ),
        (
            lambda record: record["plan"]["verdict"]["thresholds"].update(min_n=41),
            "plan",
        ),
        (lambda record: record.update(plan=None), "plan"),
        (lambda record: record["plan"].update(question=float("nan")), "plan"),
        (lambda record: record.pop("raw_text"), "raw_text"),
        (lambda record: record.update(signature=None), "signature"),
        (lambda record: record.update(claudecode=1), "claudecode"),
    ],
)
def test_a_plan_object_with_a_mismatched_hash_is_refused(change, field):
    record = stored()
    change(record)

    with pytest.raises(PlanInvalid, match=f"^{field}: "):
        read_object(record)


@pytest.mark.parametrize(
    "record", [[], {"study": STUDY, "plan_id": PLAN_ID}], ids=["a-list", "no-fields"]
)
def test_a_plan_object_that_is_not_one_raises_plan_invalid(record):
    with pytest.raises(PlanInvalid):
        read_object(record)


def test_a_stored_text_that_is_not_yaml_raises_plan_invalid():
    with pytest.raises(PlanInvalid, match="not valid YAML"):
        read_object({**stored(), "raw_text": "study: [unclosed\n"})


# The one floor a stored plan is held to: the family's m sums these counts, and
# `check_policy` has refused anything below 1 since the first lock.
@pytest.mark.parametrize("count", [0, -4], ids=["zero", "negative"])
def test_a_stored_plan_with_no_forward_candidate_is_refused(count):
    record = stored(changed({"forward_candidates": count}))

    with pytest.raises(PlanInvalid, match="^forward_candidates: at least 1$"):
        read_object(record)


def test_a_stored_plan_with_five_forward_candidates_is_read():
    record = stored(changed({"forward_candidates": 5}))

    assert read_object(record).plan.forward_candidates == 5
