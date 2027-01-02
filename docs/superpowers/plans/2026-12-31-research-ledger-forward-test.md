# Research ledger, Plan 3: the forward test — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A result counts toward real money only after it holds on trading sessions that happened after the owner locked its plan. A forward run picks those sessions by one fixed rule and waits for their outcomes to settle. The report shows each candidate's forward verdict, and the nightly job says when a plan's forward test is due.

**Architecture:**

- **`forward.py` (new, in the nightly image).** The shared session rule: which sessions are eligible, where a set stops or starves, when a plan is due, and how to read a stored plan's forward terms. Standard library only, so the ledger and the nightly step both import it.
- **`verdict.py`** gains the choice of forward candidates and the forward verdict.
- **`fills.py` (new, outside the image).** The named fill checks: one read-only SQL count on `lottery_finder_fires`.
- **`family.py`** takes the code that finds a plan's counted run and its candidates, which today sits inside `report.py`. The report and forward mode then share it.
- **`ledger.py`** gains forward mode, through lazy imports, as confirmatory mode did.
- **`report.py`** shows forward runs and forward verdicts.
- **nightly** gains a step, `research-forward-check`: a Sentry notice per due or overdue plan. `forward.py` joins the image.

**Tech Stack:**

- Python 3.12 floor: the nightly image is 3.12, ml CI 3.13 and the local venv 3.14.8.
- The ml venv's numpy, scipy and pyarrow (verdicts), psycopg2 (`fills.py`), `zoneinfo`, pytest, ruff, and moto in the nightly tests.

**Spec:** `docs/superpowers/specs/research-integrity-safeguards-2026-12-22.md`. This plan covers its Phases 5a and 5b.

- Plan 1 (`docs/superpowers/plans/2026-12-22-research-ledger-run-log.md`) landed 1a–2d.
- Plan 2 (`docs/superpowers/plans/2026-12-27-research-ledger-verdicts-plans-lock.md`) landed 3–4d.
- The transcript audit, the gate and the rules text (6a–6c) are a later plan.
- Decisions this plan makes where the spec is silent, or departs from its wording, are F1–F20 at the end. **F1–F4 and F14–F20 are the owner's**: the owner chose F1, F2, F4 and F14–F20 on 2026-12-31 (F19 and F20 after the final review and the second reader), and F3 stands as written.

## Global Constraints

Every task's requirements include these.

- **Plans 1 and 2 still hold:**
  - prefix `research-ledger/`;
  - every write through `store.LedgerStore.put_new`;
  - fail closed;
  - every record through `ledger.put_record`;
  - one import name, `research_ledger`;
  - no I/O at import;
  - patched names looked up through their module at call time.
- **The image boundary.**
  - The image copies seven package files today. Task 9 adds `forward.py` as the eighth, and nothing else joins them.
  - `forward.py` imports only the standard library, `constants` and `store` (for `LedgerError`).
  - No image file imports `verdict`, `plan`, `records`, `family`, `fills`, `sessions`, `yaml`, `numpy`, `scipy`, `statsmodels` or `psycopg2`, at the top or anywhere a `scheduled` run reaches. `ledger.py` imports what forward mode needs inside the functions that use it, as `_confirm` does.
  - That includes `forward` and `fills`. The image has no `forward.py` until Task 9's push, and Railway redeploys `nightly` on the Phase 5a push, because `ledger.py` is a watch path. A top-level `from . import forward` would break every report step until then.
  - `ledger.py` never names `verdict`, even inside a function: `banned_in_the_image` (`test_research_ledger_verdict.py`) reads the file's text. Forward mode reaches it only through `family`.
  - `nightly/tests/test_image_layout.py::test_scripts_import_in_the_image_layout` copies only `IMAGE_FILES`, so it is the test that catches a stray import. `test_importing_the_module_pulls_no_ml_stack` reads the repo's `ml/src` and would miss one.
- **The spec's values, verbatim:**
  - **Eligible session:** its 09:30 America/New_York open is strictly after the plan object's R2 `LastModified` (the lock time).
  - **The set:** walk the eligible sessions in order. Stop at the first session where the set holds at least `n_sessions` sessions with trades **and** at least `min_trades` trades. Sessions with no trades stay in the set but are not counted.
  - **Starved:** 2 × `n_sessions` eligible sessions pass without reaching both floors. The verdict is `inconclusive`.
  - **Stuck:** a session still failing its fill check once 10 sessions have closed after it.
  - **Overdue:** 5 sessions past due.
  - **Forward verdict:** `pass`, `fail` or `inconclusive`, compared against the family's Bonferroni threshold 0.05 / m at the time it is computed.
  - **Which run counts:** the first forward run with status `ok`. `incomplete` never counts and needs no note.
  - **The nightly notice:** runs after `lottery-refit`, read-only, no SQL. Fingerprint `["research-forward", study, plan_id, kind]`.
- **One push for Phase 5a (Tasks 1–8),** after the owner read, with `forward.py` in it (F9).
  - Why: `lock` accepts any commit whose tree holds `forward.py` (`cli._check_commit`, `_FORWARD_MODULE`). A plan locked at a commit without forward mode could never run its forward test, since forward runs execute at the locked commit.
  - The commits from Task 1 to Task 5 hold `forward.py` without a whole forward mode, and `lock` would accept any of them. A lock is made at the checkout's HEAD, so the README (Task 8) says to lock only at the tip of `main`.
  - Task 9 pushes on its own, after Phase 5a is on `main`.
  - Both pushes change nightly watch paths (`ledger.py`, then the image). So each goes after 15:00 CT and outside 07:15–12:30 UTC.
- **Review tiers.** Tasks 1–7 change `ml/src/research_ledger/`: owner read, **Strict** tier. Task 8 is docs: no review tier. Task 9 is nightly, CI and image files: **Full** tier.
- **Test cost.** Each new or changed test file finishes in under 10 s locally (`pytest <file> --durations=0`), and the task report quotes the total. Bootstrap tests use B = 10,000 only on series of n ≤ 60.
- **Tests never reach R2, a database or the network.**
  - `fills.py` tests replace `fills._connect`.
  - Ledger tests keep Plan 1's fake store.
  - Nightly tests use moto, as `nightly/tests/test_research_reports.py` does.

## Review Focus

The five cases most likely to bite that no spec sentence spells out, each pinned by a test in the named task:

1. **A lock placed mid-session, on a weekend or across a daylight-saving change.** The first eligible session is the next 09:30 New York open strictly after the lock. A lock at 09:30:00.000 exactly excludes that session (Task 1).
2. **A session with no fires, against a session missing from the study's rows.** The first has nothing to settle and counts as a no-trade session. The second is an error, never a silent no-trade day (Tasks 3 and 6).
3. **A forward run with nothing to be forward of:**
   - no counted confirmatory run yet: refused at start;
   - a variant that is neither a candidate nor a rival: refused at `run.variant`;
   - a declared end on a session that has not closed: refused at start.

   (Task 5.)

4. **A second `ok` forward run after the first.** It is listed, and flagged when its rows on the first run's set sessions differ from the first run's. It never replaces the first (Task 7).
5. **The nightly step meets one malformed plan object, or an R2 outage.** Every other plan is still checked and the step ends `partial`; an outage fails the step loudly (Task 9).

## Before you start

- **Read in the spec:** "Forward test", "Verdicts", "Run records" (the `incomplete` status), "Python API" (what confirmatory and forward runs refuse) and "Frozen checkouts".
- **Read in the package:**
  - `ml/src/research_ledger/README.md`, "Confirmatory runs";
  - `ledger._confirm`, `Run._check_room_for`, `Run._daily_gap`, `Run._mark_unconfirmed`, `Run._finish` and `Run._write_finish`;
  - `report._counted_section` and `report._historical_verdict`;
  - `family.unaccountable_reasons`, `family.accountable` and `family.holdout_status`.
- **Read on the nightly side:**
  - `nightly/README.md`: the watch paths, the six-place image sync in the `Dockerfile` header, the reserve table and "Alert meanings";
  - `nightly/src/pipeline.py` `STEPS`, `nightly/src/steps.py` (`Step`, `StepContext`, `StepResult`) and `nightly/src/monitoring.py` `report_refit`.
- **Python:** `$PY` is the main folder's `ml/.venv/Scripts/python.exe` (`ml/.venv/bin/python` elsewhere). `$NPY` is `nightly/.venv`'s. Run ml tests from `ml/` and nightly tests from `nightly/`.

## File map

| File                                                                                                                                                                             | Task | Change                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ---------------------------------------------------------------- |
| `ml/src/research_ledger/forward.py`, `ml/tests/test_research_ledger_forward.py`                                                                                                  | 1    | create                                                           |
| `ml/src/research_ledger/verdict.py`, `ml/tests/test_research_ledger_verdict.py`                                                                                                  | 2    | add `pick_candidates`, `ForwardVerdict` and `forward_verdict`    |
| `ml/src/research_ledger/plan.py`, `ml/src/research_ledger/fills.py`, `ml/tests/test_research_ledger_fills.py`, `ml/plans/_template.yaml`, `ml/plans/README.md`                   | 3    | six named fill checks; create `fills.py`                         |
| `ml/src/research_ledger/family.py`, `ml/src/research_ledger/records.py`, `ml/src/research_ledger/report.py`, their tests                                                         | 4    | move the counted-run code into `family`; add the forward clauses |
| `ml/src/research_ledger/ledger.py`, `ml/tests/test_research_ledger_run.py` (or a new `test_research_ledger_forward_run.py`)                                                      | 5, 6 | forward mode: start, then finish                                 |
| `ml/src/research_ledger/report.py`, `ml/tests/test_research_ledger_report.py`                                                                                                    | 7    | forward runs and verdicts                                        |
| `ml/src/research_ledger/README.md`                                                                                                                                               | 8    | "Forward runs"; inputs in a frozen checkout                      |
| `nightly/src/research_forward_step.py`, `nightly/src/monitoring.py`, `nightly/src/pipeline.py`, `nightly/src/constants.py`, image and CI files, `nightly/README.md`, their tests | 9    | the `research-forward-check` step                                |

## Shared interfaces

What each task produces for later tasks. The bodies are the implementer's; signatures, names and values are fixed here.

**`forward.py` (Task 1):**

```python
STARVED_FACTOR = 2          # a set starves after STARVED_FACTOR * n_sessions eligible sessions
STUCK_AFTER_SESSIONS = 10   # a pending session is stuck once this many sessions closed after it
OVERDUE_AFTER_SESSIONS = 5  # due + this many sessions = overdue

class ForwardTermsInvalid(LedgerError): ...   # names the field, never a value

@dataclass(frozen=True)
class ForwardTerms:
    study: str
    plan_id: str
    n_sessions: int
    min_trades: int
    fill_check: str
    supersedes: str | None

SetState = Literal["complete", "growing", "starved"]
Notice = Literal["due", "overdue"]

@dataclass(frozen=True)
class ForwardSet:
    state: SetState
    sessions: tuple[date, ...]   # the set, in order
    with_trades: int
    trades: int

def forward_terms(record: Mapping[str, Any], *, study: str, plan_id: str) -> ForwardTerms
def session_open(day: date) -> datetime              # 09:30 New York, as UTC
def lock_day(locked_at: datetime) -> date            # the New York date of the lock
def eligible_sessions(locked_at: datetime, trading_days: Sequence[date]) -> tuple[date, ...]
def select_set(counts: Sequence[tuple[date, int]], *, n_sessions: int, min_trades: int) -> ForwardSet
def notice_for(eligible: int, n_sessions: int) -> Notice | None
def stuck(pending: Collection[date], eligible: Sequence[date]) -> tuple[date, ...]
```

**`verdict.py` (Task 2):**

```python
def pick_candidates(result: HistoricalVerdict, recorded: Sequence[str], k: int) -> tuple[str, ...]

@dataclass(frozen=True)
class ForwardVerdict:
    variant: str
    label: Literal["pass", "fail", "inconclusive"]
    state: Literal["complete", "starved"]
    sessions: tuple[date, ...]
    result: RuleResult | None   # None when starved
    alpha: float

def forward_verdict(days: Mapping[str, Sequence[Day]], *, rule: str, thresholds: Mapping[str, Any],
                    hit_threshold_pct: float, candidate: str, rivals: Sequence[str],
                    eligible: Sequence[date], n_sessions: int, min_trades: int,
                    alpha: float, seed: int) -> ForwardVerdict
```

**`fills.py` (Task 3):**

```python
class FillsUnavailable(LedgerError): ...
def pending_sessions(fill_check: str, sessions: Sequence[date]) -> frozenset[date]
```

**`family.py` (Task 4):**

```python
PlanMode = Literal["confirmatory", "forward"]
def unaccountable_reasons(run, study, plan_id, locked, locked_at, *,
                          mode: PlanMode = "confirmatory", after: datetime | None = None) -> list[str]
def accountable(run, study, plan_id, locked, locked_at, *, mode: PlanMode = "confirmatory",
                after: datetime | None = None) -> bool
def counted_run(runs: Sequence[RunFacts], study: str, plan_id: str, locked: LockedPlan | None,
                locked_at: datetime | None, *, mode: PlanMode = "confirmatory",
                after: datetime | None = None) -> RunFacts | None
def historical_verdict_of(ledger_store, plan: Plan, *, study: str, run_id: str,
                          daily_sha256: str | None, variants: Sequence[str] | None,
                          seen: bool) -> verdict.HistoricalVerdict
@dataclass(frozen=True)
class Candidates:
    run: RunFacts                 # the plan's counted confirmatory run
    names: tuple[str, ...]        # the forward candidates, in pick order
def forward_candidates(ledger_store, locked: LockedPlan, locked_at: datetime) -> Candidates
```

## Tasks

### Task 1: The shared session rule (Phase 5a, part 1)

**Files:** Create `ml/src/research_ledger/forward.py` and `ml/tests/test_research_ledger_forward.py`.

**Interfaces:** consumes `constants`, `store.LedgerError`. Produces the `forward.py` block above, for Tasks 2, 5, 6, 7 and 9.

**Behaviour:**

- **`session_open(day)`:** `datetime.combine(day, time(9, 30), ZoneInfo("America/New_York"))` converted to UTC.
- **`lock_day(locked_at)`:** the New York date of `locked_at`. It raises `ValueError` on a naive datetime, as do `eligible_sessions` and every function that takes one.
- **`eligible_sessions(locked_at, trading_days)`:** the given days whose `session_open` is strictly after `locked_at`, in ascending order, deduplicated. The caller passes the calendar's days; this module never loads a calendar.
- **`select_set(counts, ...)`:** `counts` are `(session, n_trades)` pairs for consecutive eligible sessions, strictly ascending, with whole `n_trades` ≥ 0. Anything else raises `ValueError`. It walks them in order:
  - **`complete`** at the first session where `with_trades ≥ n_sessions` and `trades ≥ min_trades`; the set ends there.
  - **`starved`** when `STARVED_FACTOR * n_sessions` sessions have been walked without completing; the set is those sessions.
  - **`growing`** when the pairs run out first; the set is every pair given.
  - At each session the completion test runs before the starvation test, so a set that reaches both floors on session 2 × `n_sessions` is `complete`.
- **`notice_for(eligible, n_sessions)`:**
  - `"overdue"` when `n_sessions + OVERDUE_AFTER_SESSIONS ≤ eligible ≤ STARVED_FACTOR * n_sessions + OVERDUE_AFTER_SESSIONS`. Past that, every set has completed or starved, so only the report carries it (F16);
  - `"due"` when `eligible == n_sessions`, the one night it becomes due (F4);
  - else `None`.
- **`stuck(pending, eligible)`:** the pending sessions after which at least `STUCK_AFTER_SESSIONS` sessions of `eligible` come, in order.
- **`forward_terms(record, study=, plan_id=)`:** reads a stored plan object (the dict `plan.plan_object` writes) with the standard library only.
  - `record["study"]` and `record["plan_id"]` must equal the arguments.
  - `record["plan"]["windows"]["forward"]` must hold `n_sessions` and `min_trades` as whole numbers (a `bool` is refused) and `fill_check` as text.
  - `record["plan"]["supersedes"]` must be None or a plan id matching `constants.PLAN_ID_RE`. The nightly step needs it (F12) and cannot import `plan.py`.
  - Any other shape raises `ForwardTermsInvalid` naming the field path. The floors are not checked here: `plan.check_policy` checked them at lock.

- [ ] **Step 1: Write the failing tests.** In `ml/tests/test_research_ledger_forward.py`:
  - `test_session_open_is_0930_new_york_in_both_seasons`: 2027-01-05 gives 14:30 UTC; 2027-07-06 gives 13:30 UTC.
  - `test_a_lock_mid_session_excludes_that_session`: a lock at 2027-01-05 15:00 UTC, over the days 01-05, 01-06 and 01-07, gives `(01-06, 01-07)`.
  - `test_a_lock_at_the_open_exactly_excludes_that_session`: a lock at 2027-01-05 14:30:00 UTC excludes 01-05.
  - `test_a_lock_before_the_open_includes_that_session`: a lock at 14:29:59 UTC includes 01-05.
  - `test_a_weekend_lock_starts_on_monday`: a lock on Saturday 2027-01-09 gives Monday 01-11 first.
  - `test_a_lock_across_the_dst_change`: a lock at 2027-03-15 13:31 UTC (09:31 EDT) excludes 03-15. A lock at 2027-03-12 14:31 UTC (09:31 EST) excludes 03-12.
  - `test_naive_datetimes_are_refused`.
  - `test_set_completes_at_the_first_session_reaching_both_floors`: with `n_sessions=3, min_trades=5` and counts `[(d1,2),(d2,0),(d3,2),(d4,0),(d5,1)]`, the result is `complete`, sessions d1–d5, `with_trades=3`, `trades=5`.
  - `test_trades_floor_keeps_the_set_open`: with `n_sessions=2, min_trades=10` and counts `[(d1,1),(d2,1),(d3,8)]`, the result is `complete` at d3 with `trades=10`.
  - `test_set_starves_after_twice_n_sessions`: `n_sessions=2`, four zero-trade sessions then one with 9 trades gives `starved` with the first four sessions.
  - `test_a_set_completing_on_its_last_session_before_starving_is_complete`: `n_sessions=2, min_trades=1` and counts `[(d1,0),(d2,0),(d3,1),(d4,1)]` give `complete` at d4 with four sessions.
  - `test_set_is_growing_when_the_sessions_run_out`.
  - `test_counts_out_of_order_or_negative_are_refused`: each raises `ValueError`.
  - `test_notice_is_due_once_then_overdue_then_none`: with `n_sessions=40`, eligible 39 gives None, 40 gives `"due"`, 41–44 give None, 45, 60 and 85 give `"overdue"`, and 86 gives None.
  - `test_stuck_counts_sessions_closed_after`: with eligible d1–d12 and pending `{d2, d3}`, the result is `(d2,)`.
  - `test_forward_terms_reads_a_stored_plan`: including `supersedes`, both None and a plan id.
  - `test_forward_terms_refuses_a_mismatched_or_malformed_record`: parametrized over a wrong study, a wrong plan id, a missing `windows.forward`, `n_sessions` as `True`, `n_sessions` as `"40"`, `supersedes` as `"Not An Id"`, and a list in place of the record. Each raises `ForwardTermsInvalid`, and the message names the field and holds none of the record's values.
  - `test_forward_imports_only_the_standard_library_and_two_package_modules`: parse the module with `ast`. Every import is from the standard library (`sys.stdlib_module_names`) or one of `.constants` and `.store`.
- [ ] **Step 2: Run them and watch them fail:** `$PY -m pytest tests/test_research_ledger_forward.py -q -p no:cacheprovider` (no module named `forward`).
- [ ] **Step 3: Implement `forward.py`** to the behaviour above. Its module docstring says why it exists twice over: the ledger and the nightly step must count sessions the same way, and the image cannot import `plan.py`.
- [ ] **Step 4: Run the file, then ruff and Pyright on both files.** All pass.
- [ ] **Step 5: Commit** both files: `feat(research-ledger): Add the forward test's shared session rule`.

### Task 2: Forward candidates and the forward verdict (Phase 5a, part 2)

**Files:** Modify `ml/src/research_ledger/verdict.py` and `ml/tests/test_research_ledger_verdict.py`.

**Interfaces:** consumes `forward.select_set`. Produces `pick_candidates`, `ForwardVerdict` and `forward_verdict`, for Tasks 4, 5 and 7.

**Behaviour:**

- **`pick_candidates(result, recorded, k)`:**
  - With `result.label == "n/a"` (no holdout), it returns every name of `recorded` in recorded order, and `k` is ignored. `plan.check_policy` already made `forward_candidates` equal the candidate cap there.
  - Otherwise it returns the `k` names with the smallest historical p. Each result is sorted by `(p_value if enough_n else 1.0, variant)`, so a result below its minimum n ranks as p = 1.0 and ties go by name (F5).
  - `k` must be at least 1, or it raises `LedgerError`. Outside `n/a`, `recorded` must also be exactly the variants of `result.results`.
  - When fewer than `k` names were recorded, it returns all of them. The family's m still counts `forward_candidates`, which only makes the threshold stricter.
- **`forward_verdict(...)`:**
  - Every eligible session needs a day for the candidate and for each rival, or `DailyIncomplete` names the variant and the first session it lacks. A variant in `days` that is neither the candidate nor a rival is ignored here, because a forward run holds every candidate.
  - The set is `forward.select_set` over the candidate's `(session, n_trades)` on the eligible sessions:
    - `growing` raises `DailyIncomplete("the forward set is not complete")`;
    - `starved` gives `inconclusive` with `result=None`;
    - `complete` runs `evaluate(rule, ...)` on the candidate's and the rivals' days on the set's sessions only.
  - The label is `pass` when `result.enough_n` and `result.p_value <= alpha`, else `fail`.
  - `alpha` must satisfy 0 < `alpha` ≤ 0.05, or it raises `LedgerError`.

- [ ] **Step 1: Write the failing tests:**
  - `test_pick_candidates_takes_the_smallest_p_and_breaks_ties_by_name`: four results, p of `b` = 0.01, `a` = 0.03, `c` = 0.03 and `d` = 0.20, with `k=2`, give `("b", "a")`.
  - `test_pick_candidates_ranks_a_result_below_min_n_last`: a p = 0.001 result with `enough_n=False` is not picked over p = 0.5.
  - `test_pick_candidates_with_no_holdout_takes_every_recorded_candidate`.
  - `test_pick_candidates_returns_all_when_fewer_than_k_were_recorded`: two results with `k=3` give both.
  - `test_pick_candidates_refuses_k_below_one_or_a_recorded_list_that_is_not_the_results`.
  - `test_forward_verdict_passes_on_a_strong_series_at_the_family_alpha`: a `rate_above` rule, `min_rate=0.5`, `min_n=40`, 40 sessions with 1 trade each and 34 day hits, `n_sessions=40`, `min_trades=30` and `alpha=0.05` give `pass` with 40 sessions.
  - `test_the_same_series_fails_at_a_smaller_alpha`: the binomial p of 34 of 40 at 0.5 is above 1e-6, so `alpha=1e-6` gives `fail`.
  - `test_forward_verdict_uses_only_the_set_sessions`: rows after the set's last session change nothing.
  - `test_a_starved_set_is_inconclusive`.
  - `test_a_growing_set_raises_daily_incomplete`.
  - `test_a_missing_session_row_raises_daily_incomplete_naming_it`: one for the candidate and one for a rival.
  - `test_beats_rival_reads_the_rival_on_the_candidates_set`.
  - `test_alpha_out_of_range_is_refused`.
- [ ] **Step 2: Watch them fail.**
- [ ] **Step 3: Implement both functions** beside `historical_verdict`, under a `# ── the forward verdict` heading.
- [ ] **Step 4: Run the verdict file, ruff and Pyright.** Then rerun the image-import test, `test_no_module_the_nightly_image_runs_imports_verdict_or_the_stats_stack`, unchanged.
- [ ] **Step 5: Commit:** `feat(research-ledger): Pick forward candidates and judge them on the forward set`.

### Task 3: Fill checks that wait for settled outcomes (Phase 5a, part 3)

**Files:**

- Modify `ml/src/research_ledger/plan.py` (`FILL_CHECKS`), `ml/plans/_template.yaml` and `ml/plans/README.md`.
- Create `ml/src/research_ledger/fills.py` and `ml/tests/test_research_ledger_fills.py`.

**Interfaces:** produces `fills.pending_sessions` and `fills.FillsUnavailable`, for Task 6.

**Behaviour (F1, owner question):**

- **`plan.FILL_CHECKS`** becomes six names, each with a one-line description: one per lottery outcome column, and one for outcomes final at the close. The old `lottery-fire-outcome-filled` goes: no plan can name it (F13).

  | Name                             | Column                        | Settled when                |
  | -------------------------------- | ----------------------------- | --------------------------- |
  | `lottery-trail30-10-settled`     | `realized_trail30_10_pct`     | `outcome_tape_version >= 1` |
  | `lottery-hard30m-settled`        | `realized_hard30m_pct`        | `outcome_tape_version >= 1` |
  | `lottery-tier50-holdeod-settled` | `realized_tier50_holdeod_pct` | `outcome_tape_version >= 1` |
  | `lottery-eod-settled`            | `realized_eod_pct`            | `outcome_tape_version >= 1` |
  | `lottery-flow-inversion-settled` | `realized_flow_inversion_pct` | `inversion_version >= 2`    |
  | `final-at-close`                 | none                          | the session has closed      |
  - **`final-at-close` (F17)** is for a study whose outcome is known at the 16:00 close, such as `pin-analysis` or `credit-spread-regime`. It runs no query.
    - The window rule (Task 5) already makes every session in a forward run closed, so the check never finds a pending session.
    - A missing session row still ends the run `error` (Task 6).
    - The plans README says to use it only when nothing the study reads arrives after the close.
  - The four price checks run the same query; the column in the name is the plan author's label for what the study reads.

  - **Why "settled" and not "non-null".** The Full Tape pass stamps every fire it examines with `outcome_tape_version` (`scripts/enrich_lottery_outcomes.py`, the comment above `OUTCOME_VERSION`). That includes a fire it cannot price, which keeps a NULL for good, so "non-null" would leave such a session failing forever.
  - **A same-evening value is not settled until the tape pass examines its fire.** A `ws_cron` value is provisional until then (`api/cron/enrich-lottery-outcomes.ts`) and carries no tape version.
  - **A settled fire may still hold a feed value.** When the tape cannot price a fire that already holds a feed value, it keeps that value and still sets the marker. See the `outcome_tape_version` migration's description in `api/_lib/db-migrations.ts`, and the `scripts/enrich_lottery_outcomes.py` docstring: "the row is only marked examined".
    - No fire was settled this way in the 80 sessions with fires (of 84 trading sessions) from 2026-09-01 to 2026-12-30. That is a read-only count on 2026-12-31 over about 506,000 fires.
    - Over the same sessions, no session had a fire the tape left unexamined.
    - Since `NEW_RULE_FROM` (2026-12-11), no session had a fire left without a flow stamp.
  - **The flow pass** stamps `inversion_version` (`INVERSION_VERSION = 2`), including on a "settled undefined" fire. A fire it skips as `input_missing` stays unstamped, so its session stays pending and turns stuck.
  - A settled NULL counts as filled. What a fire with no outcome means as a trade is the study's frozen code to decide.
  - **Two more ways a stamp can come or go** (the README says both):
    - A hand-run Bot-EOD pass also writes `inversion_version = 2`, and the tape's flow pass then skips that fire. So for the flow column, "settled" means a final value was written, not always by the tape.
    - A re-landed tape day clears that day's `outcome_tape_version` (the `enrich_step` docstring), so a settled session can become pending again. The first `ok` run's rows stand regardless.

- **`plan.check_policy`** also refuses, in `_check_verdict` after its own `min_n` key check, a plan whose `verdict.thresholds.min_n` is above `windows.forward.n_sessions`. In `_check_windows`, a plan missing `min_n` would raise `KeyError` before `_check_verdict` names it.
  - Why: a set usually completes at `n_sessions` sessions with trades, so such a candidate would almost always fail on too few observations.
  - It is the forward twin of the holdout check in `cli`: the one that says the holdout "could never have enough observations".
- **Arguments that differ by mode.** `_check_params` refuses a run whose pinned param differs from the plan's. A study passes `vars(args)`, so a pinned mode flag or window date would refuse every forward run, weeks after the lock.
  - `_template.yaml` gets a comment above `unpinned_params` saying so: every argument that differs between the confirmatory and the forward run goes there, never in `params`.
  - The example's list becomes `[data_dir, out_dir, forward]`.
  - `ml/plans/README.md`'s field table says the same.
- **`fills.py`:**
  - `_CHECKS` maps each name to `(column, marker column, minimum version)`, or to `None` for `final-at-close`, which `pending_sessions` answers with an empty set and no connection.
  - It holds `_OUTCOME_VERSION = 1` and `_INVERSION_VERSION = 2`, copies of `scripts/enrich_lottery_outcomes.py`'s, which a test pins.
  - **`pending_sessions(name, sessions)`** returns the given sessions that have at least one fire not settled for that check:
    - an unknown name raises `LedgerError`;
    - an empty `sessions` returns an empty set with no connection;
    - it runs at any hour, waking the database when it sleeps (F14);
    - the query is `SELECT date, count(*) FROM lottery_finder_fires WHERE date = ANY(%s) AND NOT (<marker> IS NOT NULL AND <marker> >= %s) GROUP BY date`;
    - the identifiers come only from `_CHECKS`, and the dates and the version are parameters;
    - a session with no fires is never pending.
  - **`_connect()`:**
    - It reads `DATABASE_URL` from the process environment first, then from `envfiles.read_env_files`, in the same order `store.open_store` reads the `R2_*` names.
    - It opens `psycopg2.connect(url, connect_timeout=10)`, then `set_session(readonly=True)` and `SET statement_timeout = '60s'`.
    - It refuses under pytest, as `store.open_store` does.
    - Any failure, a missing URL included, raises `FillsUnavailable` naming the error's type only, never the URL.
    - `pending_sessions` closes the connection before it returns, in a `finally`, so a woken database can go back to sleep.
  - `psycopg2` is imported inside `_connect`.

- [ ] **Step 1: Write the failing tests.** Replace `fills._connect` with a fake whose cursor records the SQL and the parameters and returns rows.
  - `test_fill_checks_and_plan_names_agree`: `set(fills._CHECKS) == set(plan.FILL_CHECKS)`.
  - `test_the_version_copies_match_the_enrichment_script`: read `scripts/enrich_lottery_outcomes.py` with `ast`; `OUTCOME_VERSION` and `INVERSION_VERSION` equal the copies.
  - `test_pending_sessions_returns_dates_with_unsettled_fires`: rows `[(d1, 2)]` for sessions `[d1, d2]` give `{d1}`.
  - `test_a_session_with_no_fires_is_not_pending`.
  - `test_the_query_binds_dates_and_version_as_parameters`: the SQL text holds `outcome_tape_version`, and no date and no version literal; the parameters are `([d1, d2], 1)`.
  - `test_flow_inversion_reads_the_inversion_marker`.
  - `test_final_at_close_opens_no_connection`: sessions `[d1, d2]` give an empty set and `_connect` is never called.
  - `test_an_unknown_check_is_refused`.
  - `test_no_sessions_opens_no_connection`.
  - `test_the_connection_is_closed_on_success_and_on_error`: the fake connection's `close` is called once in each case.
  - `test_a_connection_failure_raises_fills_unavailable_without_the_url`: the fake raises with the URL in its text; the message holds neither the URL nor its password.
  - `test_connect_refuses_under_pytest` (the real `_connect`).
  - In `ml/tests/test_research_ledger_plan.py`, update the `FILL_CHECKS` cases to the new names. `test_check_policy_refuses_the_old_fill_check_name` covers `lottery-fire-outcome-filled`.
  - `test_check_policy_refuses_min_n_above_the_forward_sessions`: `min_n` 41 with `n_sessions` 40 is refused, naming both fields; 40 passes.
- [ ] **Step 2: Watch them fail.**
- [ ] **Step 3: Implement.** Update `_template.yaml`'s `fill_check` line, its `unpinned_params` comment and list, and the field table in `ml/plans/README.md`.
- [ ] **Step 4: Run** the fills, plan and template tests (`test_research_ledger_plan.py` loads `_template.yaml`), then ruff and Pyright.
- [ ] **Step 5: Commit** in two commits, each within five files:
  - `plan.py`, `test_research_ledger_plan.py`, `_template.yaml` and `ml/plans/README.md`: `feat(research-ledger): Name the settled fill checks and the forward min_n floor`;
  - then `fills.py` and `test_research_ledger_fills.py`: `feat(research-ledger): Wait for settled outcomes before a forward session counts`.

### Task 4: One home for a plan's counted run (Phase 5a, part 4)

**Files:** Modify `ml/src/research_ledger/family.py`, `ml/src/research_ledger/records.py` (only if a reader moves there), `ml/src/research_ledger/report.py`, `ml/tests/test_research_ledger_family.py` and `ml/tests/test_research_ledger_report.py`.

**Interfaces:** consumes `verdict.pick_candidates`. Produces the `family.py` block above, for Tasks 5 and 7.

**Behaviour:**

- **A refactor first.** Move `report._historical_verdict` to `family.historical_verdict_of`, with the same checks and messages. Move the "first accountable `ok` run with `code_check` passed" selection out of `report._counted_section` into `family.counted_run`. The report's output for today's confirmatory-only ledgers must not change by one byte: the existing report tests pass unchanged.
- **No holdout.** `historical_verdict_of` takes the plan, not a window, so it has to handle a plan with none.
  - With `plan.holdout` None it passes `holdout_sessions=None`, and `verdict.historical_verdict` labels that `n/a`. The daily-file checks still run.
  - The report keeps its own no-holdout line before the call, so its output does not change.
- **`unaccountable_reasons(..., mode="forward", after=...)`** keeps every confirmatory clause, but with `"not a forward run"` in place of `"not a confirmatory run"`. It adds two clauses:
  - `"started before the plan's counted confirmatory run"` when `run.started <= after`, and `"the plan has no counted confirmatory run"` when `after` is None;
  - `"its declared end had not closed when it started"` when the 16:00 New York close of `run.declared_end` is not before `run.started`. A missing or unreadable declared end is refused the same way.
    - As built (2026-12-31): `RunFacts.declared_end` is new, read from `start.json`'s `declared_window.end`. `run.window` is the finish's observed window, which can stop a day short of the declared end, so the first draft's `run.window[1]` would have let an unclosed end through.
    - `run.started` is R2's LastModified time of `start.json`, so this rests on the server's clock.
    - The start check in Task 5 reads the client's clock. A skewed or replaced one could otherwise declare today as the end; today has no fires yet, so it would enter the set as a no-trade session.
- **`forward_candidates(ledger_store, locked, locked_at)`** proceeds in order:
  1. lists the study's runs (`records.list_runs`) and reads each (`records.read_run`, `family.run_facts`);
  2. takes `counted_run` in confirmatory mode, and raises `LedgerError("the plan has no counted confirmatory run")` when there is none;
  3. computes `historical_verdict_of` with `seen=False`, because the label does not change the p-values;
  4. returns `Candidates(run, verdict.pick_candidates(result, recorded, plan.forward_candidates))`.

  `recorded` is the counted run's recorded variants less the rivals (`plan.candidates`).

- [ ] **Step 1: Write the failing tests:**
  - `test_forward_mode_names_its_own_clause`.
  - `test_a_forward_run_before_the_counted_confirmatory_run_is_unaccountable`.
  - `test_a_forward_run_with_no_counted_confirmatory_run_is_unaccountable`.
  - `test_a_forward_run_whose_end_had_not_closed_by_its_r2_start_is_unaccountable`: `started` at 2027-01-05 20:59 UTC with end 01-05 is refused; 21:01 UTC passes (16:00 EST is 21:00 UTC).
  - `test_counted_run_takes_the_first_ok_passed_accountable_run_in_start_order`: an `error` run first, then `ok` with `code_check` failed, then `ok` passed gives the third.
  - `test_forward_candidates_reads_the_counted_runs_daily_file` (fake store, a made-up plan with a holdout and three variants).
  - `test_forward_candidates_with_no_holdout_takes_every_recorded_candidate`: a plan with `holdout: null` and a counted run gives the recorded candidates in recorded order.
  - `test_forward_candidates_with_no_counted_run_raises`.
  - `test_forward_candidates_refuses_a_daily_file_that_is_not_the_one_listed`: the sha256 differs from the finish's.
- [ ] **Step 2: Watch them fail,** then do the refactor first and run the unchanged report tests green before adding the new functions.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the family, report and records tests, then ruff and Pyright.
- [ ] **Step 5: Commit** in two commits: `refactor(research-ledger): Find a plan's counted run in family`, then `feat(research-ledger): Choose a plan's forward candidates from its counted run`.

### Task 5: Forward mode, the start (Phase 5a, part 5)

**Files:** Modify `ml/src/research_ledger/ledger.py`. Tests in `ml/tests/test_research_ledger_forward_run.py` (new, so `test_research_ledger_run.py` keeps its size).

**Interfaces:** consumes `forward`, `family.forward_candidates`, `fills._CHECKS`, `sessions.trading_days`, and `_confirm`'s checks. Produces `research_run(..., forward: bool = False)`, the `"forward"` mode, `ledger._now()`, and the start record's `forward` block, for Tasks 6 and 7.

**Behaviour:**

- **The new argument.**
  - `Mode` gains `"forward"`.
  - `research_run(..., plan=..., forward=True)` makes a forward run. `forward=True` without a plan raises `LedgerError` before anything is read.
  - A nightly child refuses `forward`, as it refuses `plan`.
- **The clock.** `ledger.py` reads `datetime.now(UTC)` directly today. It gains `_now()`, the pattern of `cli._now`, and `research_run` reads the clock only through it: for the run id's moment and the window's end.
- **The shared checks.** `_confirm` splits into the checks both modes share (plan object, signature, plan file, HEAD, foreign modules, clean tree, locked code, seeds, params) and the mode's own window checks.
  - Its refusals say `forward run refused:` in forward mode.
  - The confirmatory refusals keep their exact text, so the existing tests pass unchanged.
  - As built (2026-12-31): the confirmatory window check now runs after the seeds and params checks, as the split implies. The texts are unchanged. Only which refusal shows first when two things are wrong differs.
- **Forward's own checks, after the shared ones, in this order:**
  1. **The fill check's name** must be in `fills._CHECKS`; otherwise the run is refused, naming it. `parse_plan_object` never applies `check_policy`, so a stored plan can name a check that no longer exists (F13).
  2. **The lock time** is `ledger_store.head(plan key).last_modified`.
  3. **The window's start** must equal `plan.tune.start`, as for a confirmatory run (F18). So the study can read history for its features, while the sets and the verdict use only the eligible sessions, all after the lock.
  4. **The window's end** must be set, at or after the start, and no later than the last trading session whose 16:00 New York close is before now (F7). The calendar's days come from `sessions.trading_days`.
  5. **The candidates** are `family.forward_candidates(...)`, refused when there is no counted confirmatory run (F3).
  6. **The eligible sessions** are `forward.eligible_sessions(lock time, trading_days(start, end))`.
  7. **The lock check** must pass, as for confirmatory.
  - As built (2026-12-31):
    - Item 6 reads the calendar from the lock's day: `trading_days(lock_day(lock time), end)`. The holiday table covers only 2025–2028, so the literal call would refuse every plan tuned before 2025. No earlier day opens after the lock, so the set is the same.
    - Item 4 checks that the 16:00 New York close of the declared end is before now. That is the report's own accountability clause, so the ledger and the report cannot disagree. A weekend end is accepted once 16:00 New York that day has passed, and the check needs no calendar year.
    - After the final review, a forward run also records each candidate and rival with the params the counted confirmatory run recorded. `Run.forward_variants` gives the study those names and params.
- **`Run.variant`** in forward mode accepts only a candidate or a rival of the plan (F6). Any other name raises `LedgerError("variant 'x' is not a forward candidate or rival of the plan")`, and the run is marked failed.
- **`start.json`** adds `plan_id` and `plan_sha256`, as confirmatory does. It also adds `forward`: `{"locked_at_utc": <R2 lock time>, "counted_run_id": <id>, "candidates": [<names>]}`.

- [ ] **Step 1: Write the failing tests.** Use Plan 2's fixtures for a locked, signed plan in a made-up repository, and add a counted confirmatory run to the fake store.
  - `test_forward_without_a_plan_is_refused`.
  - `test_a_nightly_child_refuses_forward`.
  - `test_forward_start_records_the_lock_time_candidates_and_counted_run`.
  - `test_forward_window_must_start_at_the_tune_start`: a start on the lock day is refused; `plan.tune.start` passes, and a row dated before the lock is recorded without entering any set.
  - `test_forward_window_must_end_on_a_closed_session`: with `ledger._now` replaced by 15:59 New York on a trading day, an end on that day is refused and an end on the previous session passes.
  - `test_forward_refused_without_a_counted_confirmatory_run`.
  - `test_forward_refuses_a_fill_check_it_does_not_know`: the plan object's `fill_check` is `lottery-fire-outcome-filled`; the refusal names it and nothing is written.
  - `test_forward_shares_the_confirmatory_checks`: parametrized over a wrong HEAD, a dirty tree, a signature that fails, a plan file that differs and seeds that differ. Each refuses with `forward run refused:` and writes nothing (`fake.calls` holds no `put_object`).
  - `test_forward_refuses_a_variant_outside_the_candidates_and_rivals`.
  - `test_confirmatory_refusals_keep_their_text`: the existing confirmatory tests pass unchanged.
- [ ] **Step 2: Watch them fail.**
- [ ] **Step 3: Implement.** Plan modules stay inside the functions forward mode reaches.
- [ ] **Step 4: Run** the forward-run file, `test_research_ledger_run.py`, the nightly image-import tests under `$NPY` (`test_importing_the_module_pulls_no_ml_stack`, and `nightly/tests/test_image_layout.py`, whose layout test catches a top-level `forward` or `fills` import), ruff and Pyright.
- [ ] **Step 5: Commit:** `feat(research-ledger): Start a forward run only after the plan's counted confirmatory run`.

### Task 6: Forward mode, the finish (Phase 5a, part 6)

**Files:** Modify `ml/src/research_ledger/ledger.py` and `ml/tests/test_research_ledger_forward_run.py`.

**Interfaces:** consumes `forward.select_set`, `forward.stuck` and `fills.pending_sessions`. Produces the `incomplete` status and the finish record's `forward` block, for Task 7.

**Behaviour:** at finish, a forward run checks its code exactly as confirmatory does (`_code_check`; a failure is `CodeNotLocked` and no daily upload). Then:

1. **Gaps are errors.** Every candidate and every rival must be recorded and have a daily row for every eligible session in the window, `n_trades` 0 allowed. Otherwise the run ends `error` with `DailyIncomplete` naming the variant and the first session.
2. **The sets.** Each candidate's set is `forward.select_set` over its own `(session, n_trades)` (F2).
3. **The fill check** runs once, with `fills.pending_sessions(plan.fill_check, eligible)`.
   - It matters only for sessions up to the furthest end of the sets that are `complete` or `starved`.
   - A pending session after that point changes nothing.
   - It runs before `finish.json` is built, on the first-cause path a gap takes. `FillsUnavailable` means `incomplete` (F8). Any other error ends the run `error`, naming the error's type. It never reaches `_write_finish`'s catch-all, which would leave the run `abandoned`.
4. **The status:**
   - `incomplete` when any candidate's set is `growing`, when a session that matters is pending, or when the fill check raised `FillsUnavailable` (F8);
   - otherwise `ok`;
   - a body error, or a cause marked earlier, still wins: the run ends `error`, as today.
5. **`finish.json`** gains `forward`, which is for display (verdicts recompute from `daily.parquet`):

   ```json
   {
     "eligible_through": "<date>|null",
     "fill_check": "<name>",
     "candidates": [
       {
         "name": "...",
         "state": "complete|growing|starved",
         "with_trades": 0,
         "trades": 0,
         "last_session": "<date>|null"
       }
     ],
     "pending": ["<date>"],
     "stuck": ["<date>"],
     "fill_error": "<type>|null"
   }
   ```

   - `eligible_through` is the last eligible session in the window, null when there is none. It is never the declared end itself, which may be a weekend or holiday.
   - `stuck` is `forward.stuck(pending, eligible)`, and each stuck session also prints one stderr line: `research-ledger: <date> has fires not settled <n> sessions after it closed (stuck)`.
     - As built (F20): `pending` is the union of the start's and the finish's answers, and `stuck` comes from the finish's own answer only, so a session settled by the finish is never called stuck.

6. **`daily.parquet`** uploads for `incomplete` runs too, when the code check passed.

- [ ] **Step 1: Write the failing tests:**
  - `test_forward_run_with_complete_sets_and_settled_fills_ends_ok`.
  - `test_a_growing_set_ends_incomplete_and_needs_no_note`.
  - `test_a_pending_session_inside_the_set_ends_incomplete`.
  - `test_a_pending_session_after_every_set_ended_changes_nothing`.
  - `test_a_fill_check_outage_ends_incomplete_with_its_type`.
  - `test_any_other_fill_check_error_ends_error_not_abandoned`: `pending_sessions` raises `RuntimeError`; `finish.json` is written with status `error` and the type's name.
  - `test_a_starved_set_with_settled_fills_ends_ok`.
  - `test_a_missing_session_row_ends_error_daily_incomplete`.
  - `test_a_missing_rival_ends_error`.
  - `test_stuck_sessions_are_listed_and_printed`.
  - `test_a_body_error_still_ends_error`.
  - `test_a_failed_code_check_ends_error_with_no_daily_upload`.
  - `test_incomplete_uploads_the_daily_file`.
  - `test_the_forward_block_is_redacted_like_every_record`.

  Replace `fills.pending_sessions` by module path in every test.

- [ ] **Step 2: Watch them fail.**
- [ ] **Step 3: Implement** beside `_daily_gap` and `_mark_unconfirmed`, keeping "the first cause wins".
- [ ] **Step 4: Run** the forward-run and run files, the image-import tests and `nightly/tests/test_image_layout.py` under `$NPY`, ruff and Pyright.
- [ ] **Step 5: Commit:** `feat(research-ledger): End a forward run incomplete until its sets and fills are in`.

### Task 7: Forward runs and verdicts in the report (Phase 5a, part 7)

**Files:** Modify `ml/src/research_ledger/report.py` and `ml/tests/test_research_ledger_report.py`.

**Interfaces:** consumes Tasks 2, 4 and 6.

**Behaviour:**

- `_MODES` gains `"forward"` and `_STATUSES` gains `"incomplete"`; `_NEEDS_A_NOTE` is unchanged.
  - The summary line prints every mode and status, a zero count included, as it does today. So every report's `- Runs:` line gains `forward 0` and `incomplete 0`.
  - The exact `- Runs:` assertions in `test_research_ledger_report.py` change with it, in this commit and on purpose. That is the one byte change to today's reports.
- **A run's section** shows its `forward` block when present: each candidate's state, sessions with trades and trades, then the pending and stuck sessions and the fill error. Every value is printed as untrusted text, like the rest of the record.
- **Each counted plan gains a "Forward" part:**
  - The counted confirmatory run's id and the candidates, both recomputed with `family.forward_candidates`.
  - Every forward run naming the plan. A run `unaccountable_reasons(..., mode="forward", after=counted.started)` rejects is listed with why and is a problem.
  - A forward run whose recorded variants are not exactly the candidates plus the rivals is a problem.
    - As built (2026-12-31): an extra variant is a problem at any status, while a missing candidate or rival is one only for an `ok` or `incomplete` run. An `error` or `interrupted` run already needs a note and can never be the verdict's run. The literal rule would make a run that died before its first variant a problem forever, because records are write-once.
  - **The verdict's run** is the first accountable forward run with status `ok` and `code_check` passed. Its eligible sessions are recomputed from the plan's lock time and the calendar, through its start record's declared end. For each candidate the report prints `verdict.forward_verdict` at the family's threshold (`family.threshold`): the label, the set's first and last session, its session count and `with_trades`, the result's n and p, then `k of c forward candidates passed at p ≤ <alpha>`.
  - Later `ok` forward runs are listed. One is flagged when its rows for the candidates and rivals, on the first run's set sessions, differ from the first run's.
    - The confirmatory flag compares the daily files' sha256. That would flag every forward run, because a later one declares a later end and holds more rows.
    - What must not change is the rows under the verdict.
  - A plan with no forward run says `no forward run yet`.
- **Forward runs under a plan that does not count** are listed in `_uncounted_section` as problems, beside the confirmatory ones. A forward run always names a plan, because `forward=True` without one is refused.
- **The family lines** add `k of c of this study's forward candidates passed; m = <m> across the family`.
  - As built (final review M6): m is printed once, on the threshold line: `- k of c of this study's forward candidates passed`, then `- m = <m>, forward p ≤ <bar>`.
  - A study's report reads only its own runs. The other studies' runs are skipped (`facts_of(skip=…)`).
  - Counting passes across the family would mean reading their forward runs and daily files. Each study's report shows its own.

- [ ] **Step 1: Write the failing tests:**
  - `test_a_forward_run_and_incomplete_status_are_not_problems`.
  - `test_the_forward_part_shows_each_candidates_verdict_at_the_family_threshold`: two plans in one family, so `m = 2` and alpha = 0.025.
  - `test_an_unaccountable_forward_run_is_a_problem_with_its_reason`.
  - `test_a_forward_run_recording_another_variant_is_a_problem`.
  - `test_a_later_ok_forward_run_is_flagged_only_when_rows_under_the_verdict_differ`: a later run with more sessions and the same rows on the set is not flagged; one with a changed row on the set is.
  - `test_a_forward_run_under_a_plan_that_does_not_count_is_a_problem`.
  - `test_a_plan_with_no_forward_run_says_so`.
  - `test_forward_block_text_is_escaped`: a candidate name holding a bidi override prints as `\u202e`.
  - `test_the_family_line_counts_this_studys_passed_candidates`.
  - The existing `- Runs:` assertions, updated to the new mode and status lists.
- [ ] **Step 2: Watch them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the report file, ruff and Pyright.
- [ ] **Step 5: Commit:** `feat(research-ledger): Show forward runs and verdicts in the report`.

### Task 8: The README, then the owner read (Phase 5a, part 8)

**Files:** Modify `ml/src/research_ledger/README.md`.

- [ ] **Step 1: Add "Forward runs"** after "Confirmatory runs":
  - when a forward run may start (after the counted confirmatory run);
  - its window: the tune start to a closed session, with only the sessions after the lock counted;
  - which variants it may record;
  - the statuses it can end with and what each means;
  - the fill checks and what "settled" means;
  - that only the first `ok` run counts;
  - that every argument that differs between the confirmatory and the forward run goes in `unpinned_params`;
  - that a plan is locked only at the tip of `main` (F9);
  - one worked example in plain numbers: `n_sessions` 40, `min_trades` 30, a candidate that trades on 25 of the first 50 sessions and 14 of the next 30. It has 39 sessions with trades at session 80, so its set starves there and the verdict is `inconclusive`;
  - the two ways a stamp can come or go (Task 3): a Bot-EOD flow value counts as settled, and a re-landed tape day can make a settled session pending again.
- [ ] **Step 2: Add "Inputs in a frozen checkout"** (F10):
  - Run from the research checkout's `ml/` with the main folder's venv.
  - A study wired for plans takes every gitignored input as an argument listed in `unpinned_params`: data folders, and an env file for its own database reads.
  - The ledger reads R2 and the fill check reads `DATABASE_URL` from the main checkout's env files itself.
  - Never link the main folder's `ml/data/` into the checkout.
- [ ] **Step 3: Update** the line that says the forward test is not built yet.
- [ ] **Step 4: Commit:** `docs(research-ledger): Describe forward runs and a frozen checkout's inputs`.
- [ ] **Step 5: Final whole-branch review, Astra, then the owner read.**
  - The whole-branch review is Strict.
  - Once it passes, run Astra on the branch: `node .claude/scripts/astra-review.mjs diff` in the worktree, with a 10-minute timeout. A `verifier` labels each claim; fix the `real` ones and `record` the labels.
  - The owner-read message carries Astra's result in one line.
  - Hold the branch until the owner's yes. Then rebase, run the full ml suite and `npm run review`, and push in the nightly window.

### Task 9: The nightly `research-forward-check` (Phase 5b)

**Files:**

- Create `nightly/src/research_forward_step.py` and `nightly/tests/test_research_forward_step.py`.
- Modify `nightly/src/monitoring.py`, `nightly/src/pipeline.py`, `nightly/src/constants.py` and `nightly/README.md`.
- Modify the image and CI files that the `Dockerfile` header's six-place sync names: `nightly/Dockerfile`, `nightly/tests/test_image_layout.py` (`IMAGE_FILES`, `IMAGE_IMPORT_CHECK`) and `.github/workflows/ci.yml` (the nightly paths filter, "Lint shared image files", "Import the steps in the image", and `test_research_ledger_forward.py` in "ml module tests").
- Update the step tests: `nightly/tests/test_pipeline.py` and `nightly/tests/test_monitoring.py` (if `report_refit` is tested there).

**Interfaces:** consumes `forward.forward_terms`, `forward.eligible_sessions`, `forward.lock_day`, `forward.notice_for`, `forward.OVERDUE_AFTER_SESSIONS` and `research_ledger.store.open_store`, plus nightly's own `calendar_nyse.trading_days` and `steps.StepContext` (`now_utc`, `last_session`).

**Behaviour:**

- **`constants.FORWARD_CHECK_BUDGET_SECONDS = 120`.** The reserve becomes 8,520, or 9,420 with enrichment at its cap, still within `test_deadline_constants_bound_the_run`'s 10,800.
- **`pipeline.STEPS`** gains `lazy_step("research-forward-check", "research_forward_step", FORWARD_CHECK_BUDGET_SECONDS)` as its last step.
  - That is after `lottery-refit`, as the spec asks.
  - Last, an overrun cannot eat the research steps' time. A short night may skip it, which costs one advisory notice.
- **`research_forward_step.run(ctx)`:**
  1. Open the ledger store (`store.open_store()`, which reads nightly's `R2_*` environment).
  2. List `constants.PLANS_PREFIX`. Keep keys of the form `plans/{study}/{plan_id}.json` with a valid slug and id.
  3. A plan another plan of its study names in `supersedes` (its `ForwardTerms.supersedes`) gets no notice (F12).
  4. For each other plan:
     - read it;
     - `forward_terms`;
     - `eligible = forward.eligible_sessions(info.last_modified, calendar_nyse.trading_days(lock_day, ctx.last_session))`;
     - `kind = forward.notice_for(len(eligible), terms.n_sessions)`;
     - a `due` stands only when `ctx.last_session` is the New York calendar day before `ctx.now_utc`'s (F4). A run with no new session since the one before sends none. Example: the Saturday 2027-03-27 run after Good Friday has the same `last_session` as Friday's.
  5. With a `kind`, list `runs/{study}/`. Read the `start.json` only of runs whose listed `start.json` LastModified is after the lock.
     - A run whose `start.json` names mode `forward` and this plan, and whose `finish.json` says `ok`, ends the plan's notices.
     - An `overdue` is also held off when a forward run of this plan that ended `ok` or `incomplete` has a `finish.json` `forward.eligible_through` among the last `OVERDUE_AFTER_SESSIONS` sessions up to `ctx.last_session` (F4). That means the forward test is being run and is waiting on sessions. An `error` run holds nothing off.
     - An `overdue` goes only on Tuesday's run (`_OVERDUE_WEEKDAY = 1`, the New York weekday of `ctx.now_utc`), so it mails at most once a week (F16). `notice_for` already stops it 5 sessions past the 2 × `n_sessions` horizon. For a plan whose forward test can never run, such as one whose confirmatory run failed, that is about 8 mails in all.
     - Otherwise send `monitoring.report_forward(kind, ...)`.
  6. **Counts:** `plans`, `due`, `overdue`, `quiet` (an overdue held off, or not Tuesday), `done`, `superseded`, `unreadable`.
  7. **Status:**
     - `partial` when a plan object or a run record is unreadable (bad JSON, `ForwardTermsInvalid`, `LedgerIntegrityError`) **and** was written since the previous scheduled run: its listed LastModified is after the latest Tuesday-to-Saturday 07:15 UTC before this run started (F16). Every other plan is still checked.
     - An older unreadable object is only counted in `unreadable`. Objects are write-once, so it would otherwise mail a warning every night for good.
     - `ok` otherwise;
     - `LedgerUnavailable` is raised, so the runner marks the step `failed`.
     - As built (2027-01-01, the owner's decision after the final review): the F16 check reads each night's new run records for every study with a live plan, whether or not a notice is due.
  8. No signature is verified here (F11): a notice is advisory, and the report checks signatures.
- **`monitoring.report_forward(kind, *, study, plan_id, eligible, n_sessions)`** follows `report_refit`'s closed-title pattern:
  - **titles:** `"research forward test due"` (warning) and `"research forward test overdue"` (error);
  - **fingerprint:** `["research-forward", study, plan_id, kind]`;
  - **context:** `research_forward` with the four values.
- **The image:** COPY `ml/src/research_ledger/forward.py` beside the other seven, and update the header's file counts. Then make the five repo edits of the six-place sync. The sixth, the Railway service's watch paths, is set on the service (F13).
- **`nightly/README.md`:**
  - the step list gains the step;
  - "How much of the run the tape gets" gets the new reserve and the step count of sixteen;
  - "Alert meanings" gains both notices and what to do (run the forward test from the plan's checkout);
  - the watch-path list gains `forward.py`.

- [ ] **Step 1: Write the failing tests** (moto-backed store as in `test_research_reports.py`; `sentry_sdk.capture_message` patched):
  - `test_a_plan_reaching_n_sessions_sends_due_once`: a plan with `n_sessions` 40, locked so that 40 sessions are eligible by `last_session`, sends one due notice; at 41 eligible, none.
  - `test_due_is_not_repeated_the_night_after_a_weekday_holiday`: the 2027-03-26 and 2027-03-27 07:15 UTC runs share `last_session` 2027-03-25; only the first sends due.
  - `test_overdue_goes_on_tuesdays_until_an_ok_forward_run`: Tuesday's run sends it; Wednesday's is counted `quiet`.
  - `test_overdue_stops_past_the_horizon`: with `n_sessions` 40, 86 eligible sessions send nothing.
  - `test_overdue_is_quiet_while_a_recent_forward_run_covers_the_plan`: an `incomplete` run whose `eligible_through` is within the last 5 sessions holds it off; one older than that does not.
  - `test_only_runs_started_after_the_lock_are_read`: a run whose listed `start.json` predates the lock is never read.
  - `test_an_ok_forward_run_ends_the_notices`.
  - `test_an_incomplete_forward_run_does_not`.
  - `test_a_superseded_plan_gets_no_notice`.
  - `test_a_new_malformed_plan_object_is_partial_and_the_rest_still_checked`.
  - `test_an_old_malformed_object_is_only_counted`: one written before the previous scheduled run leaves the status `ok` with `unreadable` 1. Monday's object is new on Tuesday's run, and Saturday 08:00 UTC's is new on Tuesday's.
  - `test_an_r2_outage_fails_the_step`.
  - `test_the_notice_fingerprint_and_title_are_fixed`.
  - Update `test_pipeline_order_and_reserve`, `test_each_steps_minimum_is_read_from_its_named_constant`, `test_every_group_step_name_is_registered` and `test_pipeline_imports_no_step_module_at_load`. Update `IMAGE_FILES` and the README watch-path test.
- [ ] **Step 2: Watch them fail:** `$NPY -m pytest tests/test_research_forward_step.py tests/test_pipeline.py tests/test_image_layout.py -q`.
- [ ] **Step 3: Implement,** then the image, CI and README edits.
- [ ] **Step 4: Run** the whole nightly suite and the ml forward test under `$NPY`, then ruff and `npm run review`. CI's "Import the steps in the image" is checked locally by the layout test.
- [ ] **Step 5: Commit** in four commits, each within five files and each passing on its own, in this order:
  1. `Dockerfile`, `test_image_layout.py` (`IMAGE_FILES`), `ci.yml` (the paths filter, "Lint shared image files", "ml module tests") and the README's watch-path list: `build(nightly): Copy the forward rule into the image`;
  2. `monitoring.py` and its test: `feat(nightly): Add the forward-test notices`;
  3. the step, its test, `constants.py`, `pipeline.py` and `test_pipeline.py`: `feat(nightly): Check each research plan's forward test every night`;
  4. `test_image_layout.py` (`IMAGE_IMPORT_CHECK` gains `research_forward_step`), `ci.yml` ("Import the steps in the image" gains it) and the rest of `nightly/README.md` (step list, reserve, alert meanings): `build(nightly): Import the forward check in the image test, and describe it`. The module exists only from commit 3, so this goes last.
- [ ] **Step 6: Before the push,** the owner says yes to adding `ml/src/research_ledger/forward.py` to the Railway `nightly` service's watch paths. Push in the nightly window, then watch the next run's `research-forward-check` outcome.

## Plan decisions F1–F20 (2026-12-31)

**The owner's (F1, F2, F4 and F14–F20 chosen by the owner on 2026-12-31; F3 stands as written):**

- **F1: what "filled" means.** A session's fires are **settled** once the Full Tape pass has examined them at the version the plan was locked under: `outcome_tape_version >= 1` for the four price columns, `inversion_version >= 2` for the flow column. A fire the pass could not price counts as settled, with no outcome or with the feed's value it kept. No fire was settled on a kept feed value in the 80 sessions with fires from 2026-09-01 to 2026-12-30 (Task 3).
  - The five lottery fill checks name their column, because no plan field names one today.
  - Rejected: the spec's "non-null". A fire the tape cannot price stays NULL for good, and its session would never pass. A provisional same-evening value would pass before the tape pass replaced it.
  - Rejected: a plan field naming the column. That changes `parse_plan`, which must keep reading every plan a past lock wrote. The fill-check name lives in `check_policy`, which may change.
- **F2: one set per candidate.** Each candidate's set stops on its own trades. Rejected: one shared set that stops when every candidate is complete, which makes a rarely trading candidate hold the others' sets open.
  - The spec's "the first `ok` forward run counts" still applies to the plan as a whole. So a candidate that trades daily gets its verdict only once the slowest candidate's set is complete or starved. With one trading every session and one on 30% of sessions, that is about session 80, not 40.
  - Rejected for now: counting each candidate from the first run that settles its own set. That changes the spec's counting rule.
- **F3: a forward run needs the plan's counted confirmatory run first,** even with no holdout.
  - It fixes the candidates before any forward session is read. With a holdout the candidates come from its p-values; with none, from the run's recorded variants.
  - It also keeps forward runs after the holdout's cut, so they never touch the holdout register.
  - Rejected: forward first, candidates later, which lets a session see forward results before the candidates are fixed.
- **F4: due once; overdue only while nobody is running the test.** The step keeps no state, being read-only.
  - **Due:** the notice goes on the one night the count of eligible sessions reaches `n_sessions` and a new session closed since the last run. That rules out a second notice after a weekday holiday.
  - **Overdue:** the notice goes from 5 sessions later, until an `ok` forward run exists, at most weekly and no longer than 5 sessions past the 2 × `n_sessions` horizon (F16). It stays quiet while a forward run of the plan has looked at a session within the last 5, because the test is then being run and is waiting on sessions.
  - Why: Sentry's rule mails a new issue and every regression, and an issue resolves after 12 quiet hours, so a nightly due notice would mail every night.
  - A missed nightly run skips that night's due notice, and the overdue one follows 5 sessions later.
  - Rejected: overdue every night regardless. In the README's example (a candidate whose set runs to session 80 and starves), that is about 35 nights of error mail while the test is running as it should.
- **F15: a session that never settles.** A session stuck in its fill check holds every set that reaches it `incomplete` for good. The overdue notice then comes back once the runs stop, and the only way out is a superseding plan, whose 40-session clock starts again.
  - How it can happen:
    - a tape day UW marks unavailable for good (`fulltape/_unavailable/`) never gets `outcome_tape_version`;
    - a fire whose (ticker, side) has no net-flow rows stays without a flow stamp (`input_missing`);
    - the check counts every fire of the session, not only the study's population.
  - None of these happened in the 80 sessions with fires (of 84 trading sessions) from 2026-09-01 to 2026-12-30.
  - Default: stuck stays stuck and loud (the stderr line, the finish record's `stuck`, the report). Nothing is counted on unsettled data.
  - Rejected for now: counting a stuck session as settled on whatever values it holds. That lets unchecked data into a verdict.
- **F14: the fill check may wake the database at night.** The owner's rule keeps Neon SQL out of 18:00–05:00 CT so the compute can sleep. For a forward run's one short read-only query, the owner allows the wake (2026-12-31). F20 made it two queries, one at the start and one at the finish.
  - Why: research often runs at night (the spec's reason for rejecting Option B), and refusing then would waste the run.
  - The wake stays short: one `GROUP BY` query under a 60 s `statement_timeout`, then the connection closes.
  - Rejected: refusing a forward run from 18:00 to 05:00 CT.
- **F16: no mail that can never stop.** Plan objects and run records are write-once, so a nightly notice with no end condition would mail for good.
  - Overdue mails at most once a week (Tuesday's run) and stops 5 sessions past the 2 × `n_sessions` horizon. Past that, every set has completed or starved, and only the report shows the plan. A plan whose confirmatory run failed, or whose signature does not verify, can never get an `ok` forward run; it sends about 8 mails in all.
  - An unreadable plan object or run record makes the step `partial` on the first run after it appears. After that it is only counted.
  - Rejected: nightly until the horizon (about 40 mails for such a plan), and the first draft's nightly mail with no end.
- **F17: a check for outcomes final at the close.** `final-at-close` waits on nothing past the 16:00 close and runs no query. It opens the forward test to studies such as `pin-analysis` and `credit-spread-regime`.
  - Rejected: lottery studies only. Such a plan would have to name a lottery check and wait on unrelated fills.
- **F18: the forward window starts at the tune start**, as a confirmatory run's does. The spec says "starts at the plan's lock date"; this keeps the spec's intent, that only sessions after the lock count, while a study can read the history its features need, such as a 20-day average.
  - The ledger refuses any date before a run's window (`Run.observe_dates`), so a window starting at the lock day would bar every such study.
  - Forward runs start after the counted confirmatory run, which closes the holdout, so reading old dates is no new look at it.
  - Rejected: the lock day, as first written.
- **F19: the first ok finish to land counts, for good** (owner, 2026-12-31, after the final review's I2 and the second reader's claim 3). `family.counted_run` orders by the finish.json object's LastModified, then the start, then the run id, for the confirmatory counted run and the forward verdict's run alike.
  - Why: by start order, a run that started earlier but finished later replaced the counted run after its result was seen, so letting a slow run finish, or stopping it, chose between two results.
  - The report also refuses a verdict from a forward run whose start names another counted run, and one report uses one counted run.
  - Rejected: a finish landing over 24 h after its start never counts (misses short overlaps); leaving it for 6b.
- **F20: the fill check asks at the start too** (owner, 2026-12-31, after the second reader's claim 4). This amends F14: a forward run makes two short read-only queries, one before the study reads and one at the finish, and a session pending at either counts as pending.
  - Why: the finish alone showed the fires settled at the finish, not when the study read them, so a run could end `ok` on provisional values the tape pass corrected mid-run.
  - A start whose fill check cannot run is refused, with nothing written. A study that reads an export must take it after the tape pass; neither query can see an export.
  - Rejected: one query at the start only (misses a tape day re-landed mid-run); the finish only, as built first.

**The author's:**

- **F5:** candidates rank by raw historical p, with a result below its minimum n ranked as p = 1.0 and ties broken by name. No holdout means every recorded candidate goes forward.
- **F6:** a forward run records exactly the candidates and the rivals. That keeps each set and the verdict defined, and stops a forward run from trying new variants on forward sessions.
- **F7:** the window starts at the tune start (F18) and ends no later than the last session that closed (16:00 New York) before the run starts. 16:00 is late for a half day, which errs toward waiting.
- **F8:** a fill check that cannot run ends the run `incomplete`, not `error`. It never counts, needs no note, and the next run retries.
- **F9:** Phase 5a lands in one push (see Global Constraints).
- **F10: inputs in a frozen checkout.**
  - Arguments, not links. A study wired for plans takes its data folders and env file as unpinned params, and the helper reads R2 and the database URL from the main checkout's env files.
  - No junction into the main folder's `ml/data/`: removing or pruning a worktree acts on what it holds. This settles the question Plan 2's "After this plan" left open.
- **F11:** the nightly step verifies no signature: its notice is advisory, and the report and the gate verify.
- **F12:** a superseded plan gets no notice, because its forward clock restarted on the new plan.
- **F13: two loose ends.**
  - `lottery-fire-outcome-filled` is removed. No plan object can name it, because `lock` refused every commit until `forward.py` exists. This is `unverified` against R2. A stored plan that did name it is refused at forward start, naming the check (Task 5).
  - Adding `forward.py` to the Railway watch paths is a change to the production service, so it waits for the owner's yes (Task 9, step 6).

## After this plan

- **Plan 4 (6a–6c):** the transcript audit, the gate, which recomputes both verdicts at the locked commit from the frozen checkout, and the rules text.
- **Wiring the first study for plans** is its own small change:
  - add `plan=` and `forward=`;
  - take inputs as arguments (F10);
  - write a plan for the owner to lock.

  Known trap for `pin-analysis`: `pin_0dte_cache.load_day` returns `None` for a missing cache file, and the study then carries on with NaN predictors and one printed count. In a frozen checkout that is every day. It must fail instead before it is wired.
