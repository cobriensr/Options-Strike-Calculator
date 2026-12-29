# Research ledger, Plan 2: verdicts, reports, plans and the owner's lock — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Code, not a session, computes every research verdict from the ledger's own records. A `report` command shows everything a study ran. A plan counts only once the owner has signed it and locked it into the ledger, and a run under a locked plan must execute the exact code that was locked.

**Architecture:**

- Six new modules join `ml/src/research_ledger/`, all outside the nightly image:
  - `verdict.py`: pure statistics over the `daily.parquet` file.
  - `records.py`: reads runs and plans out of the store. `cli.py`'s `list` moves onto it unchanged.
  - `report.py`: a markdown report built only from ledger objects.
  - `plan.py`: the YAML plan schema and its canonical hash.
  - `family.py` and `sessions.py`: families and the holdout register.
  - `signing.py`: an `ssh-keygen -Y` wrapper.
- `cli.py` gains `report`, `init-signer`, `lock` and `checkout`.
- `ledger.py` gains confirmatory mode through a lazy import, so the image never loads the new modules.
- A tracked PreToolUse hook blocks a Claude session from running the lock or signing commands.

**Tech Stack:**

- Python 3.12 floor: the nightly image is 3.12, ml CI 3.13 and the local venv 3.14.8.
- numpy 2.4, scipy 1.17.1 (`binomtest`), statsmodels (`proportion_confint`, `multipletests`), pyarrow 23, PyYAML 6 (`ml/requirements.txt`).
- OpenSSH `ssh-keygen -Y sign/verify`, git, pytest and ruff.
- The hook is bash, tested with a plain Node script.

**Spec:** `docs/superpowers/specs/research-integrity-safeguards-2026-12-22.md` (approved 2026-12-22). This plan covers its Phases 3, 4a, 4b, 4c and 4d. Plan 1 (`docs/superpowers/plans/2026-12-22-research-ledger-run-log.md`, pushed 585310efe) landed Phases 1a–2d. Plan 3 covers 5a–6c. Refinements to the spec are marked **Builder call** where they appear.

## Global Constraints

Every task's requirements include these.

- **Plan 1's rules still hold:**
  - Prefix `research-ledger/`.
  - Every write is `put_new` (`IfNoneMatch="*"` plus `sha256` metadata) through `store.LedgerStore`.
  - Fail closed.
  - Never print, log or record a secret, and pass every record through `ledger.put_record`, which redacts it and then re-scans it.
  - One import name, `research_ledger`.
  - No I/O at import.
  - Look up patched names through their module at call time: `constants.X`, `store.open_store()`, `cli._now()`.
- **The image boundary.** The nightly image copies exactly seven package files (`nightly/Dockerfile` COPY lines): `__init__`, `constants`, `envfiles`, `store`, `redact`, `ledger` and `registry`. None of this plan's new modules joins them.
  - An image file (`ledger.py`, `constants.py`) may import a new module only inside the function that needs it.
  - No image file imports `yaml`, `numpy`, `scipy` or `statsmodels`, at the top or anywhere a `scheduled` run reaches.
  - The nightly test `test_importing_the_module_pulls_no_ml_stack` and CI's "Import the steps in the image" must stay green.
- **The statistics are the spec's, verbatim:**
  - **Day return** = `sum_return_pct / n_trades`.
  - **Day hit** = day return **≥** the outcome's win threshold: 0% for `realized-nonnegative`, +N% for `realized-above`.
  - **Sessions with no trades** count toward starvation but not as observations.
  - **Bootstrap:** moving-block, B = 10,000, block length `block_days`, seed recorded. Task 1 pins it as the circular form, with a floor of n ≥ 2 × `block_days` (methodology calls the owner sees in read A).
  - **Float ties:** a computed value within 1e-9 below a threshold counts as reaching it, because a +10% exit can compute as 9.999999999999995 (entry 0.10, exit 0.11).
  - **Corrections:** BH at q = 0.10 when a plan names `bh` without q. The family-wide forward threshold is Bonferroni 0.05 / m.
  - **Forward floors:** `n_sessions` ≥ 40 and `min_trades` ≥ 30.
  - Studies never supply a p-value: `verdict.py` computes everything after per-trade returns.
- **Owner reads.** Every task except Task 9 changes `ml/src/research_ledger/`, so every task is an owner read and gets the **Strict** review tier. Task 9 (the hook) gets the **Full** tier, and the owner reads its diff in the session, as spec Phase 4d says.
- **Test cost.** CI's ML Quality Gate hit its 20-minute limit twice on 2026-12-26.
  - Each new test file must finish in under 10 s locally (`pytest <file> --durations=0`).
  - A file may make at most 12 calls to a real `git` or `ssh-keygen` subprocess; Task 5's signing file at most 16, and Task 7's lock file at most 40 (its fixture repository alone takes about 8). Share a throwaway key, signature or repository through a module-scoped fixture.
  - Bootstrap tests use B = 10,000 only on series of n ≤ 60.
  - The task report quotes the `--durations` total.
- **Tests never reach R2,** a database or the network: Plan 1's autouse `ledger_store` fixture still holds. `git fetch` in tests runs against a local bare repository made in `tmp_path`.
- **Times** shown to the owner are America/Chicago. Records store UTC, ending in `Z`.
- **Output to the owner is pasted raw:** report and lock text are not summarized.
- **Pushes.** `constants.py` and `ledger.py` are image files and nightly watch paths, so every push of this plan goes after 15:00 CT and outside 07:15–12:30 UTC.

## Review Focus

1. **A daily file missing one holdout session for one variant.** The historical verdict raises `DailyIncomplete`, naming the variant and the first missing date. It never skips the day. Task 1: `test_a_missing_holdout_session_is_an_error_not_a_skip`.
2. **A YAML plan with a duplicate key, or a YAML 1.1 word where text is expected** (`off`, `no`, `yes`). PyYAML's `SafeLoader` silently keeps the last duplicate, and reads `off` as a boolean. Either one could hide a threshold change, so the plan is refused, naming the key. Task 3: `test_a_duplicate_key_is_refused`, `test_a_yaml_boolean_where_text_is_expected_is_refused`.
3. **A plan file saved with CRLF line endings, or with its keys in another order.** It gets the same `plan_sha256`, and any change to a value gets a different one. Task 3: `test_the_hash_ignores_layout_and_tracks_every_value`.
4. **A family run with no readable finish** (running, abandoned or unreadable). The holdout register treats it as having read all history up to its start. Task 4: `test_a_run_without_a_readable_finish_counts_as_all_history`.
5. **A lock signed by a key the stored signer does not hold,** or a signing call that exits 0 without writing a fresh signature. `lock` verifies the signature against `_signer/allowed_signers` before the put, so a bad lock writes nothing and never uses up the `plan_id`. Task 7: `test_a_signature_the_stored_signer_rejects_writes_nothing`.

---

## Before you start

- **Branch.** Work in `.worktrees/research-ledger-plan2` on `feat/research-ledger-plan2`. Before Task 1, rebase it on `origin/main` once the ML test-cost commits have landed (the cost-cut work running on 2026-12-27).
- **Verify commands.**
  - The worktree has no venvs, so use the main folder's by absolute path: `F:/dev/strike-calculator/ml/.venv/Scripts/python`.
  - While working: `cd ml && <python> -m pytest tests/<file> -q`.
  - Before each commit: `make review PYTHON=<python>`, then `npm run review`.
  - The venv's statsmodels is 0.14.6 against the 0.15.0 pin, and its PyYAML is 6.0.3 against `>=6.0.4`. Both statsmodels versions have the two functions used, and both PyYAML versions have `SafeLoader` and the resolver hooks Task 3 uses. Don't upgrade the venv in this plan.
- **Owner reads**, each sent as the CLAUDE.md "Owner reads" message with the diff:
  - **Read A** after Task 2's review passes: Tasks 1–2, verdicts and the study report. Push on the yes. The report is then usable at once.
  - **Read B** after Task 9's review passes: Tasks 3–9, plans, families, signing, the lock, confirmatory mode and the hook. On the yes, the owner does O4 and O6, then it goes out as one push.
- **Owner actions:**
  - **O7 (new), before Task 5 starts: the passphrase probe.** The one fact the signing design rests on that no probe has shown is that `ssh-keygen`, started from Python with inherited stdin, stdout and stderr, asks for a passphrase in the owner's terminal. The probes so far used keys without one. From Git Bash, the venv Python's `shutil.which("ssh-keygen")` finds Git's msys build, a native-parent pairing that may not reach mintty's terminal.
    - The controller writes `docs/tmp/passphrase-probe.py` (untracked), and asks for this while Task 2 is in review.
    - The owner makes a throwaway key with a throwaway passphrase (`ssh-keygen -t ed25519 -f <a temp folder>/probe`, typing the passphrase when asked). Then the owner runs the probe with the main venv's Python from PowerShell, from Git Bash, and from VS Code's integrated terminal.
    - The probe signs a fixed message through `subprocess.run` with inherited stdio, verifies it, and prints which `ssh-keygen` it used and whether `CLAUDECODE` is set (which would make `lock` refuse in that terminal).
    - If a terminal fails, the README and O6 name the terminals that work. If none works, Task 5 stops for a design change: piping the passphrase through Python is not an option.
  - **O4, after read B's yes and before its push (spec):** create the lock key with `ssh-keygen -t ed25519 -f ~/.ssh/research_lock`, with a passphrase only the owner knows. Never add it to an ssh-agent. Back up the private key file and the passphrase offline (plan decision P3).
  - **O6 (new), right after O4 and still before the push:** from `.worktrees/research-ledger-plan2/ml/src`, run `F:/dev/strike-calculator/ml/.venv/Scripts/python -m research_ledger init-signer --key ~/.ssh/research_lock` once, from PowerShell or Git Bash.
    - It asks for the passphrase. That proves the prompt reaches the owner's terminal through Python, which the spec left for the builder to confirm.
    - It prints the stored key's fingerprint. The owner compares it with `ssh-keygen -lf ~/.ssh/research_lock.pub`.
    - Why before the push: `_signer/allowed_signers` is write-once, and whoever writes it first chooses the key that signs every plan for good. Before the push, `init-signer` exists only on this branch, so no other session's checkout has a command that writes that key. The spec's O4 also comes before 4c ships.
    - Then rebase, re-gate and push.

## File map

| File                                                                                                                                     | Task       | Responsibility                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ---------- | -------------------------------------------------------------------------------------------------- |
| `ml/src/research_ledger/verdict.py`                                                                                                      | 1          | Reads `daily.parquet`; the three rules; the bootstrap; corrections; the historical verdict         |
| `ml/src/research_ledger/records.py`                                                                                                      | 2, 6       | Lists run keys, reads one run at a time, scans plans; run status; one path for `list` and `report` |
| `ml/src/research_ledger/report.py`                                                                                                       | 2, 6       | The study report and the family section, as markdown                                               |
| `ml/src/research_ledger/cli.py`                                                                                                          | 2, 6, 7    | `list` on `records`; `report`; `init-signer`, `lock`, `checkout`                                   |
| `ml/src/research_ledger/constants.py`                                                                                                    | 3          | `PLANS_PREFIX`, `SIGNER_KEY`, `PLAN_ID_RE`, `INFRA_MODULES`, `OUTPUT_PATHS`                        |
| `ml/src/research_ledger/plan.py`                                                                                                         | 3          | Plan schema, outcome definitions, fill-check names, canonical hash, window rules, the plan object  |
| `ml/plans/README.md`, `ml/plans/_template.yaml`                                                                                          | 3          | How to write a plan; a complete, valid example                                                     |
| `ml/src/research_ledger/sessions.py`                                                                                                     | 4          | `trading_days`, from `nightly/src/calendar_nyse.py` by path                                        |
| `ml/src/research_ledger/family.py`                                                                                                       | 4          | Families, the Bonferroni threshold, the holdout register                                           |
| `ml/src/research_ledger/signing.py`                                                                                                      | 5          | `ssh-keygen -Y sign` / `verify`, the signed message, the allowed-signers line                      |
| `ml/src/research_ledger/ledger.py`                                                                                                       | 8          | Confirmatory mode: `research_run(..., plan=...)`                                                   |
| `ml/src/research_ledger/README.md`                                                                                                       | 2, 6, 7, 8 | The `report`, lock and confirmatory sections                                                       |
| `ml/tests/test_research_ledger_{verdict,report,plan,family,signing,lock,confirmatory}.py`                                                | 1–8        | Unit tests                                                                                         |
| `.claude/hooks/research-lock-guard.sh`, `.claude/hooks/tests/research-lock-guard.test.mjs`, `.claude/settings.json`, `.claude/README.md` | 9          | The lock guard (tracked: `.gitignore` re-admits `.claude/settings.json` and `.claude/hooks/`)      |

**Builder call, where `INFRA_MODULES` lives.** The spec puts it in `family.py`. Here it goes in `constants.py`, because `plan.py` (Task 3) refuses those paths before `family.py` (Task 4) exists.

**Builder call, what `INFRA_MODULES` holds.** The spec's floor, `ml/src/utils/` and `ml/src/research_ledger/`, plus three shared files: `ml/src/__init__.py` (the empty package file every `ml/src` import loads), `scripts/_cli_paths.py` (imported by 17 scripts) and `nightly/src/calendar_nyse.py` (which `sessions` loads inside a confirmatory run). Left out, each would link unrelated studies into one family through plumbing. Shared outcome and data code (`enrich_lottery_outcomes.py`, `_tape_reader.py`) stays out (plan decision P5), so plans that share it join one family.

- **Once a plan is locked, `INFRA_MODULES` may only shrink, and the family link rules may only gain links.** Families are computed by whatever checkout runs `report`, `lock` or Plan 3's gate, not at each plan's locked commit. A path added to `INFRA_MODULES`, or a link rule dropped, would split a family and lower m after results are known.
  - Under this rule the newest checkout's list is the strictest, so Plan 3's gate computes families with the newest list, not each plan's.
  - `test_infra_modules_never_gain_a_path` (Task 4) asserts `INFRA_MODULES` is a subset of the list as this plan sets it, so an added path fails it. The comment above `INFRA_MODULES` and the README say why. Any change to `constants.py` is an owner read as well.

**Builder call, the task order.** `signing.py` (spec 4c) comes before the family report (spec 4b), because the report shows whether each plan's signature verifies. Otherwise the order is the spec's: 3, 4a, 4b, 4c, 4d.

## Shared interfaces

Every name below is used by more than one task. A task's implementer sees only its own task: this section is how it learns its neighbours' names. Exceptions are `LedgerError` subclasses (`store.LedgerError`), so `cli.main` maps them to exit 1.

```python
# constants.py (Task 3)
PLANS_PREFIX = "research-ledger/plans/"
SIGNER_KEY = "research-ledger/_signer/allowed_signers"
PLAN_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
INFRA_MODULES: tuple[str, ...] = ("ml/src/utils/", "ml/src/research_ledger/", "ml/src/__init__.py",
                                  "scripts/_cli_paths.py", "nightly/src/calendar_nyse.py")
OUTPUT_PATHS: tuple[str, ...] = ("ml/plots/", "ml/findings.json", "ml/experiments/", "docs/tmp/")

# verdict.py (Task 1)
class DailyFileInvalid(LedgerError): ...     # not the daily file the ledger writes
class DailyIncomplete(LedgerError): ...      # a holdout session or a recorded variant is missing
@dataclass(frozen=True)
class Day: date: date; n_trades: int; sum_return_pct: float; n_wins: int
def read_daily(body: bytes) -> dict[str, tuple[Day, ...]]   # by variant, dates ascending
@dataclass(frozen=True)
class Rule: name: str; keys: frozenset[str]; bootstrap: bool
RULES: Mapping[str, Rule]        # "rate_above", "mean_return_above", "beats_rival"
HISTORICAL_ALPHA = 0.05
BH_DEFAULT_Q = 0.10
BOOTSTRAP_RESAMPLES = 10_000
@dataclass(frozen=True)
class RuleResult:
    variant: str; rule: str; n: int; enough_n: bool; p_value: float
    numbers: Mapping[str, Any]   # every number behind the result, JSON-ready
@dataclass(frozen=True)
class Correction: method: Literal["none", "bh", "bonferroni"]; q: float | None
def evaluate(rule: str, thresholds: Mapping[str, Any], days: Mapping[str, Sequence[Day]],
             variant: str, *, hit_threshold_pct: float, seed: int) -> RuleResult
def survivors(results: Sequence[RuleResult], correction: Correction) -> frozenset[str]
@dataclass(frozen=True)
class HistoricalVerdict:
    label: Literal["pass", "fail", "capped-pass", "capped-fail", "n/a"]
    results: tuple[RuleResult, ...]; survivors: frozenset[str]; m: int
    adjusted: Mapping[str, float]     # corrected p per candidate: BH-adjusted, min(1, p*m), or p
    correction: Correction; n_sessions: int
def adjusted_p(results: Sequence[RuleResult], correction: Correction) -> dict[str, float]
def historical_verdict(days: Mapping[str, Sequence[Day]], *, rule: str, thresholds: Mapping[str, Any],
                       hit_threshold_pct: float, correction: Correction, candidates: Sequence[str],
                       rivals: Sequence[str], holdout_sessions: Sequence[date] | None, seed: int,
                       seen: bool) -> HistoricalVerdict

# records.py (Task 2; Task 6 adds plans)
@dataclass(frozen=True)
class RunKeys:     # one run's keys from the list pass, no body read; takes over from cli._Seen
    study: str; run_id: str; started: datetime | None   # start.json LastModified (UTC); None = no start
    has_start: bool; has_finish: bool
    note_keys: tuple[tuple[str, datetime], ...]          # (key, LastModified), oldest first
@dataclass(frozen=True)
class RunListing: runs: tuple[RunKeys, ...]; strays: int   # runs oldest first by `started`
def list_runs(ledger_store: store.LedgerStore, *, study: str | None = None) -> RunListing
    # list() calls only, never a GET
@dataclass(frozen=True)
class NoteView: key: str; last_modified: datetime; record: dict[str, Any] | None   # None = unreadable
@dataclass(frozen=True)
class RunView:
    study: str; run_id: str; started: datetime | None
    start: dict[str, Any] | None; start_state: Literal["present", "missing", "unreadable", "unread"]
    finish: dict[str, Any] | None; finish_state: Literal["present", "missing", "unreadable"]
    notes: tuple[NoteView, ...]; note_count: int
def read_run(ledger_store: store.LedgerStore, keys: RunKeys, *, read_notes: bool = False,
             read_start: bool = True) -> RunView
    # GETs this run's bodies only; callers read one run, use it, and drop it before the next.
    # read_start=False skips start.json and sets start_state "unread" (Task 4)
def run_status(view: RunView, now: datetime) -> str
    # the finish's status word; else "running" / "abandoned" (constants.ABANDONED_AFTER); "unreadable"
@dataclass(frozen=True)
class PlanView:
    study: str; plan_id: str; last_modified: datetime   # study and plan_id from the key
    signature: Literal["verified", "FAILED", "not checked"]   # P6: only "verified" counts
    locked: "plan.LockedPlan | None"; unreadable_reason: str | None   # exactly one is None
    # counts in m and links families only when signature == "verified" and locked is set
@dataclass(frozen=True)
class PlanScan: plans: tuple[PlanView, ...]; strays: int  # oldest first by LastModified
def scan_plans(ledger_store: store.LedgerStore) -> PlanScan          # Task 6

# report.py (Task 2; Task 6 adds the family section)
@dataclass(frozen=True)
class Report: text: str; problems: int   # unreadable records + objects the helper never writes
def study_report(ledger_store: store.LedgerStore, study: str, *, now: datetime) -> Report
def family_report(ledger_store: store.LedgerStore, study: str, *, now: datetime) -> Report  # Task 6

# plan.py (Task 3)
class PlanInvalid(LedgerError): ...       # the message names the field path, e.g. "windows.forward.n_sessions"
@dataclass(frozen=True)
class Outcome: name: str; number: int; words: str; verdict_ok: bool; needs_threshold: bool
OUTCOMES: Mapping[str, Outcome]
FILL_CHECKS: Mapping[str, str]            # name -> what it checks, in words
@dataclass(frozen=True)
class Window: start: date; end: date
@dataclass(frozen=True)
class Plan:   # one attribute per YAML field below; `raw` is the parsed mapping the hash covers
    study: str; plan_id: str; supersedes: str | None; why_superseded: str | None
    related_studies: tuple[str, ...]; question: str; hypothesis: str
    population: Mapping[str, str]; tune: Window; holdout: Window | None
    n_sessions: int; min_trades: int; fill_check: str
    outcome: str; threshold_pct: float | None; exit_policy: str
    variant_space: Mapping[str, Any]; max_variants: int; forward_candidates: int
    rivals: tuple[tuple[str, int], ...]; budget_asymmetry: str | None; seeds: tuple[int, ...]
    rule: str; thresholds: Mapping[str, Any]; correction: "verdict.Correction"
    params: Mapping[str, Any]; unpinned_params: tuple[str, ...]; code: tuple[str, ...]; raw: Mapping[str, Any]
def parse_plan(text: str) -> Plan          # YAML, structure and types only: no registry, floors or lists
def check_policy(plan: Plan) -> None       # today's rules: registry, floors, INFRA, FILL_CHECKS, RULES, outcomes
def load_plan_file(path: Path) -> tuple[Plan, str]   # parse_plan + check_policy + the path rule; (plan, text)
def canonical_plan(raw: Mapping[str, Any]) -> bytes
def plan_sha256(plan: Plan) -> str
def hit_threshold_pct(plan: Plan) -> float
def candidates(plan: Plan, recorded: Sequence[str]) -> tuple[str, ...]   # recorded variants minus rivals
def check_lock_windows(plan: Plan, lock_day: date) -> None
@dataclass(frozen=True)
class LockedPlan:
    plan: Plan; raw_text: str; plan_sha256: str; locked_sha: str
    signature: str; claudecode: str | None; client_time_utc: str
def plan_object(plan: Plan, raw_text: str, locked_sha: str, signature: str,
                *, claudecode: str | None, client_time_utc: str) -> dict[str, Any]
def parse_plan_object(record: Mapping[str, Any], *, study: str, plan_id: str) -> LockedPlan
    # integrity only (hash, key match, parse_plan); never check_policy, so a policy change
    # later never makes an old plan unreadable

# sessions.py (Task 4)
class CalendarOutOfRange(LedgerError): ...   # wraps calendar_nyse.CalendarExhausted
def trading_days(start: date, end: date) -> list[date]

# family.py (Task 4)
@dataclass(frozen=True)
class RunFacts:
    study: str; run_id: str; mode: str | None; plan_id: str | None; started: datetime
    status: str                           # records.run_status
    window: tuple[date, date] | None      # None = all history up to the ET date of `started`
    modules: frozenset[str]
    plan_sha256: str | None; head: str | None   # from start.json
    clean: bool        # start.json git: nothing modified or untracked outside OUTPUT_PATHS; "unknown" = False
    code_check: str | None   # confirmatory finish.json `code_check` (Task 8); None = no finish;
                             # "unreadable" = a finish that can't be read
def run_facts(view: records.RunView, *, now: datetime) -> RunFacts | None
    # None only when the listing has no start key; an unreadable or unread start gives mode,
    # plan_id, plan_sha256 and head None and clean False
def accountable(run: RunFacts, study: str, plan_id: str, locked: "plan.LockedPlan | None",
                locked_at: datetime | None) -> bool
    # a confirmatory run of this plan that ran it as locked: same study and plan_id, plan_sha256
    # equal, head == locked_sha, clean. False whenever `locked` is None.
@dataclass(frozen=True)
class Family:
    plans: tuple[tuple[Plan, datetime], ...]   # (plan, lock time), lock order
    studies: frozenset[str]; related: frozenset[str]; code: frozenset[str]   # code minus INFRA_MODULES
def families(plans: Sequence[tuple[Plan, datetime]], runs: Sequence[RunFacts]) -> list[Family]
    # `lock` passes the plan it is about to lock with the current time, so its family is known first
def threshold(family: Family) -> tuple[int, float]      # (m, 0.05 / m)
def in_family(run: RunFacts, family: Family) -> bool
@dataclass(frozen=True)
class HoldoutStatus: state: Literal["n/a", "unseen", "seen"]; reasons: tuple[str, ...]
def holdout_status(plan: Plan, locked: "plan.LockedPlan | None", locked_at: datetime | None,
                   family: Family, runs: Sequence[RunFacts], *, epoch: date) -> HoldoutStatus
    # `lock` passes locked=None and locked_at=None for the plan it is about to lock

# signing.py (Task 5)
SIGN_NAMESPACE = "research-ledger-lock"
SIGNER_PRINCIPAL = "research-ledger-owner"
class SigningError(LedgerError): ...
def find_ssh_keygen() -> str
def lock_message(study: str, plan_id: str, plan_sha256: str, locked_sha: str) -> bytes
def allowed_signers_line(public_key_text: str) -> bytes
def fingerprint(allowed_signers: bytes) -> str          # "SHA256:..."; extracts the key to a temp .pub first
def sign(message: bytes, key_path: Path) -> str          # the armored signature
def verify(message: bytes, signature: str, allowed_signers: bytes) -> bool
```

**The plan object** (`plans/{study}/{plan_id}.json`, written by `lock` through `ledger.put_record`):

```text
{schema, study, plan_id, plan: <canonical parsed plan>, raw_text: <the YAML file>,
 plan_sha256, locked_sha,
 signature: <armored ssh signature over lock_message(study, plan_id, plan_sha256, locked_sha)>,
 signer_principal: "research-ledger-owner", claudecode, client_time_utc}
```

Its lock time is the object's R2 `LastModified`, read by `records.scan_plans`, never `client_time_utc`.

---

### Task 1: The verdict library (Phase 3, part 1)

**Files:** Create `ml/src/research_ledger/verdict.py` and `ml/tests/test_research_ledger_verdict.py`. Modify `ml/src/research_ledger/__init__.py`'s docstring, which says numpy is never imported by the package: it becomes "pandas and polars are never imported; numpy, scipy and statsmodels only by `verdict`, which no module the nightly image runs imports".

**Behaviour:**

- **`read_daily(body)`** reads the Parquet bytes with pyarrow, which is imported inside the function.
  - It accepts exactly the schema `ledger._daily_parquet` writes: `date: date32`, `variant: string`, `n_trades: int64`, `sum_return_pct: float64`, `n_wins: int64`, with no nulls.
  - It raises `DailyFileInvalid` naming the problem for any other column set or type, or for a repeated (variant, date).
  - It re-applies `Run.add_daily`'s row rules (`ledger._daily_table`), so a daily file written some other way can't carry what the writer refuses: `sum_return_pct` finite, counts ≥ 0, `n_wins ≤ n_trades`, and a row with no trades has a return of 0. A breach raises `DailyFileInvalid`.
  - It returns each variant's `Day`s, ascending by date.
- **Observations** for a variant are its days with `n_trades > 0`, in date order. Each has a return of `sum_return_pct / n_trades`, and is a hit when that return is ≥ `hit_threshold_pct − 1e-9` (Global Constraints, float ties).
- **`evaluate`** checks first that `thresholds` has exactly `RULES[rule].keys`. A missing key **or an extra one** raises `LedgerError` naming both lists (the PAC failure the spec cites). The rules:

| Rule                | Keys                                     | n               | p (one-sided)                                                         | `numbers`                                                                                              |
| ------------------- | ---------------------------------------- | --------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `rate_above`        | `min_rate`, `min_n`                      | observations    | `scipy.stats.binomtest(k, n, min_rate, alternative="greater").pvalue` | `k`, `n`, `rate`, `wilson_low`, `wilson_high` (`proportion_confint(k, n, 0.05, "wilson")`), `min_rate` |
| `mean_return_above` | `min_mean`, `min_n`, `block_days`        | observations    | block bootstrap of the returns against `min_mean`                     | `n`, `mean`, `min_mean`, `block_days`, `resamples`, `scale`, `seed`                                    |
| `beats_rival`       | `rival`, `margin`, `min_n`, `block_days` | paired sessions | block bootstrap of `variant − rival` differences against `margin`     | `n`, `mean_difference`, `margin`, `rival`, `block_days`, `resamples`, `scale`, `seed`                  |

- **n = 0** gives `p_value = 1.0`, and `rate`, `wilson_low`, `wilson_high`, `mean` and `mean_difference` are `None`, so `numbers` stays JSON-ready. `enough_n` is `n >= min_n`.
- **The block floor.** A bootstrap rule needs `n ≥ 2 × block_days`. Below that it gives `p_value = 1.0`, `enough_n = False` and `numbers["too_few_for_blocks"] = True`, and draws nothing: `numbers["resamples"]` is 0 and `numbers["scale"]` is `None`. Why: with one block as long as the series, every resample is a rotation of the whole series, so every resample mean equals `null_mean` exactly and p is 1/10001 for any mean above it. `ml/src/spread_regime/report_rules.py` sets the same floor (`MIN_DAYS = 10` with `BLOCK_DAYS = 5`). Task 3's `check_policy` also requires `min_n ≥ 2 × block_days`. This is a methodology call for read A.
- **Pairing for `beats_rival`** (plan decision P1): a session counts when either variant traded. A side with no trades that session scores 0.0%.
- The `rival` must be a variant present in `days`, else `LedgerError`.
- **The block bootstrap** is the circular moving-block form, pinned exactly so a test can reproduce it. `null_mean` is `min_mean`, or `margin` for `beats_rival`:
  1. Take `x` = the observations in date order, `n = len(x)` (at least `2 × block_days`, by the floor), `b = block_days`, `k = ceil(n / b)`, and `shifted = x − x.mean() + null_mean`.
  2. Seed `rng = numpy.random.default_rng(seed)`, a fresh one for each `evaluate` call, so results don't depend on the order variants are evaluated in.
  3. Draw `starts = rng.integers(0, n, size=(B, k))` with `B = BOOTSTRAP_RESAMPLES`.
  4. Each start `s` gives the block `shifted[(s + j) mod n]` for `j = 0 … b − 1`. A resample is its k blocks, concatenated in draw order and cut to n.
  5. **Scale correction (plan decision P9, owner, 2026-12-28).** Each resample mean becomes `null_mean + (resample_mean − null_mean) × sqrt(n / (n − b))`, and `numbers` records the factor as `scale`. Why: the circular block bootstrap's variance of the mean averages about `(1 − b/n)` of the true one, so uncorrected, a no-edge series passed at p ≤ 0.05 about 12% of the time at n = 2b, 10% at 3b and 6% at 6b (implementer probe, 300 made-up i.i.d. series per size, 2026-12-28). The floor keeps `n − b ≥ b`, so the factor is at most √2.
  6. `p = (1 + count(scaled_resample_mean >= x.mean() − 1e-12)) / (B + 1)`.
  - **Why circular, a methodology call for read A.** Every value of `shifted` is equally likely to be drawn, so the resample mean is centred exactly on `null_mean`. With blocks that may not wrap, values near the ends are drawn less often. The resample mean then drifts off the null by an amount that depends on the series, so p can come out too small or too large. On one made-up 40-day series with b = 10, the non-wrapping resample means averaged 0.14 against a null of 0, and p was 0.80 against 0.49 circular (`ml/.venv`, 2026-12-27). `ml/src/spread_regime/report_stats.py` (`block_resamples`) already uses the circular form.
- **`survivors(results, correction)`:**
  - `none` (only for one candidate): p ≤ `HISTORICAL_ALPHA`.
  - `bonferroni`: p ≤ 0.05 / m.
  - `bh`: `statsmodels.stats.multitest.multipletests(p, alpha=q, method="fdr_bh")` rejections. A `bh` with `q=None` uses `BH_DEFAULT_Q`.
  - m = `len(results)`. A result with `enough_n` False is in m, enters the correction with p = 1.0 (and `adjusted_p` shows 1.0 for it), and never survives. Why, a methodology call for read A: under BH a thin variant's small p would lower the bar for the others. With p = [0.001 (thin), 0.002 (thin), 0.09] at q 0.10, BH passes all three, so the 0.09 candidate survives. With the thin two at 1.0, nothing does. Ten hits in ten against 0.5 gives p ≈ 0.001, so a thin variant's p is easily that small.
  - An empty `results` gives an empty set (and `adjusted_p` an empty dict), without calling `multipletests`.
  - `adjusted_p` gives the corrected value per candidate, which is what the report's variant table shows: `multipletests`'s `pvals_corrected` for `bh`, `min(1, p × m)` for `bonferroni`, and p itself for `none`.
- **`historical_verdict`:**
  - `holdout_sessions=None` means the plan has no holdout, and gives `n/a`. An empty list means a holdout with no trading session in it, and raises `DailyIncomplete("the holdout holds no trading session")`. So a plan can't escape the holdout rule with a weekend holdout.
  - Every holdout session needs a `Day` for every name in `candidates` and `rivals`, else `DailyIncomplete` naming the variant and the first missing date. Rows outside the holdout are ignored.
  - A `days` key in neither list raises `DailyIncomplete` ("which is neither a candidate nor a rival"; as built, Ruling R2).
  - An empty `candidates` (with a non-empty holdout) raises `DailyIncomplete("no candidate variant")`: a run that recorded only rivals has nothing to judge.
  - Rivals are evaluated only through `beats_rival` and are never in m.
  - The label is `pass` when the survivors are non-empty, else `fail`. With `seen`, it becomes `capped-pass` or `capped-fail`.
- **Builder call, the uncorrected level.** `HISTORICAL_ALPHA = 0.05` one-sided is the level for a single-candidate plan, and Bonferroni's 0.05. The spec names q for BH only (plan decision P2).

- [ ] **Step 1: Write the failing tests.** Values from `ml/.venv` (scipy 1.17.1, statsmodels 0.14.6) on 2026-12-27:
  - `test_rate_above_matches_the_exact_binomial`: 40 observation days, 29 hits, `min_rate` 0.5 gives `p_value == approx(0.003213, abs=1e-6)` and Wilson `(approx(0.57165, abs=1e-5), approx(0.83892, abs=1e-5))`. 30 hits of 40 at `min_rate` 0.6 gives `approx(0.035222, abs=1e-6)`.
  - `test_a_day_exactly_at_the_threshold_is_a_hit`: a day return of exactly 0.0 under threshold 0.0 counts as a hit, and −0.0001 does not. Under threshold 10.0, one trade with `sum_return_pct = (0.11 − 0.10) / 0.10 * 100` (9.999999999999995 in floats) is a hit, and 9.99 is not.
  - `test_days_without_trades_are_not_observations`: 40 trading days plus 10 days with `n_trades = 0` give `n == 40`.
  - `test_no_observations_gives_p_one`: `p_value == 1.0`, `enough_n is False`, and `json.dumps(result.numbers, allow_nan=False)` succeeds.
  - `test_too_few_observations_for_the_blocks_never_pass`: 40 observations with mean +0.5 and `block_days` 20 compute a p; with `block_days` 21 and 40 the result is `p_value == 1.0`, `enough_n is False`, `too_few_for_blocks` set. Five returns `[1, -30, 25, -10, 15]` with `block_days` 5 against `min_mean` 0 never survive.
  - `test_threshold_keys_must_match_exactly`: one missing key and one extra key each raise, and the message names both lists.
  - `test_the_bootstrap_is_pinned`: a naive reference loop in the test, using the same draw (`rng.integers(0, n, size=(B, k))`, indices `(s + j) % n`) with n = 12, b = 5 and B = 200 (monkeypatched `BOOTSTRAP_RESAMPLES`), gives the identical p. b = 5 does not divide 12, so the cut to n is exercised, and blocks starting near the end wrap.
  - `test_bootstrap_extremes`: every return +5 against `min_mean` 0 gives `p == 1/10001`. Every return 0.1 against `min_mean` 0.1 gives `p == 1.0`: float noise in the resample means stays inside the 1e-12 tolerance.
  - `test_bootstrap_is_deterministic_and_order_free`: the same seed gives the same p, and evaluating variants in reverse order changes no p.
  - `test_beats_rival_pairs_sessions_either_side_traded`: a candidate that skips the rival's two losing days wins on those days by scoring 0. `n` counts every session where either side traded.
  - `test_survivors_bh_and_bonferroni`: p values `[0.001, 0.02, 0.03, 0.2]` give BH at q 0.10 → the first three, with `adjusted_p` `[0.004, 0.04, 0.04, 0.2]`; Bonferroni → only 0.001, with adjusted `[0.004, 0.08, 0.12, 0.8]`. `[0.04, 0.06]` under BH 0.10 → both, adjusted `[0.06, 0.06]`.
  - `test_a_candidate_below_min_n_counts_in_m_but_never_survives`.
  - `test_a_missing_holdout_session_is_an_error_not_a_skip` (Review Focus 1).
  - `test_an_unrecorded_variant_in_the_file_is_an_error`.
  - `test_no_holdout_is_na_and_seen_caps_the_label`: `holdout_sessions=None` gives `n/a`; `capped-pass`; `capped-fail`.
  - `test_a_holdout_with_no_session_is_an_error`: `holdout_sessions=[]` raises `DailyIncomplete`.
  - `test_rivals_are_not_in_m`.
  - `test_thin_variants_enter_the_correction_at_p_1`: the example above gives no survivors and `adjusted_p` 1.0 for the two thin results; the same three p values at full n give all three under BH.
  - `test_no_candidates_is_an_error_and_empty_results_have_no_survivors`: `historical_verdict` with only rivals raises `DailyIncomplete`; `survivors([], bh)` is empty and `adjusted_p([], bh) == {}`.
  - `test_read_daily_round_trips_the_ledger_writer`: `ledger._daily_parquet` output reads back. A float `n_trades` column, an extra column, a repeated (variant, date), a NaN return, `n_wins > n_trades`, a negative count and a no-trade row with a nonzero return each raise `DailyFileInvalid`.
- [ ] **Step 2:** Run the tests. Expected: FAIL (`research_ledger.verdict` does not exist).
- [ ] **Step 3:** Implement `verdict.py` to the shared interfaces. numpy at the top is fine, because the image never imports this module. Import scipy and statsmodels inside the functions.
- [ ] **Step 4:** Run the tests. Expected: PASS in under 10 s. Then `make review` and `npm run review`.
- [ ] **Step 5:** Commit `feat(research-ledger): Compute verdicts from the daily file`.

### Task 2: One record reader, and the study report (Phase 3, part 2)

**Files:**

- Create `ml/src/research_ledger/records.py`, `ml/src/research_ledger/report.py` and `ml/tests/test_research_ledger_report.py`.
- Modify `ml/src/research_ledger/cli.py` and `ml/src/research_ledger/README.md`.

**Behaviour:**

- **`records.list_runs` and `records.read_run` replace `cli._seen_runs` and `cli._read_record` for every caller.** The split keeps `list`'s order of work: one listing pass that reads no body, then each run's bodies read as that run is printed.
  - `list_runs` classifies keys with today's rules: `cli._run_parts`, `cli._helpers_own` and `cli._Seen` move into `records` (`_Seen` becomes `RunKeys`). It makes `list` calls only.
  - `read_run` reads one run's `start.json` and `finish.json` through `store.LedgerStore.get` (sha256-checked). A failed integrity check, JSON that won't parse or a non-dict marks that record `unreadable`. `LedgerUnavailable` propagates. With `read_notes=True` it also reads each note.
  - `run_status` holds `list`'s current rules: the finish's status word; with no finish, `running` until `constants.ABANDONED_AFTER`, then `abandoned`; `unreadable` when the field cannot be read.
- **`list` becomes a consumer.** Its stdout, stderr and exit codes stay byte-identical, and so does its order of reads. The existing `test_research_ledger_cli.py` cases are the proof, and none of them is edited. Two of them pin the order: `test_list_reads_each_run_as_it_prints_never_every_body_first` and `test_list_exits_2_when_a_record_cannot_be_read_after_earlier_runs_printed`.
- **`report` reads the same way:** it lists once, then reads, renders and drops one run at a time, so memory holds one run's bodies plus the summary counts. The summary needs every run, so `report` builds the per-run sections into a list of strings and prints the summary above them at the end. A `LedgerUnavailable` part-way prints nothing and exits 2.
- **`report <study>`** prints `report.study_report(...)` to stdout as UTF-8 bytes. Only a character UTF-8 cannot encode, such as a lone surrogate, is written as a backslash escape (`errors="backslashreplace"`).
  - Exit 0; 1 when `problems > 0`; 2 on usage or when the ledger is unavailable.
  - The study must be registered (`registry.require_registered`). A usage error reads nothing, as with `list`.
- **The report text.** The test pins these lines and headings:

```text
# Research ledger report: <study>
Built <YYYY-MM-DD HH:MM> CT from ledger objects only, by checkout <HEAD 12 chars>.

## Summary
- Runs: <n> (exploratory <a>, scheduled <b>, confirmatory <c>); ok <..>, error <..>, interrupted <..>, running <..>, abandoned <..>, unreadable <..>
- Candidates tried: <m> distinct variant names, across the <k> runs that recorded any
- Runs that need a note: <j> (error, interrupted or abandoned, and no note)
- Runs whose lock check failed: <l>
- Objects the helper never writes: <s>

## Candidates tried
| Variant | Runs that tried it | Distinct params | First run | Last run |

## Runs
### Run <i> of <n>: <run_id>
```

- Each run section lists:
  - mode, status, start time (CT) and `lock_verified`;
  - argv, escaped as `list` escapes its command name;
  - git head, with the modified and untracked counts;
  - the declared window, and the observed window (`all history up to the run's start` for `null`);
  - seeds;
  - variants, with the count and then the names;
  - metrics, under the label "display only: no verdict reads these";
  - attachments, with their sizes;
  - the error type and message;
  - every note in full, with its author kind and time.
- **Text from a record can't forge report lines.** Notes, error messages, argv, variant names and params, metric keys and values, attachment names and (Task 6) plan text are all written by whoever held the R2 key. The report is the owner's check before trading, so:
  - every control character except newline, including ESC and carriage return, is printed as `\xNN` (`cli._argv0` already treats a command name holding one as unreadable);
  - multi-line text is printed with every line prefixed by `>` and a space, so a note can't start a line that looks like a heading or a field;
  - a fenced block (Task 6's plan text) uses a fence one backtick longer than the longest run of backticks in its body, at least three.
- A run with an unreadable record still gets its section, with `unreadable` in each field that record feeds.
- Runs are numbered oldest first.
- **This is the interim check the owner asked for on 2026-12-27.** Before any finding is traded, its study's `report` shows every run behind it and how many candidates they tried. The README says so in one paragraph.

- [ ] **Step 1: Write the failing tests** in `test_research_ledger_report.py`. Seed runs with `research_run` and `scheduled_run` against the autouse `ledger_store`, as Plan 1's tests do, with `ledger._git` patched to return fixed values so a seeded run makes no real `git` call.
  - `test_untrusted_text_cannot_forge_report_lines`: a note holding `"\x1b[1A\x1b[2K"` prints as `\x1b[1A\x1b[2K`; a note holding `"\n### Run 4 of 4: x\n- status: ok"` prints each line after a `>` prefix, so no output line starts with `### Run 4`; an error message holding `\r` prints `\x0d`.
  - `test_ledger_unavailable_part_way_prints_nothing`: `fake.fail_next` on the second run's `get_object` gives exit 2 and an empty stdout.
  - `test_the_report_numbers_every_run_oldest_first`: three runs give "Run 1 of 3" through "Run 3 of 3", in `LastModified` order.
  - `test_candidates_are_counted_across_runs`: run A records `v1` and `v2`, and run B records `v2` and `v3`. The summary says "3 distinct variant names, across the 2 runs". The row for `v2` shows 2 runs.
  - `test_runs_that_need_a_note`: an errored run with no note counts; the same run after a `note` does not; an `ok` run never does.
  - `test_a_run_without_a_finish_is_running_then_abandoned`, with `cli._now` patched.
  - `test_an_unreadable_record_is_shown_and_makes_exit_one`: tamper a `finish.json`'s bytes through `fake.seed`. The section says `unreadable`, and `cli.main(["report", slug]) == 1`.
  - `test_a_stray_object_makes_exit_one`, using the stray keys from Plan 1's `list` tests.
  - `test_metrics_are_labelled_display_only`.
  - `test_report_refuses_an_unregistered_study_before_reading`: exit 2, and `fake.calls` is empty.
  - `test_non_ascii_text_prints_as_utf8`: a note holding `é` appears in stdout as the UTF-8 bytes `c3 a9`. A note seeded as the JSON text `"\ud800"` (a lone surrogate) prints as `\ud800`. Both exit 0.
  - `test_the_report_reads_one_run_at_a_time`: with two runs, `fake.calls` shows every `list_objects_v2` before the first `get_object`, and run 1's gets before run 2's.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Move the listing and the record reads into `records.py`, point `list` at them, then write `report.py` and the `report` subcommand.
- [ ] **Step 4:** Run the new tests and the whole of `test_research_ledger_cli.py`, unchanged. Expected: PASS. Then `make review` and `npm run review`.
- [ ] **Step 5:** Commit `feat(research-ledger): Report every run behind a study, from the ledger alone`.
- [ ] **Step 6:** Code review (Strict). Then **owner read A** (Tasks 1–2). On the yes, rebase, re-gate and push in the window.

### Task 3: Plans (Phase 4a)

**Files:**

- Create `ml/src/research_ledger/plan.py`, `ml/plans/README.md`, `ml/plans/_template.yaml` and `ml/tests/test_research_ledger_plan.py`.
- Modify `ml/src/research_ledger/constants.py`.

**Behaviour:**

- **Parsing.** `parse_plan` loads with a `yaml.SafeLoader` subclass that raises `PlanInvalid` on a duplicate mapping key, naming it. `yaml` is imported inside the function.
  - YAML dates become `date`. A YAML timestamp with a time part is refused.
  - A boolean or a number where the schema wants text is refused, naming the field, so `off` is not read as False.
  - **Numbers are plain decimal only.** YAML 1.1 reads `010` as 8, `1:30` as 90, `1_000` as 1000 and `.nan` / `.inf` as floats. The loader checks each int or float scalar's source text: an int must match `-?(0|[1-9][0-9]*)` and a float `-?(0|[1-9][0-9]*)\.[0-9]+([eE][-+][0-9]+)?`, and anything else raises `PlanInvalid` naming the field. The exponent's sign is required because PyYAML's float resolver requires it.
  - **A number written so PyYAML reads it as text is refused too.** An unquoted scalar that resolves to a string but matches `[-+]?[0-9._]*[0-9][0-9._]*([eE][-+]?[0-9]+)?` in full, such as `1.0e5` or `1e5`, raises `PlanInvalid` naming the field. Quoting it makes it text on purpose.
  - **Anchors, aliases, merge keys and tags are refused.** The loader raises `PlanInvalid` on an anchor (`&a`), an alias (`*a`), a merge key (`<<`), or any tag other than the plain resolved ones (str, int, float, bool, null, date, sequence and mapping), so `!!set`, `!!binary`, `!!python/...` and `!!timestamp` written by hand are all refused. Why: an alias lets one edit change several fields unseen, and the hash would still match what the owner signed.
  - An unknown key at any level is refused.
- **Structure and policy are separate.** `parse_plan` applies only the YAML rules above and each field's shape and type. `check_policy` applies every rule that names a list or a floor that may change later: the registry, `PLAN_ID_RE`, the forward floors, `FILL_CHECKS`, `OUTCOMES`' verdict-allowed set, `verdict.RULES` and its keys, `INFRA_MODULES`, and the relationships between fields. `load_plan_file`, which `lock` uses, applies both. `parse_plan_object`, which reads stored plans, applies only `parse_plan`.
  - Why: if a stored plan were re-checked against today's policy, a later rule change could make an old plan unreadable. It would then drop out of every family's m, which makes the threshold looser, not stricter.
  - A change to `parse_plan` must still accept every plan a past `lock` wrote. `test_a_stored_template_object_still_parses` pins that for the template.
- **The hash.** `canonical_plan` turns every `date` into ISO text, then serializes with exactly `ledger._canonical_json`'s options: `sort_keys`, `(",", ":")`, `ensure_ascii=False`, `allow_nan=False`, UTF-8. A test asserts the two give equal bytes on a sample. `plan_sha256` is the sha256 hex of those bytes.
- **The YAML fields,** with the spec's rules ("Plans and the owner's lock"):

| Field                          | Rule                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `study`                        | registered (`registry.require_registered`)                                                                                                                                                                                                                                                                                                  |
| `plan_id`                      | `constants.PLAN_ID_RE`. `load_plan_file` also requires the path `ml/plans/{study}/{plan_id}.yaml` under `constants.REPO_ROOT`.                                                                                                                                                                                                              |
| `supersedes`, `why_superseded` | `supersedes` is a plan id or null; `why_superseded` is non-empty text exactly when `supersedes` is set                                                                                                                                                                                                                                      |
| `related_studies`              | list of slugs matching `STUDY_SLUG_RE` (may be empty)                                                                                                                                                                                                                                                                                       |
| `question`                     | non-empty text                                                                                                                                                                                                                                                                                                                              |
| `hypothesis`                   | `{statement: text, direction: above}`. **Builder call:** every rule tests "above", so only `above` is accepted; a downward hypothesis is restated, for example as a win rate.                                                                                                                                                               |
| `population`                   | `{description: text, code_ref: text}`                                                                                                                                                                                                                                                                                                       |
| `windows.tune`                 | `{start, end}`, start ≤ end                                                                                                                                                                                                                                                                                                                 |
| `windows.holdout`              | `{start, end}` or null. If set: start ≤ end and start > `tune.end`.                                                                                                                                                                                                                                                                         |
| `windows.forward`              | `n_sessions` int ≥ 40, `min_trades` int ≥ 30, `fill_check` a key of `FILL_CHECKS`                                                                                                                                                                                                                                                           |
| `outcome`                      | `{definition, threshold_pct?, exit_policy}`. The definition is a key of `OUTCOMES`; `peak-above-entry` (1) and `peak-multiple` (2) are refused because verdicts accept only (3) and (4). `realized-above` (4) needs `threshold_pct` > 0, and `realized-nonnegative` (3) refuses it. `exit_policy` is non-empty text.                        |
| `variants`                     | `{space: mapping, max_variants: int ≥ 1}`. **Builder call:** `max_variants` counts every variant a run records, rivals included, so it is the number spec gate item 5 compares.                                                                                                                                                             |
| `forward_candidates`           | int, default 1, with 1 ≤ it ≤ `max_variants − len(rivals)`. With a null holdout it must equal `max_variants − len(rivals)`. With `forward_candidates < max_variants − len(rivals)` a holdout is required.                                                                                                                                   |
| `rivals`                       | list of `{variant, tuning_budget: int ≥ 0}`. `budget_asymmetry` is required (non-empty) when any `tuning_budget` differs from `max_variants − len(rivals)`.                                                                                                                                                                                 |
| `seeds`                        | list of ints. Non-empty when the rule's `bootstrap` is true; the verdict uses `seeds[0]`.                                                                                                                                                                                                                                                   |
| `verdict`                      | `{rule: a key of verdict.RULES, thresholds: exactly that rule's keys}`. `beats_rival.rival` must name a listed rival. `min_rate` in (0, 1); `min_n` and `block_days` int ≥ 1, and `min_n ≥ 2 × block_days` for a bootstrap rule (Task 1's block floor).                                                                                     |
| `multiple_comparisons`         | `{method: bh, q?: (0, 1)}` or `{method: bonferroni}`; required when `max_variants − len(rivals) > 1`; absent means `none`                                                                                                                                                                                                                   |
| `params`                       | required mapping, may be empty (plan decision P4). Keys are text. Values are text, plain decimal numbers, `true` / `false` (written exactly so; `yes`, `no`, `on` and `off` are refused), null, or lists and mappings of these. A date must be quoted text. A confirmatory run must pass each of these params with an equal value (Task 8). |
| `unpinned_params`              | list of top-level param names, default empty, no repeats, none of them a key of `params`. A confirmatory run may pass these with any value (Task 8). They show in the lock summary the owner signs.                                                                                                                                         |
| `code`                         | non-empty list of repo-relative posix paths, a folder ending in `/`. A path equal to or under an `INFRA_MODULES` entry is refused, and so is a folder that holds one (such as `ml/src/` or `scripts/`), because it would link every study that uses shared helpers.                                                                         |

- **`OUTCOMES`** holds the four definitions, numbered and worded as the owner's rule names them: peak above entry; peak ≥ N×; realized exit ≥ 0% under a stated policy; realized exit ≥ +N%. `hit_threshold_pct` returns 0.0 for (3) and `threshold_pct` for (4).
- **`FILL_CHECKS`** starts as `{"lottery-fire-outcome-filled": "every lottery_finder_fires row that session has a non-null value in the plan's outcome column"}`. Plan 3's forward mode implements it. A new name is a `plan.py` change, so it is an owner read.
- **`check_lock_windows(plan, lock_day)`** raises `PlanInvalid` unless `tune.end < lock_day`, and unless `holdout.end < lock_day` when there is a holdout. `lock_day` is the America/New_York date of the lock moment.
- **`plan_object` and `parse_plan_object`** use the shape in "Shared interfaces". `parse_plan_object` re-parses `raw_text` with `parse_plan` and raises `PlanInvalid` when:
  - the hash of the parse differs from the stored `plan_sha256`, or from the hash of the stored `plan` field;
  - the record's `study` or `plan_id`, or the parsed plan's, differs from the `study` and `plan_id` its key names;
  - `parse_plan` refuses the text.
- **`_template.yaml`** is a complete, valid plan for the made-up study `example-study`. The test registers it with `monkeypatch.setitem(registry.STUDIES, ...)`. `ml/plans/README.md` explains each field in plain words, with the 14-rules example from the spec's "Why".

- [ ] **Step 1: Write the failing tests:**
  - `test_the_template_is_a_valid_plan`.
  - `test_each_rule_refuses_with_the_field_named`: one parametrized row per table rule above, each asserting the field path in the message.
  - `test_a_duplicate_key_is_refused` and `test_a_yaml_boolean_where_text_is_expected_is_refused` (Review Focus 2).
  - `test_yaml_1_1_number_forms_are_refused`: `min_n: 010`, `min_n: 1:30`, `min_n: 1_000`, `margin: .nan` and `margin: .inf` each raise, naming the field.
  - `test_policy_is_checked_on_load_but_not_on_a_stored_object`: a plan whose `n_sessions` is 39 fails `load_plan_file`, but its plan object (built directly in the test) still parses through `parse_plan_object`.
  - `test_a_stored_template_object_still_parses`.
  - `test_a_plan_object_under_another_key_is_refused`: the template's object read as `study="other-study"` or `plan_id="other-id"` raises.
  - `test_the_hash_ignores_layout_and_tracks_every_value` (Review Focus 3): CRLF, reordered keys and comments give the same hash; changing `min_n` from 40 to 41 or a date by one day gives a different one.
  - `test_canonical_bytes_match_the_ledger_writer`.
  - `test_lock_windows_must_end_before_the_lock_day`: a holdout ending on the lock day is refused; ending the day before is accepted.
  - `test_a_peak_outcome_is_refused` and `test_realized_above_needs_its_threshold`.
  - `test_infra_paths_are_refused_in_code`: `ml/src/utils/__init__.py`, `ml/src/research_ledger/`, `ml/src/` and `scripts/` are refused; `ml/src/spread_regime/` is accepted.
  - `test_anchors_aliases_merge_keys_and_tags_are_refused`: one row each for `&a`, `*a`, `<<: *a`, `!!set`, `!!binary` and `!!python/name:os.system`, each raising `PlanInvalid` (never a PyYAML error or a constructed object).
  - `test_a_number_that_yaml_reads_as_text_is_refused`: `margin: 1.0e5` and `margin: 1e5` raise naming `verdict.thresholds.margin`; `margin: 1.0e+5` parses as 100000.0; `question: "1e5"` stays text.
  - `test_unpinned_params_are_names_outside_params`: a repeated name, a name that is also a `params` key, and a non-text entry each raise; `[data_dir, out_dir]` is accepted.
  - `test_a_bootstrap_rule_needs_twice_the_block_length`: `min_n: 9, block_days: 5` fails `check_policy`; `min_n: 10` passes.
  - `test_params_hold_plain_values_only`: a missing `params` key, `flag: off`, an unquoted date and a `.inf` inside `params` each raise naming the path (e.g. `params.flag`); `{}` and a nested mapping of text, numbers, `true` and null are accepted.
  - `test_a_plan_object_with_a_mismatched_hash_is_refused`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Add the constants from "Shared interfaces", then write `plan.py`, the template and the README.
- [ ] **Step 4:** Run the tests. Expected: PASS. Then `make review` and `npm run review`.
- [ ] **Step 5:** Commit `feat(research-ledger): Define plans and their canonical hash`.

### Task 4: Families and the holdout register (Phase 4b, part 1)

**Files:** Create `ml/src/research_ledger/family.py`, `ml/src/research_ledger/sessions.py`, `ml/tests/test_research_ledger_family.py`.

**Behaviour:**

- **`sessions.trading_days`** loads `nightly/src/calendar_nyse.py` under `constants.REPO_ROOT` by path, with `importlib.util.spec_from_file_location`, `module_from_spec` and `exec_module`. It returns `calendar_nyse.trading_days(start, end)`.
  - **It never registers the module in `sys.modules`.** `scripts/interval_ba_tape_runs.py` (`_load_nightly_module`) registers its copy as `calendar_nyse`, so a second registration from here could collide with it in one process. The file defines no dataclasses, so it runs without a `sys.modules` entry. The loaded module is kept in one private module-level variable keyed by its resolved path, so at most one copy is held.
  - That file is pure stdlib, but its holiday table covers 2025–2028 only. **So no holdout before 2025 or after 2028 can be locked** until that table grows; tune windows are not checked against it. `trading_days` catches its `CalendarExhausted`, which is a plain `Exception`, and raises `CalendarOutOfRange(LedgerError)` naming the date, so `cli.main` exits 1 rather than crashing.
  - One calendar, imported by path, keeps the nightly step (Plan 3, 5b) and the helper on the same rule. In the nightly image the file sits at `/app/src/calendar_nyse.py`, not under `REPO_ROOT`. Nothing in this plan calls `sessions` inside the image; Plan 3's 5b settles the path there.
- **`run_facts(view, now=...)`:**
  - `window` is the finish's `observed_window`. It is `None` when that is null, or when the finish is missing or unreadable (Review Focus 4).
  - `modules` is the finish's `modules` keys, or empty.
  - `plan_id`, `mode`, `plan_sha256` and `head` (`git.head`) come from the start. `clean` is True only when the start's `git.modified` and `git.untracked` are lists whose every path is under `constants.OUTPUT_PATHS`.
  - When the start is unreadable, or was not read (`read_start=False`), those four are `None` and `clean` is False. Such a run is never accountable, so it counts as a look wherever its study or modules put it in a family.
  - `status` is `records.run_status(view, now)`.
  - It returns `None` only when the listing has no start key for the run.
- **Which bodies a scan reads.** A run of a study that has a plan (a stored plan, or the plan `lock` is about to write) is read with its start and finish, because only such a run can be accountable or add confirmatory modules. A run of any other study is read with `read_start=False`: its finish alone gives the window and modules that decide whether it is a look. Its reason line then says `mode not read`.
- **`accountable(run, study, plan_id, locked, locked_at)`** is True only for a confirmatory run of that plan that ran it exactly as locked: `mode == "confirmatory"`, the same study and `plan_id`, `plan_sha256 == locked.plan_sha256`, `head == locked.locked_sha`, `clean`, and `started` (its `start.json` LastModified, set by R2's clock) later than `locked_at` (the plan object's LastModified). With `locked=None` or `locked_at=None` it is False.
  - Why the time: spec gate item 1 needs the lock before the plan's first confirmatory run. The other five fields are JSON that anyone with the R2 key could write before the lock, since the plan's YAML and its likely `locked_sha` are on `origin/main` first. `research_run` refuses to start a run that would fail this (Task 8), so a run that fails it was written some other way.
- **`families`** links two plans when they share a study; when one `supersedes` the other, transitively; when either lists the other's study in `related_studies`; or when they share a code path. Families are the connected components.
  - Code paths are each plan's `code` plus the `modules` of that plan's own confirmatory runs (`mode == "confirmatory"`, and both study and `plan_id` equal to the plan's, since a plan id is unique only within its study), minus every path under `INFRA_MODULES`.
  - Two paths overlap when they are equal, or one is a folder (ending `/`) that holds the other.
- **`threshold`** gives m = the sum of `forward_candidates` over the family's plans, and 0.05 / m.
- **`in_family(run, family)`** is true when the run's study is in `family.studies` or `family.related`, or its modules overlap `family.code`.
  - **Builder call:** the spec does not define when a run belongs to a family. This reading is the conservative one, because it can only add to "seen".
- **`holdout_status`:**
  - It returns `n/a` with no holdout.
  - It returns `seen` when the holdout starts before `epoch`, with the reason "holdout starts <d>, before the ledger epoch <epoch>".
  - It also returns `seen` when any family run, other than this plan's own accountable confirmatory runs, has a window that overlaps the holdout and started before the cut. A `None` window is taken as (−∞, the ET date of `started`). Each such run adds the reason "run `<run_id>` (`<study>`, `<mode>`) read `<start>..<end>`".
    - **The cut** is the start of this plan's first accountable confirmatory run whose status is `ok` and whose finish says `code_check: "passed"`. With none yet, there is no cut and every family run counts. **Builder call:** the spec's cut is the plan's first confirmatory run. This one is never earlier, so it can only add to seen. (Ruling R11, 2026-12-28: an `ok` run whose code check failed or can't be read must not set the cut, or it would skip itself and every later run, though P7 makes it a look.)
    - A confirmatory run that names this `plan_id` but is not accountable counts like any other family run, so it can make the holdout seen. Its window is the plan's, which holds the holdout.
    - The plan's own accountable runs don't count when their finish says `code_check: "passed"`, whatever their status, or when they have no finish at all (`running` or `abandoned`). They ran the locked code, so re-running it gives the same answer and peeking buys nothing. A run with no finish passed Task 8's start check, which refuses a run that has already loaded a module from outside its checkout (plan decision P8).
    - An own run counts as a look when its finish says `failed: ...` or `could not check: ...`, or when its finish can't be read (`code_check == "unreadable"`): nothing shows what code such a run loaded (plan decision P7).
  - Otherwise it returns `unseen`. The reasons list every hit, not just the first.
- **Cost.** `in_family` matches by modules as well as by study, so a family scan reads every run in the ledger: one `list` pass, then one GET per run of a study without a plan and two per run of a study with one. The caller (`report --family`, `report <study>`, `lock`) reads one run, keeps only its `RunFacts`, and drops the bodies before the next.
  - The estimate: the five nightly report scripts write about 25 runs a week (Tue–Sat), so about 1,300 a year, nearly all of studies without a plan. A scan after one year is then about 1,300–1,500 GETs. At 50–100 ms a sequential GET that is one to three minutes. Today, with tens of runs, it takes seconds.
  - These scans run only when the owner runs `lock` or `report`, never in the nightly job, so a slow scan costs waiting time, not a failed run. Plan 3's gate adds a cache of `RunFacts` keyed by run (records are write-once, so a cached fact never goes stale) once a scan passes about 60 s.

- [ ] **Step 1: Write the failing tests:**
  - `test_trading_days_come_from_the_nightly_calendar`: `trading_days(date(2026,12,24), date(2026,12,28))` has no 12-25 and no weekend, and no `sys.modules` key holds the loaded calendar afterwards.
  - `test_a_date_past_the_holiday_table_is_a_ledger_error`: a 2029 date raises `CalendarOutOfRange`, which is a `LedgerError`.
  - `test_families_link_by_study_supersedes_related_and_code`: one row per link.
  - `test_infra_paths_never_link_families`: two studies whose only shared path is `ml/src/utils/__init__.py` stay apart.
  - `test_confirmatory_modules_can_join_families`.
  - `test_threshold_is_bonferroni_over_forward_candidates`: plans with 1, 1 and 3 candidates give `(5, 0.01)`.
  - `test_a_holdout_before_the_epoch_is_seen`.
  - `test_an_exploratory_run_over_the_holdout_makes_it_seen`, with the run's id in the reasons.
  - `test_the_plans_own_confirmatory_runs_do_not_count`: an accountable `ok` run and an accountable `error` run before it.
  - `test_a_run_after_the_first_ok_confirmatory_run_does_not_count`: an exploratory run between an accountable `error` run and the first accountable `ok` run makes the holdout seen; one after the `ok` run does not.
  - `test_an_unaccountable_confirmatory_run_counts_as_a_look`: one row each for a different `plan_sha256`, a different `head`, and a dirty tree.
  - `test_accountable_needs_every_field`: one row per field of `accountable`, `locked=None`, and `locked_at=None`.
  - `test_a_run_without_a_readable_finish_counts_as_all_history` (Review Focus 4).
  - `test_a_run_of_an_unrelated_study_does_not_count`.
  - `test_an_unreadable_start_is_a_look_not_an_error`: a family run whose start is unreadable gives `RunFacts` with `mode=None` and `clean=False`, and it makes an overlapping holdout seen.
  - `test_own_runs_count_as_looks_only_when_their_code_check_did_not_pass`: finished runs whose `code_check` is `failed: ...` or `could not check: ...`, and one whose finish is unreadable, each make the holdout seen. Accountable runs with no finish, 1 hour and 30 hours old, and an `error` run with `passed` do not (P8).
  - `test_a_run_started_before_the_lock_is_not_accountable`: an `ok` confirmatory run whose start LastModified is one second before the plan object's is not accountable, never sets the cut, and makes the holdout seen.
  - `test_infra_modules_never_gain_a_path`.
  - `test_another_studys_plan_id_does_not_join_the_code`: a confirmatory run of study B with plan A's `plan_id` adds nothing to plan A's code paths.
  - `test_a_run_of_a_study_without_a_plan_reads_only_its_finish`: the fake store's `calls` show one GET for that run and two for a run of the plan's study.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement `family.py` and `sessions.py`.
- [ ] **Step 4:** Run the tests. Expected: PASS. Then `make review` and `npm run review`.
- [ ] **Step 5:** Commit `feat(research-ledger): Group plans into families and derive holdout status`.

### Task 5: Signing (Phase 4c, part 1)

**Files:** Create `ml/src/research_ledger/signing.py` and `ml/tests/test_research_ledger_signing.py`.

**Facts this task rests on**, probed 2026-12-27 on the owner's machine:

- Two `ssh-keygen` builds are on PATH: Windows OpenSSH 9.5p2 (System32, first from PowerShell) and Git's OpenSSH 10.5p1 (`usr/bin`, first from Git Bash). Each verifies the other's signatures. Both support `-Y sign`, `-Y verify`, `-Y check-novalidate` and `-Y find-principals`.
- A good verify exits 0 and prints `Good "<namespace>" signature for <principal> with ED25519 key SHA256:<fp>` on stdout.
- A failed verify exits 255 under Git's build. Under the Windows build it exits −1, which Python reports as `4294967295`.
- `-Y sign <file>` writes `<file>.sig`. When that file already exists it **prompts** to overwrite. With stdin at EOF it then exits 0 and leaves the old signature in place.
- `ssh-keygen -lf` refuses an allowed-signers file, whose lines start with a principal. It needs a plain public-key line.

**Behaviour:**

- **`find_ssh_keygen`** returns `shutil.which("ssh-keygen")`, or raises `SigningError` naming the tool. Either build is accepted.
- **`lock_message(study, plan_id, plan_sha256, locked_sha)`** returns `b"research-ledger-lock v1\nstudy=<study>\nplan_id=<plan_id>\nplan_sha256=<64 hex>\nlocked_sha=<40 hex>\n"`. The study must match `constants.STUDY_SLUG_RE` and the id `constants.PLAN_ID_RE`; each hash must be lowercase hex of that length. Anything else raises `SigningError`. Signing the study and id ties a signature to one key, so a valid signature can't be copied onto another plan's object.
- **`allowed_signers_line`** accepts exactly one `ssh-ed25519 <base64> [comment]` line, drops the comment and returns `f'{SIGNER_PRINCIPAL} namespaces="{SIGN_NAMESPACE}" ssh-ed25519 <base64>\n'`. Any other key type or shape raises `SigningError`.
- **`sign`**:
  1. Writes the message to a file inside a fresh `tempfile.TemporaryDirectory()`, so no stale `.sig` can exist.
  2. Runs `[ssh_keygen, "-Y", "sign", "-f", str(key_path), "-n", SIGN_NAMESPACE, message_file]`, with stdin, stdout and stderr **inherited**, so the passphrase prompt reaches the owner's terminal.
  3. Requires exit 0 **and** a `.sig` that exists and starts with `-----BEGIN SSH SIGNATURE-----`. It returns that file's text and raises `SigningError` otherwise.
- **`verify`** writes the signers file and the signature into a fresh temporary folder. It runs `-Y verify -f <signers> -I SIGNER_PRINCIPAL -n SIGN_NAMESPACE -s <sig>` with `input=message` and captured output.
  - It returns True only when `returncode == 0` **and** stdout contains `Good "research-ledger-lock" signature for research-ledger-owner`. Every other result is False, and it never compares against 255.
- **`fingerprint`** takes the `ssh-ed25519 <base64>` part of the allowed-signers line, writes it to a `.pub` file in a fresh temporary folder, runs `ssh-keygen -lf` on that file and returns the `SHA256:` token.

- [ ] **Step 1: Write the failing tests.** A module-scoped fixture makes one passphrase-less ed25519 key in `tmp_path_factory` (`ssh-keygen -t ed25519 -N "" -f <dir>/k -C test`). Signing stays real; no subprocess fake is used, except in the exit-code test.
  - `test_sign_then_verify`.
  - `test_a_tampered_message_fails`.
  - `test_a_key_not_in_the_signers_file_fails`: a second fixture key.
  - `test_a_signers_line_for_another_namespace_fails`.
  - `test_a_nonzero_exit_fails_even_with_good_text`: monkeypatch `signing.subprocess.run` to return `returncode=4294967295` with the Good line on stdout. Expected False.
  - `test_signing_twice_writes_two_fresh_signatures`: two messages signed in turn each verify against their own message only, which shows the second call did not hand back the first `.sig`.
  - `test_fingerprint_matches_ssh_keygen_on_the_pub_file`: `fingerprint(allowed_signers_line(pub))` equals the token `ssh-keygen -lf <fixture>.pub` prints.
  - `test_allowed_signers_line_accepts_ed25519_only`: an `ssh-rsa` line, two lines and an empty string each raise.
  - `test_crlf_signers_file_still_verifies`.
  - `test_lock_message_refuses_bad_hex_and_bad_names`.
  - `test_a_signature_for_another_plan_id_fails`: a signature over one `plan_id`'s message does not verify for the same hashes under another id.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement `signing.py`.
- [ ] **Step 4:** Run the tests. Expected: PASS, with at most 16 `ssh-keygen` calls (a module-scoped signature serves the tests that only verify), in under 10 s. Then `make review` and `npm run review`.
- [ ] **Step 5:** Commit `feat(research-ledger): Sign and verify plan locks with ssh-keygen`.

### Task 6: Plans in the report (Phase 4b, part 2)

**Files:**

- Modify `ml/src/research_ledger/records.py`, `ml/src/research_ledger/report.py`, `ml/src/research_ledger/cli.py`, `ml/src/research_ledger/README.md` and `ml/tests/test_research_ledger_report.py`.

**Behaviour:**

- **`scan_plans`** lists `constants.PLANS_PREFIX`. `plans/{study}/{plan_id}.json`, with a real slug and a `PLAN_ID_RE` id, is a plan. Any other key is a stray; the canary is already hidden by `store.list`.
  - Each plan body is read through `store.get` and parsed as JSON. Its signature is checked first (plan decision P6): `signing.verify` against `SIGNER_KEY`, over `lock_message(<key's study>, <key's id>, record["plan_sha256"], record["locked_sha"])` with `record["signature"]`. No stored signer gives `not checked (no signer stored)`. With a signer stored, a missing or malformed field gives `FAILED`, naming the field, and so does a False.
  - A verified body is then passed to `parse_plan_object(record, study=<key's study>, plan_id=<key's id>)`. A body that fails the read, the JSON parse or `parse_plan_object` gives `locked=None` and `unreadable_reason` naming why. An unverified body is not parsed for counting; the report still prints its `raw_text` when there is one.
- **`study_report`** gains a "Plans" section whenever the study has plans. **`family_report`** (`report --family <study>`) reports every study in the study's families. Both show:
  - each plan's `raw_text` in full, in a fenced block;
  - its lock time (CT, from `LastModified`) and its locked SHA;
  - its signature state: `verified`, `FAILED` (with what failed), or `not checked (no signer stored)`, checked with `signing.verify` against `SIGNER_KEY` over `lock_message(study, plan_id, plan_sha256, locked_sha)`;
  - the family's plans, as "study / plan_id / locked / forward candidates / signature";
  - m and the threshold, as "m = 5, forward p ≤ 0.01";
  - the holdout status, with every reason;
  - the historical verdict, with every `RuleResult` number and each candidate's adjusted p.
- **Only a verified, readable plan counts** (plan decision P6, following spec owner decision 7: "A plan counts only with a valid owner signature"). It alone adds its `forward_candidates` to m, links families, and can have a historical verdict.
  - A plan whose signature is `FAILED` or `not checked` is listed under "Plan objects that do not count", with its key, its state and its text, and adds a problem. It is left out of m and out of every family, so a junk object written with the shared R2 key can neither loosen nor tighten any plan's bar. `lock` refuses to sign while no signer is stored, so a plan object with no signer to check it was written some other way.
  - A verified plan that `parse_plan_object` refuses (say, a later code change no longer reads it) adds a problem, and `lock` refuses every new lock until the code is fixed (Task 7, step 14), because its forward candidates can't be counted.
- **The historical verdict:**
  - It comes from the plan's first accountable (`family.accountable`) confirmatory run with status `ok` and `code_check: "passed"`, by `started`: the same run that sets the holdout cut (Ruling R12, 2026-12-28, following R11). That run's `daily.parquet` is read in three steps:
    1. `store.head` the key. A missing object is a per-plan problem ("daily file missing"), not exit 2: `store.get` would raise `LedgerUnavailable`, which means R2 itself failed.
    2. `store.get` it. A `LedgerIntegrityError` is a per-plan problem too.
    3. Its sha256 must equal the finish's `attachments` entry for `daily.parquet`. A mismatch, or a finish with no such entry, is a per-plan problem. Then `verdict.read_daily`.
    - A `LedgerUnavailable` from any of these still ends the report with exit 2 and prints nothing, as in Task 2.
  - `holdout_sessions` = `sessions.trading_days(holdout.start, holdout.end)`. `candidates` = `plan.candidates(plan, <the run's recorded variant names>)`. The seed is `seeds[0]`, and `seen` is `holdout_status(...).state == "seen"`.
  - It prints "computed by this checkout's verdict.py at `<HEAD>`; the plan locked `<locked_sha>`". When those differ it adds "the gate recomputes at the locked commit". Plan 3's gate is the one that counts.
  - With no accountable `ok` confirmatory run: "no confirmatory run yet".
- **Later accountable confirmatory runs** are listed. One is flagged when its `daily.parquet` sha256 (finish `attachments`) differs from the first's.
- **Confirmatory runs the report can't account for** are listed under their plan, or under "Confirmatory runs with no plan" when their `plan_id` names no plan object. Each line says why: no plan object, a different `plan_sha256`, a `head` other than the locked SHA, a dirty tree, or started before the lock. Such a run never supplies a verdict, and `holdout_status` counts it as a look.
- **Problems.** Each of these adds one to `problems`, so the exit is 1: an unreadable plan; a plan stray; a signature `FAILED` or `not checked`; a confirmatory run the report can't account for; a `DailyFileInvalid`, `DailyIncomplete` or `CalendarOutOfRange` while computing a verdict.

- [ ] **Step 1: Write the failing tests.** Seed plan objects with `fake.seed`, signed with a module-scoped throwaway key and a seeded `SIGNER_KEY`. Confirmatory runs are seeded by hand: `start.json` and `finish.json` bodies with the fields Task 4's `run_facts` reads (`mode`, `plan_id`, `plan_sha256`, `git.head`, `git.modified`, `git.untracked`, `observed_window`, `modules`, `attachments`, `status`), plus a `daily.parquet` written by `ledger._daily_parquet`. `ledger._git` is patched to return a fixed HEAD, so no test runs git. Only `test_the_report_shows_each_plan_in_full_with_its_signature_state` verifies for real; the rest patch `signing.verify`, so the file stays within 12 `ssh-keygen` calls.
  - `test_the_report_shows_each_plan_in_full_with_its_signature_state`: verified; FAILED (another key); not checked. The last two each add a problem.
  - `test_a_plan_whose_signature_fails_is_left_out_of_m`: a FAILED object with 9 forward candidates beside a verified 1-candidate plan of the same study gives `m = 1, forward p ≤ 0.05`, lists the object under "Plan objects that do not count", and gives it no verdict.
  - `test_a_verified_plan_this_code_cannot_read_is_a_problem`.
  - `test_family_report_lists_every_plan_and_the_threshold`.
  - `test_the_historical_verdict_comes_from_the_first_ok_confirmatory_run`: two accountable confirmatory runs whose daily files differ. The first counts and the second is flagged.
  - `test_an_unaccountable_confirmatory_run_is_a_problem_and_never_the_verdict`: an earlier `ok` run with a different `head` is listed with its reason, and the verdict comes from the later accountable run.
  - `test_a_confirmatory_run_with_no_plan_object_is_a_problem`.
  - `test_a_plan_object_under_the_wrong_key_is_unreadable`: an object whose `plan_id` differs from its key's.
  - `test_an_incomplete_daily_file_is_a_problem`.
  - `test_a_missing_or_tampered_daily_file_is_a_problem_not_an_outage`: one row each for a missing object (exit 1, not 2), a body whose sha256 metadata does not match (`LedgerIntegrityError`), and a body whose hash differs from the finish's `attachments` entry. Each names the run.
  - `test_a_plan_stray_is_a_problem`.
  - `test_no_confirmatory_run_yet`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement the changes.
- [ ] **Step 4:** Run the tests. Expected: PASS. Then `make review` and `npm run review`.
- [ ] **Step 5:** Commit `feat(research-ledger): Show plans, families and historical verdicts in the report`.

### Task 7: `init-signer`, `lock` and `checkout` (Phase 4c, part 2)

**Files:**

- Modify `ml/src/research_ledger/cli.py` and `ml/src/research_ledger/README.md`.
- Create `ml/tests/test_research_ledger_lock.py`.

**Behaviour.** `init-signer` and `lock` refuse with exit 2 when `CLAUDECODE=1`, before they read anything. This is a tripwire only; Task 9's hook is the second layer. `checkout` writes nothing to the ledger and signs nothing, so a Claude session may run it, as Task 9's hook allows.

- **`init-signer --key <private key path>`** reads `<key>.pub` and builds `allowed_signers_line`.
  - **It proves the owner holds the key before the permanent write.** It `sign`s `lock_message("signer-probe", "probe", "0"*64, "0"*40)` with `--key`, which asks for the passphrase, and `verify`s the result against the new line. A failure exits 1 and writes nothing.
  - When `SIGNER_KEY` already exists: equal bytes print `already <fingerprint>` and exit 0. Different bytes exit 1 with "a different signer key is already stored (<fingerprint>). It signs every plan and cannot be replaced: tell the owner".
  - Otherwise it does `put_new` and prints `written <fingerprint>`.
- **`lock <plan path> [--key PATH]`** (default `~/.ssh/research_lock`; `--key` for both `lock` and `init-signer` goes through `Path.expanduser()`, because PowerShell does not expand `~` for a native command). It runs in this order and exits 1 on the first check that fails, naming it:
  1. **Pin the commit.** `sha = git rev-parse HEAD`, run once. Every later git command names `sha`, never `HEAD`. Why: the owner runs `lock` in the main folder, which other sessions share, so `HEAD` can move between the ancestry check and the signature.
  2. `load_plan_file`.
  3. **The committed text is the one signed.** `git show <sha>:<repo-relative plan path>` gives the text that is hashed, stored as `raw_text` and signed. Its `plan_sha256` must equal the working file's. Step 7 also requires the working file clean.
  4. **No secret value occurs in the plan.** `redact.find_secret` over that text and over `canonical_plan`'s text, against `redact.secret_values()`, must return None. Otherwise it exits 1 naming the variable, never the value. Why: `put_record` would redact the value inside the stored object, so its text would no longer hash to `plan_sha256`, and the plan would fail its integrity check for good with its `plan_id` used up.
  5. `git fetch origin` (subprocess, 120 s timeout). A failure or timeout exits 1 naming git's message.
  6. `git merge-base --is-ancestor <sha> origin/main`.
  7. The plan file and every `code` path are tracked at `sha` (`git ls-tree -r --name-only <sha> -- <paths>` lists each) and clean (`git status --porcelain -- <paths>` is empty).
  8. `git cat-file -e <sha>:ml/src/research_ledger/forward.py`. This refuses every lock until Plan 3's Phase 5a lands, as the spec requires.
  9. The plan object's key is absent (`head`).
  10. A `supersedes` id names a plan object that exists in the plan's own study, `plans/{study}/{supersedes}.json`. An id found only under another study is refused. (Ruling R9, 2026-12-28: `families` links `supersedes` only within a study.)
  11. `check_lock_windows(plan, <America/New_York date of now>)`.
  12. **The holdout fits the calendar.** With a holdout, `sessions.trading_days(holdout.start, holdout.end)` must not raise `CalendarOutOfRange` and must hold at least the rule's `min_n` sessions. Each session gives at most one observation, so a shorter holdout could never reach `enough_n`.
  13. `SIGNER_KEY` exists.
  14. **Every verified stored plan is readable.** `scan_plans` finds no plan with signature `verified` and `locked=None`; otherwise it exits 1 naming each one. Such a plan's forward candidates can't be counted, so no family's m can be known. Objects whose signature is `FAILED` or `not checked` don't count (P6): step 15 lists them as ignored, and they block nothing.
  15. It prints the family the plan would join (`families` over every verified, readable plan, plus this one), with m and the threshold after adding it, the holdout status (`holdout_status(plan, None, None, ...)`), and the plan's `unpinned_params`.
  16. It asks "Type the plan id to lock it:", which must equal `plan_id`, then "Sign and lock? Type yes:", which must be `yes`. Prompts go through `builtins.input`.
  17. `sign(lock_message(study, plan_id, plan_sha256, sha))`.
  18. **`verify` against the stored signer. A False exits 1 and writes nothing** (Review Focus 5).
  19. **Redaction must not change the object.** `ledger._clean_body(<object>, <key>, redact.secret_values())` must equal `ledger._canonical_json(<object>)`. Step 4 checked the plan text only; this checks every field, the signature, both hashes and the time included. A difference exits 1 naming the field and writes nothing, so the `plan_id` is not used up by an object that could never verify.
  20. `ledger.put_record(... plan_object(..., locked_sha=sha, ...))` at `plans/{study}/{plan_id}.json`. It prints "locked `<study>/<plan_id>` at `<CT time>`" from a `head` of the new object.
  - **Builder call, git commands.** They go through a `cli._git_run(*args, timeout)` helper beside `ledger._git`, because `ledger._git` swallows failures and allows only 10 s.
- **`checkout <study> <plan_id>`:**
  - It reads the plan object, which must exist and pass `parse_plan_object`, and `verify`s its signature. A failure exits 1.
  - Under the **main** checkout's `.worktrees/` (the folder `envfiles` resolves as the main checkout), it runs `git worktree add --detach .worktrees/research.<study>.<plan_id> <locked_sha>`, then `git worktree lock --reason "research plan <study>/<plan_id>: keep while the plan is open"`.
    - The lock keeps it out of `scripts/_lib/prune-worktrees.mjs` (`pruneOne` skips a locked worktree) and out of `git worktree prune`.
    - Without it, a detached worktree at a commit already on `main` is "merged" and gets pruned 24 h later.
    - The dots separate the parts because neither `STUDY_SLUG_RE` nor `PLAN_ID_RE` allows one. With hyphens, `research-a-b-c` could be study `a-b` with plan `c`, or study `a` with plan `b-c`, and a working folder such as `.worktrees/research-ledger-plan2` would read as study `ledger`, plan `plan2`. **Builder call:** the spec names the folder `research-<study>-<plan_id>`; its line is updated to the dotted form in the same commit as this plan.
  - A worktree that already exists at `locked_sha` prints its path and exits 0. At any other SHA it exits 1.
  - **It links no data and no venv.** It prints that `ml/data/` and the venvs live in the main folder (see "After this plan").

- [ ] **Step 1: Write the failing tests.** A module-scoped fixture makes a temporary repository with a bare `origin`, a committed plan for a made-up study, a committed `ml/src/research_ledger/forward.py` stub and a pushed `main`, and one passphrase-less key. Each test registers the study with `monkeypatch.setitem` and patches `constants.REPO_ROOT` to the repository.
  - **Subprocess budget.** Only `test_lock_writes_a_signed_plan_object`, `test_lock_refuses_head_not_on_origin_main` and `test_checkout_creates_a_locked_detached_worktree` run real git. Every other `lock` test patches `cli._git_run` to return canned results. Signing stays real in the `init-signer` tests, `test_lock_writes_a_signed_plan_object` and `test_a_signature_the_stored_signer_rejects_writes_nothing`; the other `lock` tests patch `signing.sign` and `signing.verify`. The file's total stays within the 40 calls in Global Constraints.
  - An autouse fixture runs `monkeypatch.delenv("CLAUDECODE", raising=False)`, because the suite itself runs under Claude Code; the refusal tests set it back with `monkeypatch.setenv`.
  - `test_init_signer_and_lock_refuse_under_claudecode`, and `test_checkout_runs_under_claudecode`.
  - `test_init_signer_writes_once_and_reports_the_fingerprint`; `test_init_signer_refuses_a_different_stored_key`.
  - `test_init_signer_writes_nothing_when_the_key_cannot_sign`: a `.pub` whose private half is another key.
  - `test_lock_writes_a_signed_plan_object`: the object parses, `verify` passes over the four-field message, and `plan_sha256` matches.
  - `test_a_plan_holding_a_secret_value_is_refused_before_signing`: with `redact.secret_values` patched to hold a made-up value that the plan's `question` contains, `lock` exits 1 naming the variable, makes no `_git_run` call other than `rev-parse` and `show`, no `put_object`, and never signs.
  - `test_lock_refuses_while_a_verified_plan_is_unreadable`, and `test_lock_ignores_an_unsigned_plan_object`: a `FAILED` object with 9 candidates in the same study leaves the printed m at 1 and is listed as ignored.
  - `test_lock_refuses_without_forward_py`, `test_lock_refuses_a_dirty_code_path` and `test_lock_refuses_head_not_on_origin_main`. Each writes nothing (`fake.calls` holds no `put_object`).
  - `test_lock_refuses_a_window_that_reaches_the_lock_day`.
  - `test_lock_refuses_a_holdout_the_calendar_cannot_fill`: a holdout in 2024 (`CalendarOutOfRange`; a 2029 one would fail step 11 first), and one with fewer sessions than `min_n`.
  - `test_lock_signs_the_commit_it_pinned_even_if_head_moves`: `_git_run` returns one SHA for `rev-parse` and records every later call; each later call names that SHA, never `HEAD`, and the stored `locked_sha` is it.
  - `test_lock_refuses_an_object_redaction_would_change`: with `redact.secret_values` patched to hold the first 12 characters of the signature, exit 1 naming `signature`, and no `put_object`.
  - `test_lock_exits_1_when_git_fetch_fails`: `_git_run` raises on `fetch`; exit 1 with git's message, nothing signed or written.
  - `test_lock_refuses_a_mistyped_plan_id_and_a_missing_yes`.
  - `test_a_signature_the_stored_signer_rejects_writes_nothing` (Review Focus 5): the stored signer is a different key.
  - `test_a_second_lock_of_the_same_id_is_refused`.
  - `test_checkout_creates_a_locked_detached_worktree`: `git worktree list --porcelain` shows `detached` and `locked` at `.worktrees/research.<study>.<plan_id>`. A repeat exits 0, and a tampered signature exits 1.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement the three subcommands.
- [ ] **Step 4:** Run the tests. Expected: PASS, with at most 40 real `git` or `ssh-keygen` calls, in under 10 s. Then `make review` and `npm run review`.
- [ ] **Step 5:** Commit `feat(research-ledger): Let the owner sign, lock and check out a plan`.

### Task 8: Confirmatory mode (Phase 4c, part 3)

**Files:**

- Modify `ml/src/research_ledger/ledger.py` and `ml/src/research_ledger/README.md`.
- Create `ml/tests/test_research_ledger_confirmatory.py`.

**Behaviour:**

- **`research_run(study, *, params, declared_window, seed, plan: str | None = None)`.** `Mode` gains `"confirmatory"`. With `plan` set, all of the following happen before `start.json`, and any failure raises `LedgerError` and writes nothing:
  - `from research_ledger import plan as plan_module` (and `signing`, `sessions`, `verdict`) happens **inside** this branch (the image boundary).
  - The plan object `plans/{study}/{plan}.json` must exist and pass `parse_plan_object(record, study=study, plan_id=plan)`.
  - Its signature must verify (`signing.verify`) against the stored `SIGNER_KEY`, over `lock_message(study, plan, plan_sha256, locked_sha)`. A missing signer refuses. So a plan object written without the owner's key can never produce a confirmatory run.
  - The checkout's `ml/plans/{study}/{plan}.yaml` must hash to the object's `plan_sha256`.
  - `ledger._git("rev-parse", "HEAD")` must equal `locked_sha`.
  - **No module already loaded comes from outside this checkout and the interpreter's own install** (plan decision P8): `ledger._foreign_modules()` must be empty. It returns the names of the `sys.modules` entries whose `__file__` resolves outside `REPO_ROOT`, `sysconfig.get_paths()`'s `stdlib`, `platstdlib`, `purelib` and `platlib`, and `sys.base_prefix`. The refusal names the modules, never their paths. A study imports its own modules at the top of its script, so this catches the main folder's edited `ml/src` reached through `PYTHONPATH` before the run reads anything. Task 4 relies on it to forgive a run that leaves no finish.
  - The tree must be clean: `_git_state()`'s `modified` and `untracked` must be empty once paths under `constants.OUTPUT_PATHS` are set aside. `"unknown"` refuses.
  - `declared_window` must equal `(tune.start, (holdout or tune).end)`.
  - The seeds must be the plan's: `_seeds(seed) == list(plan.seeds)`, with `None` equal only to an empty `seeds`.
  - The params must be the plan's (plan decision P4). After `_normalise_mapping(params, "params")`:
    - every key of `plan.params` is present, and its value's `_canonical_json` equals the plan's;
    - every other key is listed in `plan.unpinned_params`. Why: studies pass `vars(args)`, which holds machine-specific paths such as `data_dir` and `out_dir`; the plan names those as unpinned rather than pinning a path.
    - Comparing canonical JSON is strict on purpose: `5` and `5.0` differ, so a plan writes each value the way its script passes it. The refusal names the first key that is missing, differs or is unlisted, never a value.
  - With a holdout, `sessions.trading_days(holdout.start, holdout.end)` is computed now, so a `CalendarOutOfRange` refuses before the body runs. The list is kept for the finish check.
  - `store.check_lock(...)` must be True. Exploratory runs warn on a failed lock check; confirmatory runs refuse.
- **`start.json`** gains `plan_id` and `plan_sha256`, and **`finish.json`** gains `code_check`, in confirmatory mode only. The other modes' records are byte-identical to today's.
- **`run.variant`** raises `LedgerError` when it would record more than `max_variants` names in all, or more than `max_variants − len(rivals)` names that are not rivals. Without the second cap, a run that skipped a rival could spend its slot on one more candidate.
- **At finish,** a confirmatory run ends `error` (owner decision 9), and the first-cause rule still holds, when:
  - it has no `add_daily` rows: type `MissingDaily`;
  - any holdout session lacks a row for any variant the run recorded: type `DailyIncomplete` (`verdict.DailyIncomplete`), naming the variant and the first missing date. So a run with a gap can never be the "first `ok` confirmatory run" a verdict reads;
  - a rival the plan lists was never recorded, or no candidate was: type `DailyIncomplete`, naming the rival or saying "no candidate". This holds with or without a holdout, so a `beats_rival` verdict always has its rival's rows;
  - the code it loaded is not the locked code (plan decision P7): type `CodeNotLocked`. `ledger._locked_code_problem(locked_sha) -> str | None` makes two checks, in this order:
    1. Every path in `modules` (`_repo_modules()`) is in the locked commit with the same blob hash: one `git ls-tree <locked_sha> -- <paths>` call through `cli._git_run`, imported inside the confirmatory branch like `plan`. It raises on a failure or timeout, so the check never passes by default. A path missing at `locked_sha`, or a different hash, names the path.
    2. No module was loaded from outside this checkout and the interpreter's own install: `_foreign_modules()` (the start check's rule) is empty again at finish, which also covers modules imported during the run. Otherwise it names the module, never its path. This catches the main folder's `ml/src` reached through `sys.path`, a `.pth` file or `PYTHONPATH`, which `_repo_modules` drops without a word because the file is outside `REPO_ROOT`.
- **The code check runs at finish for every confirmatory run, whether the body returned or raised,** because a study may import modules after `research_run` starts. It runs before `daily.parquet` is uploaded.
  - Its result goes in confirmatory `finish.json` as `code_check`: `"passed"`, `"failed: <what it named>"`, or `"could not check: <exception type>"`. It is kept apart from the first cause, so a run whose body raised first still records whether its code was the locked code. Task 4 excuses an own run from "seen" only on `passed`.
  - **`_finish` catches every exception from the check.** The call sits inside `Run._finish`'s `try`, whose `except` skips `finish.json` and leaves the run abandoned. So the check's caller catches the exception itself, records `could not check: <type>`, and carries on.
  - When the check does not pass, `daily.parquet` is not uploaded, and a run whose body returned ends `error`, type `CodeNotLocked`. When the body raised first, its exception stays the first cause.
- **Child mode** with `plan` set raises `LedgerError`: the nightly parent never runs plans.
- **The README** gains a "Confirmatory runs" section.

- [ ] **Step 1: Write the failing tests.** Seed a plan object and `SIGNER_KEY` with `fake.seed`, signed once by a module-scoped key. Patch `ledger._git` and `constants.REPO_ROOT` (a `tmp_path` holding the plan file, plus a copy of `nightly/src/calendar_nyse.py` at the same relative path, because `sessions` loads it from `REPO_ROOT`). Only `test_a_confirmatory_run_records_its_plan` and `test_refuses_a_plan_whose_signature_fails` verify for real; the rest patch `signing.verify` to return True, so the file stays within 12 `ssh-keygen` calls.
  - `test_a_confirmatory_run_records_its_plan`.
  - `test_refuses_without_a_plan_object`, `test_refuses_a_plan_whose_signature_fails`, `test_refuses_a_plan_file_that_hashes_differently`, `test_refuses_head_other_than_the_locked_sha`, `test_refuses_a_dirty_tree_but_not_output_paths`, `test_refuses_a_window_other_than_the_plans`, `test_refuses_seeds_other_than_the_plans`, `test_refuses_params_other_than_the_plans` (one changed value, one extra key not in `unpinned_params`, one missing planned key, and `5.0` for a planned `5`), `test_refuses_when_the_lock_check_fails`, `test_refuses_when_no_signer_is_stored` and `test_refuses_a_holdout_past_the_calendar` (`CalendarOutOfRange`, a 2024 holdout in a plan object built directly in the test). Each leaves the fake with no new object.
  - `test_unpinned_params_may_take_any_value`: `data_dir` listed in `unpinned_params` passes with two different paths.
  - `test_more_variants_than_max_variants_raises`, and `test_a_skipped_rival_cannot_free_a_candidate_slot`: with `max_variants: 3` and one rival, a third non-rival name raises.
  - `test_a_run_missing_a_rival_or_every_candidate_ends_error`: one row each, with the finish saying `DailyIncomplete` and naming the rival or "no candidate".
  - `test_a_confirmatory_run_without_daily_ends_error_missing_daily`.
  - `test_a_holdout_session_missing_for_one_variant_ends_error_daily_incomplete`: two variants, one missing the holdout's third session. The finish says `DailyIncomplete`, naming that variant and date.
  - `test_exploratory_and_scheduled_records_are_unchanged`: today's field set, with no `plan_id` key.
  - `test_child_mode_refuses_a_plan`.
  - **The code check.** Every other test here patches `ledger._locked_code_problem` to return None and `ledger._foreign_modules` to return `()`, because `REPO_ROOT` is a `tmp_path` and the package itself loads from outside it. `test_refuses_to_start_with_a_module_from_outside_the_checkout` patches `_foreign_modules` to return `("lottery_scoring",)` and asserts the refusal names it and no object is written. These four call the helpers directly, with `REPO_ROOT` left as the real checkout:
    - `test_a_module_changed_since_the_lock_is_named`: `_repo_modules` patched to give one path a blob hash other than the one `cli._git_run`'s canned `ls-tree` gives; the problem names the path.
    - `test_a_module_from_outside_the_checkout_is_named`: a module added to `sys.modules` (`monkeypatch.setitem`) whose `__file__` is under a `tmp_path` folder; `_foreign_modules()` holds its name, and `_locked_code_problem` names the module and not the folder.
    - `test_a_failed_ls_tree_raises`: `cli._git_run` raises on `ls-tree`.
  - `test_a_code_check_that_cannot_run_still_writes_the_finish`: a full confirmatory run with `cli._git_run` raising on `ls-tree` ends `error`, type `CodeNotLocked`, with `code_check` `could not check: ...`, a written `finish.json` and no `daily.parquet`.
  - `test_a_body_that_raises_still_records_the_code_check`: the body raises `ValueError`; the finish's first cause is the `ValueError`, and `code_check` is `passed`.
    - `test_this_process_passes_the_code_check`: with `ls-tree` agreeing, the test process's own modules (pytest, `json`, `pyarrow`, the package) give None.
  - `test_a_failed_code_check_ends_the_run_error_code_not_locked`: `_locked_code_problem` patched to return a reason; the finish says `CodeNotLocked` with `code_check` `failed: <reason>`, and no `daily.parquet` lands.
  - `test_exploratory_runs_skip_the_code_check`: `_locked_code_problem` patched to raise; an exploratory run still ends `ok`.
  - `test_the_image_modules_do_not_import_plan_or_yaml`: in a subprocess, `import research_ledger.ledger` leaves `research_ledger.plan`, `.signing`, `.sessions`, `.verdict`, `.records`, `.family`, `.report` and `yaml` out of `sys.modules`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement the changes.
- [ ] **Step 4:** Run the tests, the whole of `test_research_ledger_run.py` and the nightly suite (`cd nightly && <nightly python> -m pytest -q`). Expected: PASS. Then `make review` and `npm run review`.
- [ ] **Step 5:** Commit `feat(research-ledger): Run a study under a locked plan`.

### Task 9: The lock guard hook (Phase 4d)

**Files:**

- Create `.claude/hooks/research-lock-guard.sh` and `.claude/hooks/tests/research-lock-guard.test.mjs`.
- Modify `.claude/settings.json` and `.claude/README.md` (its hook test list).

**Builder call:** the spec calls this layer local-only. `.gitignore` re-admits `.claude/settings.json` and `.claude/hooks/` (probed 2026-12-27), so it ships tracked, and CI's `hooks` job runs its test.

**Behaviour:**

- **Its shape copies `no-verify-guard.sh`:** read the raw stdin payload, match substrings, print one static deny JSON line, and exit 0. It never exits 2, and silence means allow.
- **It denies a Bash or PowerShell command that invokes:**
  - the lock entry points (`research_ledger lock` or `research_ledger init-signer`, after `-m` or through `research_ledger/__main__.py` or `cli.py`);
  - `ssh-keygen` (or `ssh-keygen.exe`) with `-Y sign` or `-Ysign`.
- **Before matching** it removes quote characters and collapses each run of whitespace to one space, so `python -m research_ledger "lock"` and a double space still match. It also denies a `python -c` whose code names `research_ledger` and has `lock`, `init-signer` or `init_signer` as a whole word.
- **It allows** `-Y verify`, `report`, `list`, `checkout`, a `grep` or `rg` for the word `lock`, and `python -m pytest ml/tests/test_research_ledger_lock.py`. The test pins each, and the quoted, double-spaced and `-c` forms it denies.
- **Registration:** `.claude/settings.json`'s `PreToolUse`, matcher `Bash|PowerShell`, beside `no-verify-guard.sh`, with `timeout: 30` and `onFailure: continue`.
- **The test** follows `no-verify-guard.test.mjs`: a case table, `spawnSync('bash', [hook])`, and the exact reason text. Its header warns that the file holds the literal forbidden forms, so edit it only with Write or Edit.

- [ ] **Step 1:** Write the failing test. Expected: FAIL (no hook).
- [ ] **Step 2:** Write the hook and register it.
- [ ] **Step 3:** Run `node .claude/hooks/tests/research-lock-guard.test.mjs`. Expected: `all N passed`. Then `npm run review`.
- [ ] **Step 4:** Commit `feat(claude): Block a Claude session from locking or signing a research plan`.
- [ ] **Step 5:** Full review of Task 9, and Strict review of Tasks 3–8 as a whole. Then **owner read B** (Tasks 3–9, the hook's diff in full). On the yes, the owner does O4 and O6 from this branch. Then rebase, re-gate and push in the window.

---

## Plan decisions P1–P9 (2026-12-27, P9 2026-12-28)

P1 and P3–P9 were put to the owner, who took the default each time. P2 is a builder call, listed for the owner's read. "Owner decision N" elsewhere in this plan means the spec's numbered decisions.

1. **`beats_rival` on a day only one side traded (P1, owner).** The day counts, and the side with no trades scores 0%. A filter's value is the bad days it skips, and pairing only days both sides traded would score a filter against itself. Rejected: pair only days both traded.
2. **The historical level without a correction (P2, builder call).** One-sided 0.05 for a single-candidate plan, and 0.05 / m for `bonferroni`. The spec names q only for BH.
3. **The signer key: first writer and recovery (P3, owner).** `_signer/allowed_signers` is write-once, and any holder of the shared R2 key could write it first. Mitigations:
   - the owner runs `init-signer` from this branch before the push (O6), while no other checkout has the command;
   - `init-signer` proves the owner holds the passphrase before writing;
   - it refuses a different stored key, naming its fingerprint;
   - the hook blocks a Claude session from running it;
   - the report shows every plan's signature state against the stored key.

   A direct boto3 write by a session stays possible. Plan 3's audit is what detects it.

   **Recovery.** Write-once has no recovery: if the key file or its passphrase is lost, no new plan can ever be locked under this prefix. Decided: keep the spec's write-once signer, and the owner backs up the key file and passphrase offline (O4). Rejected: pinning the public key in git as an owner-read file, which a reviewed commit could rotate but whose protection would rest on review rather than on R2.

4. **Pinning a run's params (P4, owner).** Code frozen at the locked SHA limits what params can change, but a script that reads a parameter from its command line could still be run with a different one. Decided: plans carry a required `params` mapping (Task 3), and confirmatory runs refuse unless their params equal it (Task 8). Rejected: checking code, window and seeds only. **Amended after review 2:** exact equality could never be met, because studies pass `vars(args)`, which holds this machine's `data_dir` and `out_dir`. So a plan also lists `unpinned_params`, names a run may set to any value; every other param must equal the plan's, and the lock summary shows the unpinned list before the owner signs. This narrows how P4 is met; it does not drop it.
5. **Shared outcome and data code (P5, owner).** `scripts/enrich_lottery_outcomes.py` and `scripts/_tape_reader.py` are shared by several studies. Decided: they are not infrastructure. That is the conservative choice: plans that share them join one family and raise each other's m. Rejected: adding them to `INFRA_MODULES`.
6. **Which stored plans count (P6, owner).** Only a plan whose signature verifies against the stored signer counts toward m and links families, as spec owner decision 7 says. A `FAILED` or `not checked` object is listed as a problem and blocks nothing. A verified plan this code can't read blocks every new lock until the code is fixed. Why: the R2 key is shared with the nightly and uw-stream services, so anything holding it could write a fake plan object; counting it would move a family's bar for good. Rejected: counting every object, which an earlier draft of this plan did.
7. **The locked-code check at finish (P7, owner).** A confirmatory run ends `error` (`CodeNotLocked`) unless every repo module it loaded is in the locked commit with the same hash, and no module came from outside its checkout and the interpreter's install (Task 8). Why: a clean checkout at the locked commit does not stop Python loading an edited copy of a module from the main folder. The spec says no rule compares `modules`; this decision adds one, for confirmatory runs only. Rejected: recording `modules` for review only.
8. **A confirmatory run with no finish (P8, owner, 2026-12-27).** A run whose process is killed outright (VS Code restarting while the run is in its terminal, Task Manager, a power cut, or R2 down at the final write) leaves no finish, so its code check never runs. Decided: confirmatory runs also refuse to start when a module already loaded comes from outside the checkout and the interpreter's install (Task 8), and a plan's own accountable run with no finish then does not make its holdout seen (Task 4). The remaining gap is deliberate only: importing outside code midway through a run, then killing it. Rejected: treating a run with no finish as a look, which would burn a plan's holdout for good on an accidental kill; and adding an import guard for the whole run, which closes that gap at the cost of fiddly import-hook code in owner-read files.
9. **The bootstrap's scale (P9, owner, 2026-12-28).** Task 1's implementer measured the block bootstrap passing a no-edge series too often on short series: about 12% at p ≤ 0.05 when n = 2 × `block_days`, 10% at 3×, 6% at 6×. That matches the known shortfall of its variance, about `(1 − b/n)`. Decided: widen each resample's distance from the null by `sqrt(n / (n − b))` (Task 1, step 5), keeping the 2× floor. For independent days it restores the variance on average (the probe after the fix: 3.3% at 2×, 5.3% at 3× and 6×); days that move together keep some shortfall. Rejected: raising the floor to 6× (rules out short holdouts and still leaves about 6%), both, and keeping the uncorrected form.

## After this plan

- **Plan 3** (5a–6c):
  - forward mode (`research_run(..., forward=True)`) and `forward.py`, which `lock` already requires;
  - the nightly `research-forward-check`;
  - the transcript audit, the gate and the rules text.
- **Plan 3 must also settle how a run in a frozen checkout reaches gitignored data** (`ml/data/`, the venvs, the repo-root `.env`). A junction from the worktree into the main folder's `ml/data/` is the obvious route and a known hazard: `git worktree remove` deletes ignored files, so it can empty the main folder's data through the junction (memory `main-folder-ff-hook`). Nothing in this plan creates one.
- **The gate (6b)** recomputes every verdict at the locked commit from the frozen checkout. This plan's report computes with the checkout it runs in, and says so.
- **Plan 3's audit check 3** must exempt this plan's own sources and tests, which name `research-ledger/` and `put_object`, as Plan 1's "After this plan" describes for its own files.
