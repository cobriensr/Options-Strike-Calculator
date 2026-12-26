# Research ledger, Plan 1: the run log — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every run of a wired research study writes a start record, a finish record naming every variant it tried, and its reports to write-once R2 objects that no session can edit or delete, and the helper can attach a daily results file for the plan runs Plan 2 adds.

**Architecture:** A new package `ml/src/research_ledger/`, imported everywhere as top-level `research_ledger`. `store.py` wraps one boto3 client over the `research-ledger/` prefix of the existing private bucket. It writes with `If-None-Match: *` and checks three lock canaries per run. `ledger.py` gives studies a `research_run(...)` context manager and gives the nightly report step a `scheduled_run(...)` parent; nightly subprocesses run in child mode and record nothing. Tests run the real store against an in-memory S3 double that copies R2's lock behaviour.

**Tech Stack:** Python 3.12–3.14 (the local ml venv is 3.14.8, ml CI 3.13, the nightly image 3.12), boto3/botocore, pyarrow 23 (the daily Parquet file), pytest, ruff.

**Spec:** `docs/superpowers/specs/research-integrity-safeguards-2026-12-22.md` (approved 2026-12-22). This plan covers Phases 1a–2d. Plan 2 (Phases 3, 4a–4d) and Plan 3 (5a–6c) come after it and build on what it lands. Builder refinements to the spec's phase table are marked **Builder call** where they appear.

## Global Constraints

- Ledger prefix `research-ledger/` in the bucket named by `R2_BUCKET_FULLTAPE`. Nothing in this plan writes outside it.
- Every write sends `IfNoneMatch="*"` and `Metadata={"sha256": <hex of body>}`. The exception is the canary probes, which are a plain PUT and a plain DELETE by design (spec, "Run records"). Cloudflare's S3 API and conditional-operations pages (read 2026-12-22) say R2 honours `If-None-Match: *` on PutObject: a failed condition returns `412 PreconditionFailed`, and a key protected by a lock rule returns `409 ObjectLockedByBucketPolicy` instead.
- **Fail closed.** If `start.json` cannot be written, `research_run` raises before the study body runs. There is no offline mode, and no flag or variable that skips recording other than the nightly child variable (Task 5), which Plan 3's audit polices.
- **Two internal variables, an R7 exception the owner approved (2026-12-23, plan review 3):** `RESEARCH_LEDGER_PARENT_RUN` and `RESEARCH_LEDGER_CHILD_SUMMARY`.
  - In production only the nightly parent sets them, for its own child process. Tests set them too, inside a subprocess env or with `monkeypatch` (Tasks 5, 7, 14). No operator sets them, and no deploy configures them. Set by hand, the first would make a local run record nothing.
  - Task 5 adds one row for both to the table in `docs/ENVIRONMENT.md`, marked internal; the package README documents both. Neither goes in `env.ts` (the TypeScript app never reads them) or `.env.example` (listing them there invites setting them).
  - The spec's "no new env vars" therefore still holds for configuration.
- Never print, log or record a secret. Error messages name keys, variable names and error codes, never values. Only `envfiles.read_env_files()` reads `.env` and `.env.local`.
- **One import name: `research_ledger`.** `__init__.py` raises `ImportError` when `__name__ != "research_ledger"`.
- Python 3.12 is the floor (the nightly image): no syntax or stdlib API newer than 3.12.
- **No I/O at import.** Importing any module of the package reads no env var or file and opens no client. The nightly CI imports it with `--network none` and no env.
- pandas, polars and pyarrow are imported inside the functions that need them. sklearn, scipy and sqlalchemy are never imported (nightly `test_importing_the_module_pulls_no_ml_stack`, CI step "Import the steps in the image").
- The helper writes its own lines to **stderr**: `research-ledger: run <run_id> started (<study>, <mode>)` and `research-ledger: run <run_id> finished (<status>)`. Stdout belongs to the study; `pin_analysis` has golden-stdout tests.
- Times shown to the owner (the `list` command) are America/Chicago. Records store UTC ISO-8601 ending in `Z`.
- Size caps: `daily.parquet` 20 MiB; other attachments 5 MiB each and 25 MiB per run.
- Attachments come from `docs/tmp/`, `ml/experiments/` and `ml/plots/` of the checkout running the code. A `scheduled_run` instead takes one `attach_root`. Anything else raises.
- Tests never reach R2. The conftest guard already blocks `botocore.client.BaseClient._make_api_call`, and Task 7's autouse fixture gives every test an in-memory ledger.
- **Mock at module boundaries (R3).** Tests patch `research_ledger.store.open_store`, `research_ledger.envfiles.read_env_files`, `research_ledger.constants.ATTACHMENT_ROOTS`, `research_ledger.constants.DAILY_MAX_BYTES`, `research_ledger.store.time.sleep`, `research_ledger.cli._now` and `research_ledger.constants.REPO_ROOT`. The package must therefore look each of these up through its module at call time, e.g. `store.open_store()` and `constants.ATTACHMENT_ROOTS`, never through a `from x import name` binding.
- **Review tiers.** Tasks 1–7 are owner reads (CLAUDE.md "Owner reads"; Task 6 adds the package to that list) and get the **Strict** tier. Tasks 8–15 get the **Full** tier. Their edits inside the package are only new `STUDIES` entries and the `LEDGER_EPOCH` value, which owner decision 11 leaves out of the owner reads. An implementer who finds a task needs any other change there stops and reports it.

## Review Focus

1. **A Windows path whose drive letter differs in case.** The gate runs from uppercase `F:` while VS Code often hands out `f:`. An attachment under `docs/tmp/` must be accepted either way, and a path that escapes through `..` must be refused. Tests in Task 5: `test_attach_accepts_either_drive_letter_case`, `test_attach_refuses_a_path_that_resolves_outside_the_roots`.
2. **A study whose `main()` runs twice in one process,** as many tests do. Nothing from the first run (active run, variants, daily rows) may leak into the second, even when the first raised. Test in Task 4: `test_sequential_runs_share_no_state_even_after_an_error`.
3. **R2 failing after `start.json` was written.**
   - If the study raised, its own exception survives, with a note that the finish is missing.
   - If it didn't, the run raises `LedgerUnavailable`.
   - `list` shows the run as `running`, then `abandoned` after 24 h.

   Tests: `test_a_finish_write_failure_keeps_the_study_exception` (Task 4) and `test_list_shows_running_then_abandoned` (Task 6).

4. **A run started outside the repo root,** such as `cd ml && python src/eda.py`, or in a worktree. Git state, module hashes and attachment roots come from the package's own checkout, never the cwd. Test in Task 4: `test_records_resolve_from_the_package_checkout_not_the_cwd`.
5. **Two secrets where one contains the other, or a secret inside a longer string.** The longest is replaced first, and no partial value is left. Test in Task 3: `test_the_longest_value_is_replaced_first`.

---

## Before you start

- **Branch.** Work in `.worktrees/research-ledger` on branch `feat/research-ledger-run-log`, cut from `origin/main` (`superpowers:using-git-worktrees`). Tasks 1–7 stay there until the owner says yes.
- **Owner read.**
  - The owner reads Tasks 1–7 together after Task 7's review passes, unless they ask to read each phase.
  - The message follows CLAUDE.md "Owner reads". It carries the diff of `ml/src/research_ledger/`, both conftests and `save_section_findings`.
  - Tasks 8–15 depend on Tasks 1–7, so they wait for that yes.
- **Owner actions** (spec, "Data dependencies"):
  - **O1** and **O2** before Tasks 1–7 merge. The owner runs `init` and `verify-lock` from the branch (Task 2, Step 6).
  - **O3** before Task 7 merges.
  - **O5** (new): after Task 11 is pushed and just before Task 12 is, add the seven image files to the Railway `nightly` service's watch paths. Watch paths live in the Railway dashboard, not in the repo (`nightly/README.md`). Claude may make this change through the Railway MCP only with the owner's go.
- **Verify commands.** The worktree has no venvs: they are ignored files, so they live only in the main folder. Every `.venv/Scripts/python` below means the main folder's copy, by absolute path: `F:/dev/strike-calculator/ml/.venv/Scripts/python` or `F:/dev/strike-calculator/nightly/.venv/Scripts/python`. For make, pass `PYTHON=F:/dev/strike-calculator/ml/.venv/Scripts/python`.
  - **ml:** `cd ml && .venv/Scripts/python -m pytest tests/<file> -q` while working. `make review` (ruff fix and format, tests, coverage ≥ 70%) before each commit.
  - **scripts:** from the repo root, `ml/.venv/Scripts/python -m pytest scripts/<file> -q`.
  - **nightly:** `cd nightly && .venv/Scripts/python -m pytest -q`, then `.venv/Scripts/python -m ruff check src/ tests/ conftest.py` and `ruff format --check` on the same paths.
  - **The gate:** `npm run review` before every commit; it decides what it covers.
- **Pushes.**
  - Until O5, no file this plan touches is a nightly watch path, so Tasks 1–11 push any time (`ml/src/utils/__init__.py` is not one either).
  - Once O5 is done, the seven image files are watch paths. From then on, Tasks 12–15 and every later push that changes one of them, `registry.py` included, go in the nightly window: after 15:00 CT and outside 07:15–12:30 UTC.
  - Task 12 merges before Task 14, because Task 14's scripts import the package inside the image.

## File map

| File                                                                                                                         | Task     | Responsibility                                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------- |
| `ml/src/research_ledger/__init__.py`                                                                                         | 1, 4     | The one-import-name guard; re-exports `research_run`, `scheduled_run`, `current_mode`                   |
| `ml/src/research_ledger/constants.py`                                                                                        | 1, 15    | Prefix, canary keys, patterns, caps, roots, the child variable's name; `LEDGER_EPOCH` (Task 15)         |
| `ml/src/research_ledger/envfiles.py`                                                                                         | 1        | Reads the repo-root `.env` and `.env.local` into a dict, and never prints them                          |
| `ml/src/research_ledger/store.py`                                                                                            | 1        | `LedgerStore` over one boto3 client: key checks, put-once, head, get, list, canary probes, `open_store` |
| `ml/src/research_ledger/cli.py`, `__main__.py`                                                                               | 2, 6     | `init`, `verify-lock`, `note`, `list`                                                                   |
| `ml/src/research_ledger/redact.py`                                                                                           | 3        | Secret values from the environment and the env files; recursive redaction; the text scan                |
| `ml/src/research_ledger/ledger.py`                                                                                           | 4, 5, 7  | `Run`, `research_run`, `scheduled_run`, child mode, records, the daily file, attachments                |
| `ml/src/research_ledger/registry.py`                                                                                         | 7–11, 14 | `STUDIES`, `require_registered`, `study_for_entry`                                                      |
| `ml/src/research_ledger/README.md`                                                                                           | 6        | Wiring a study, running the CLI, reading the records                                                    |
| `ml/tests/ledger_fakes.py`                                                                                                   | 1, 7     | `FakeS3`, an in-memory S3 with R2's lock behaviour and failure injection; `make_store`; `runs()`        |
| `ml/tests/test_research_ledger_{store,cli,redact,run,registry}.py`                                                           | 1–7      | Unit tests                                                                                              |
| `ml/conftest.py`, `scripts/conftest.py`, `scripts/test_guard_twins.py`                                                       | 7        | The autouse in-memory ledger fixture, outside the twin guard section, with its own twin check           |
| `ml/tests/test_research_ledger_fixture.py`, `ml/tests/test_study_entrypoints.py`, `ml/tests/capture_pin_goldens.py`          | 7        | The fixture's own tests (7b); the entry-point import probe and the offline pin capture (7e)             |
| `ml/pyproject.toml`                                                                                                          | 7        | Registers the `real_ledger_store` marker                                                                |
| `ml/src/utils/__init__.py`                                                                                                   | 7        | `save_section_findings` writes nothing in the frozen modes                                              |
| `CLAUDE.md`                                                                                                                  | 6        | Owner-reads entry for `ml/src/research_ledger/`                                                         |
| `docs/ARCHITECTURE.md`                                                                                                       | 8        | Re-enable preconditions for `ml-pipeline.yml`                                                           |
| `docs/ENVIRONMENT.md`                                                                                                        | 5        | One row for the two internal child-mode variables                                                       |
| Study files and their tests                                                                                                  | 8–11, 14 | Wiring (each task's table)                                                                              |
| `nightly/Dockerfile`, `nightly/tests/test_image_layout.py`, `.github/workflows/ci.yml`, `nightly/README.md`, `.dockerignore` | 12       | The image sync                                                                                          |
| `nightly/src/research_reports.py`, `nightly/tests/test_research_reports.py`, `nightly/conftest.py`                           | 13       | Parent-written `scheduled` records                                                                      |

**Builder call:** `constants.py` and `envfiles.py` arrive in Task 1 (Phase 1a), not 2a, because the store needs them. `LEDGER_EPOCH` still lands in 2d's last commit (Task 15).

## Shared interfaces

Each task's Interfaces block points here. The names are final; the bodies are the implementer's.

```python
# constants.py
REPO_ROOT: Path                      # Path(__file__).resolve().parents[3]
LEDGER_PREFIX = "research-ledger/"
RUNS_PREFIX = "research-ledger/runs/"
CANARY_KEYS = (
    "research-ledger/_lockcheck/canary.json",
    "research-ledger/plans/_lockcheck.json",
    "research-ledger/runs/_lockcheck.json",
)
STUDY_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
RUN_ID_RE = re.compile(r"^[0-9]{8}T[0-9]{9}Z-[0-9a-f]{8}$")  # 20261222T231500123Z-1a2b3c4d; [0-9], not \d (full-width digits)
VARIANT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:=+-]{0,127}$")
ATTACHMENT_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._=+-]{0,127}$")
DAILY_NAME = "daily.parquet"
DAILY_MAX_BYTES = 20 * 1024 * 1024
ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024
RUN_ATTACHMENTS_MAX_BYTES = 25 * 1024 * 1024
ATTACHMENT_ROOTS: tuple[Path, ...]   # REPO_ROOT / "docs/tmp", "ml/experiments", "ml/plots"
TEXT_SUFFIXES = frozenset({".md", ".txt", ".json", ".csv", ".tsv", ".html", ".yaml", ".yml", ".log"})
ABANDONED_AFTER = timedelta(hours=24)
CANARY_TRIES = 3
CANARY_BACKOFF_SECONDS = (1.0, 2.0)  # the sleeps after try 1 and try 2
PARENT_RUN_ENV = "RESEARCH_LEDGER_PARENT_RUN"
CHILD_SUMMARY_ENV = "RESEARCH_LEDGER_CHILD_SUMMARY"
REDACTION_MIN_LENGTH = 8
SCHEMA_VERSION = 1

# store.py
class LedgerError(Exception): ...
class LedgerUnavailable(LedgerError): ...       # R2 unreachable, credentials missing, a check that could not complete
class LedgerConflict(LedgerError): ...          # the key holds a different body
class LedgerKeyError(LedgerError, ValueError): ...
class LedgerIntegrityError(LedgerError): ...    # a body that does not match its sha256 metadata

@dataclass(frozen=True)
class ObjectInfo:
    key: str
    size: int
    last_modified: datetime                     # tz-aware UTC, as R2 set it
    sha256: str | None                          # None from list(), which returns no metadata

class LedgerStore:
    client: Any                                 # public: the test fixture reads .client
    bucket: str
    def __init__(self, client: Any, bucket: str) -> None: ...
    def put_new(self, key: str, body: bytes, *, content_type: str) -> Literal["written", "already"]: ...
    def head(self, key: str) -> ObjectInfo | None: ...
    def get(self, key: str) -> bytes: ...
    def list(self, prefix: str) -> Iterator[ObjectInfo]: ...
    def probe_overwrite(self, key: str, body: bytes) -> Literal["locked", "unlocked"]: ...
    def probe_delete(self, key: str) -> Literal["locked", "unlocked"]: ...

def canary_body(key: str) -> bytes: ...
def check_lock(store: LedgerStore) -> bool: ...
def make_client(endpoint_url: str, access_key_id: str, secret_access_key: str) -> Any: ...
def open_store() -> LedgerStore: ...

# envfiles.py
def read_env_files() -> list[tuple[str, str]]: ...   # (name, value) pairs, main checkout's files first; dict() of it = this checkout wins

# redact.py
JsonValue = None | bool | int | float | str | list["JsonValue"] | dict[str, "JsonValue"]
ALLOWED_NAMES: frozenset[str]
ALLOWED_PREFIXES: tuple[str, ...]            # tool families: VSCODE_, CLAUDE_CODE_, GITHUB_, RUNNER_, RAILWAY_
SECRET_NAME_WORDS: tuple[str, ...]           # a family name holding one of these stays secret
class SecretInAttachment(LedgerError): ...
def secret_values() -> dict[str, str]: ...      # value -> variable name
def redact(value: JsonValue, secrets: Mapping[str, str]) -> JsonValue: ...
def find_secret(text: str, secrets: Mapping[str, str]) -> str | None: ...   # the variable's NAME

# ledger.py
Mode = Literal["exploratory", "scheduled"]      # Plan 2 adds "confirmatory" and "forward"
DateLike = date | datetime | str
class LedgerWindowError(LedgerError): ...
class AttachmentTooLarge(LedgerError): ...    # over ATTACHMENT_MAX_BYTES or the run's RUN_ATTACHMENTS_MAX_BYTES (Task 5)
class Run:
    run_id: str
    study: str
    mode: Mode
    def observe_dates(self, values: Any) -> None: ...
    def observe_all_history(self) -> None: ...  # an unbounded load; the window records null
    def variant(self, name: str, *, params: Mapping[str, Any] | None = None) -> None: ...
    def add_daily(self, variant: str, frame: Any) -> None: ...
    def metrics(self, values: Mapping[str, Any]) -> None: ...
    def attach(self, path: str | Path) -> None: ...
    def require_attachable_dir(self, path: str | Path) -> None: ...   # raises before a study writes to a folder attach would refuse
    def mark_error(self, error_type: str, message: str) -> None: ...
    def adopt_child_summary(self, path: Path) -> None: ...   # scheduled runs only

@contextmanager
def research_run(study: str, *, params: Mapping[str, Any],
                 declared_window: tuple[DateLike | None, DateLike | None],
                 seed: int | Sequence[int] | None) -> Iterator[Run]: ...
@contextmanager
def scheduled_run(study: str, *, argv: Sequence[str], params: Mapping[str, Any],
                  attach_root: Path,
                  child_environ: Mapping[str, str]) -> Iterator[Run]: ...  # no default: round 2
def current_mode() -> Mode | None: ...

# registry.py
@dataclass(frozen=True)
class Study:
    slug: str
    entry_files: tuple[str, ...]     # repo-relative posix paths
    modules: tuple[str, ...]         # dotted names a `python -m` call could use
    make_targets: tuple[str, ...]    # ml/Makefile targets whose recipe runs an entry file
STUDIES: Mapping[str, Study]
def require_registered(slug: str) -> Study: ...
def study_for_entry(path: str) -> Study | None: ...

# cli.py
def main(argv: Sequence[str] | None = None) -> int: ...
def _now() -> datetime: ...          # tz-aware UTC; `list` reads the clock only through it
```

**Builder call:** `research_run` has no `plan` or `forward` parameter yet. Plan 2 adds them with the modes they select, so this plan ships no parameter that does nothing.

### Record shapes

Records are canonical JSON: `json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)`, encoded as UTF-8. Every string, and every dict key, passes through `redact.redact` first.

```text
start.json  {schema, run_id, study, mode, argv, params, declared_window: {start, end},
             seeds, git: {head, modified, untracked}, python, hostname, claudecode,
             railway_deployment_id, lock_verified, client_time_utc}
finish.json {schema, run_id, study, status, error: {type, message} | null, metrics,
             variants: [{name, params}], observed_window: {start, end} | null,
             modules: {repo-relative path: git blob sha1}, attachments: [{name, size, sha256}],
             client_time_utc}
note        {schema, study, run_id, text, author_kind, claudecode, hostname, client_time_utc}
```

- `status` is `ok`, `error` or `interrupted`.
- Each `git` field is the string `"unknown"` when git cannot answer, as in the image.
- `seeds` is a list, or `null`.
- `railway_deployment_id` comes from `RAILWAY_DEPLOYMENT_ID` (Railway's variables reference, read 2026-12-22), else `null`.

Keys:

- `runs/{study}/{run_id}/start.json`
- `runs/{study}/{run_id}/finish.json`
- `runs/{study}/{run_id}/files/{name}`
- `runs/{study}/{run_id}/notes/{utc_ms}-{token_hex(4)}.json`

Each sits under `LEDGER_PREFIX`.

---

### Task 1: Store, constants, env files and the S3 double (Phase 1a, part 1)

**Files:**

- Create: `ml/src/research_ledger/__init__.py` (the guard only, for now), `constants.py`, `envfiles.py`, `store.py`
- Create: `ml/tests/ledger_fakes.py`, `ml/tests/test_research_ledger_store.py`

**Interfaces:**

- Produces: `constants.*`, `envfiles.read_env_files`, `store.*` (Shared interfaces).
- Produces, in `ml/tests/ledger_fakes.py`, the double every later test uses:

```python
class FakeS3:
    locked_prefixes: tuple[str, ...]          # default ("research-ledger/",)
    objects: dict[str, StoredObject]          # key -> body, content_type, metadata, last_modified
    calls: list[tuple[str, str, dict]]        # (operation, key, kwargs)
    def seed(self, key: str, body: bytes, *, sha256: str | None = None) -> None: ...
    def fail_next(self, operation: str, error: BaseException, times: int = 1,
                  *, key: str | None = None) -> None: ...   # key: an fnmatch pattern; None matches any key
    now: datetime                             # the clock LastModified comes from; tests may set it
    # boto3-shaped: put_object, head_object, get_object, list_objects_v2, delete_object

def make_store(**fake_kwargs) -> tuple[LedgerStore, FakeS3]: ...   # canaries seeded

@pytest.fixture
def ledger_store(monkeypatch) -> LedgerStore: ...   # make_store()[0]; the fake is ledger_store.client.
    # Until Task 7 replaces it, it also patches research_ledger.store.open_store to return that store
    # and research_ledger.envfiles.read_env_files to return [], so no Task 1–6 test reads the real
    # .env.local through secret_values().
```

**FakeS3 behaviour:**

- `put_object` on an existing key under a locked prefix raises a `botocore.exceptions.ClientError`: HTTP 409, code `ObjectLockedByBucketPolicy`. This happens with or without `IfNoneMatch`.
- `IfNoneMatch="*"` on an existing unlocked key raises 412 `PreconditionFailed`.
- `delete_object` on an existing locked key raises a `ClientError`: HTTP 409, code `ObjectLockedByBucketPolicy`, as `put_object` does.
- `head_object` and `get_object` on a missing key raise 404.
- `list_objects_v2` pages at `MaxKeys` (default 1000) with `NextContinuationToken`.
- `now` starts at 2026-12-22T00:00:00Z. Each write stamps `LastModified = now`, then advances `now` by 1 ms.

Test modules for Tasks 1–6 use the fixture with `from ledger_fakes import ledger_store  # noqa: F401`. Task 7 swaps that import for the conftest's autouse fixture.

- [ ] **Step 1: Write the failing tests** in `ml/tests/test_research_ledger_store.py`:
  - `test_put_new_writes_once_with_the_sha256_metadata_and_if_none_match`: returns `"written"`; `fake.objects[k].metadata == {"sha256": hashlib.sha256(b"x").hexdigest()}`; the recorded kwargs carry `IfNoneMatch="*"`.
  - `test_put_new_of_the_same_body_is_already` — parametrize over the 409 path (locked) and the 412 path (`locked_prefixes=()`).
  - `test_put_new_of_a_different_body_raises_conflict` — both paths; the message holds the key and never the body.
  - `test_a_network_error_raises_unavailable_naming_only_the_key` — `fail_next("put_object", EndpointConnectionError(endpoint_url="https://x"))`.
  - `test_keys_with_attachment_name_characters_are_accepted` — `research-ledger/runs/demo-study/<a valid run id>/a=b+c-1.2_x.md` passes the key check. Every segment after the prefix matches `[A-Za-z0-9._=+-]+` and is neither `.` nor `..`; that alphabet holds every name `ATTACHMENT_NAME_RE`, `STUDY_SLUG_RE` and `RUN_ID_RE` allow.
  - `test_probe_delete_reports_locked_only_for_a_locked_key` — a locked key returns `locked`; an unlocked one (`locked_prefixes=()`) returns `unlocked` and is gone.
  - `test_keys_outside_the_prefix_or_with_bad_segments_are_refused` — parametrize `"other/x"`, `"research-ledger/../x"`, `"research-ledger//x"`, `"research-ledger/./x"`, `"research-ledger/a b"`, `"research-ledger/a\\b"`; each raises `LedgerKeyError`, and `fake.calls == []` afterwards.
  - `test_get_verifies_the_sha256_metadata` — a body seeded with the wrong sha raises `LedgerIntegrityError`.
  - `test_head_returns_none_for_a_missing_key_and_the_info_otherwise` — size, UTC-aware `last_modified`, sha256 from metadata.
  - `test_list_pages_and_skips_the_three_canaries` — 1,005 run keys plus the three canaries: all 1,005 come back over two pages, and none of the three keys in `CANARY_KEYS` is among them. `list` skips exactly those three keys, read from `constants.CANARY_KEYS` at call time, and no other key (ruling, Task 6 fix round 1; the first draft skipped every key with a `_`-prefixed segment).
  - `test_list_yields_a_key_with_an_underscore_segment_that_is_not_a_canary` — parametrized over `runs/_x/finish.json`, `runs/demo-study/_tmp/x.json`, `_scratch/x.json`, `runs/_lockcheck.json.bak` and `runs/demo-study/_lockcheck.json`: each comes back from `list`, so `cli list` counts it as an object that belongs to no run. `test_list_reads_the_canary_keys_at_call_time` patches `CANARY_KEYS`.
  - `test_probe_overwrite_is_locked_on_409_with_the_lock_code`, `..._unlocked_when_the_overwrite_succeeds`, `..._unlocked_on_412`.
  - `test_probe_counts_409_with_another_code_as_a_failed_try`.
  - `test_probe_tries_three_times_then_raises_unavailable` — `store.time.sleep` patched; sleeps `[1.0, 2.0]`, three put calls.
  - `test_check_lock_is_true_only_when_all_three_canaries_are_locked` — then `locked_prefixes=("research-ledger/runs/",)` gives `False`.
  - `test_make_client_matches_the_nightly_client` — patch `store.boto3.client` to capture kwargs: `region_name == "auto"`, `verify is True`, `config.signature_version == "s3v4"`, `config.retries == {"mode": "standard", "max_attempts": 5}`.
  - `test_open_store_takes_os_environ_over_the_env_files` and `test_open_store_names_missing_variables_and_never_their_values` (`LedgerUnavailable`); `test_open_store_refuses_a_non_https_endpoint`.
  - `test_open_store_refuses_inside_a_test_run` — with `PYTEST_CURRENT_TEST` set and every `R2_*` variable present, `LedgerUnavailable` is raised and `make_client` is never called.
  - `test_read_env_files_parses_quotes_export_and_comments` — `constants.REPO_ROOT` patched to a tmp dir holding both files; in `dict(...)` of the result, `.env.local` overrides `.env`; missing files give `[]`.
  - `test_read_env_files_adds_the_main_checkouts_files_in_a_worktree` — a tmp repo (`git init`, one empty commit made with `-c user.name=Test -c user.email=test@example.com`, because CI runners have no git identity, as `scripts/test_interval_ba_tape.py` does; then `git worktree add`); both folders hold a `.env.local` with the same name set to different values; with `constants.REPO_ROOT` patched to the worktree, the result holds the main folder's pair, then the worktree's.
  - `test_the_package_refuses_a_second_import_name` — with `ml/` on `sys.path`, `importlib.import_module("src.research_ledger")` raises `ImportError` naming `research_ledger`.
  - `test_importing_the_package_does_no_io_and_loads_no_frames` — a subprocess with no `R2_*` env runs `import research_ledger.store, research_ledger.envfiles`, exits 0, and has none of `pandas`, `polars`, `pyarrow` in `sys.modules`.
- [ ] **Step 2: Run** `cd ml && .venv/Scripts/python -m pytest tests/test_research_ledger_store.py -q`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement.**
  - `LedgerStore` reads the status from `error.response["ResponseMetadata"]["HTTPStatusCode"]` and the code from `error.response["Error"]["Code"]`.
  - `botocore.exceptions.BotoCoreError` becomes `LedgerUnavailable`.
  - `put_new` handles a 409 or 412 with a `head`: an equal sha256 means `"already"`; a present object with a different or missing sha256 is `LedgerConflict`; an absent one is `LedgerUnavailable` (a transient race a retry resolves; ruling in Task 1's review).
  - `probe_delete` returns `locked` when the delete raises 409 `ObjectLockedByBucketPolicy` and `unlocked` when it succeeds; any other error is handled as `probe_overwrite` handles one. A wrong status from real R2 therefore reads as not locked, so `verify-lock` fails closed.
  - `check_lock` probes `CANARY_KEYS` in order with `canary_body(key)`, the canonical JSON of `{"canary": "research-ledger lock check", "key": key}`.
  - `open_store` reads `R2_ENDPOINT_URL`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` and `R2_BUCKET_FULLTAPE`, with `os.environ` taking precedence over `dict(envfiles.read_env_files())`.
  - **`open_store` refuses inside a test run.** When `PYTEST_CURRENT_TEST` is in `os.environ`, it raises `LedgerUnavailable("a test may not open the real ledger store")` before reading any variable or file. pytest sets that variable itself, and subprocesses inherit it. So a test that starts a study in a child process, where the in-process fake doesn't reach, still can't write to the real ledger. This extends the suites' no-database guard to the new client (CLAUDE.md, Testing). Review 3 found two such tests (Task 14). The tests of `open_store` itself delete the variable with `monkeypatch.delenv`.
  - **`read_env_files` reads up to four files, in this order:** the main checkout's `.env` and `.env.local`, then this checkout's (`constants.REPO_ROOT`) `.env` and `.env.local`.
    - The main checkout is the parent of `git rev-parse --path-format=absolute --git-common-dir`, run in `REPO_ROOT`, as `anchor_backfill_extract.resolve_env_file` finds it.
    - It is skipped when `REPO_ROOT/.git` is a directory (`REPO_ROOT` is the main checkout) or absent (the image). When `.git` is a file (a linked worktree) and git fails or answers nothing, `read_env_files` raises `LedgerUnavailable` (ruling, Task 3 fix round 1).
    - Why: worktrees have no `.env` files (`.gitignore`: `.env*`). Without the main folder's, a run from a worktree, the owner's `init` included, finds no R2 credentials, and redaction knows none of the secret values the study itself loads.
  - `envfiles` is stdlib only, because `python-dotenv` is not in `ml/requirements.txt`:
    - every line is read as python-dotenv 1.2.4 reads it: its key grammar, `export`, comments, quote scans and escape decoding;
    - where the text as written differs from dotenv's value, both are yielded, as written first, so `dict(...)` ends on dotenv's value and redaction holds both;
    - a line dotenv can't read, a quoted value that does not close on its line, and a value dotenv would interpolate each raise `LedgerUnavailable`, naming the file and line only (rulings, Task 3 fix rounds 1–3).
  - The store uses its client only from the thread that opened it (r2-storage skill: one client per thread).
- [ ] **Step 4: Run** the same command. Expected: PASS. Then `cd ml && make review`.
- [ ] **Step 5: Commit** `feat(research-ledger): Add the write-once R2 store for the run log`, with the footer `Spec: docs/superpowers/specs/research-integrity-safeguards-2026-12-22.md (Phase 1a)`.

### Task 2: `init` and `verify-lock` (Phase 1a, part 2)

**Files:**

- Create: `ml/src/research_ledger/cli.py`, `ml/src/research_ledger/__main__.py`, `ml/tests/test_research_ledger_cli.py`

**Interfaces:**

- Consumes: `store.open_store`, `store.canary_body`, `LedgerStore.put_new/head/probe_overwrite/probe_delete`.
- Produces: `cli.main(argv: Sequence[str] | None = None) -> int`. It is invoked as `cd ml/src && ../.venv/Scripts/python -m research_ledger <command>` (`../.venv/bin/python` off Windows). Exit codes: 0 ok, 1 a check failed, 2 the ledger was unavailable or the usage was wrong.

**Behaviour:**

- **`init`:** `put_new` writes each canary with `canary_body` and prints `written` or `already` per key. A conflict exits 1 naming the key.
- **`verify-lock`:** for each canary, in order:
  - `head` must find it, else the line reads `missing: run init`;
  - `probe_overwrite` must return `locked`;
  - `probe_delete` must return `locked`.

  It prints one line per check, nine in all: `present` or `missing: run init` for each `head`, and `locked` or `unlocked` for each probe. It exits 0 only when all three canaries are present and all six probes return `locked`. It writes no run record. Every test that makes a probe's put fail patches `research_ledger.store.time.sleep`.

- [ ] **Step 1: Write the failing tests:**
  - `test_init_writes_the_three_canaries_then_reports_already`
  - `test_verify_lock_passes_when_every_overwrite_and_delete_is_refused`
  - `test_verify_lock_fails_naming_each_unlocked_canary` — with `locked_prefixes=("research-ledger/runs/",)`: exit 1, and the output names `_lockcheck/canary.json` and `plans/_lockcheck.json`.
  - `test_verify_lock_reports_a_missing_canary`
  - `test_verify_lock_exits_2_when_r2_is_unreachable`
  - `test_the_module_entry_point_prints_help` — a subprocess running `-m research_ledger --help` from `ml/src` exits 0.
- [ ] **Step 2: Run** `pytest tests/test_research_ledger_cli.py -q`. Expected: FAIL.
- [ ] **Step 3: Implement** with argparse subcommands. Each subcommand returns an int; `__main__.py` is `raise SystemExit(main())`.
- [ ] **Step 4: Run.** Expected: PASS. Then `make review`.
- [ ] **Step 5: Commit** `feat(research-ledger): Add init and verify-lock for the ledger's lock canaries`.
- [ ] **Step 6 (owner, at O1):** after adding the Cloudflare lock rule, the owner runs `init`, then `verify-lock`, from `.worktrees/research-ledger/ml/src` with the main folder's venv: `F:/dev/strike-calculator/ml/.venv/Scripts/python -m research_ledger init` (the worktree has no venv). The R2 credentials come from the main folder's `.env.local` (Task 1). Expected: three `present` lines and six `locked` lines, exit 0. Paste the raw output into the owner-read thread. If `init` fails with any status other than written/already, stop and report.

### Task 3: Redaction (Phase 1b)

**Files:**

- Create: `ml/src/research_ledger/redact.py`, `ml/tests/test_research_ledger_redact.py`

**Interfaces:**

- Consumes: `envfiles.read_env_files`, `constants.REDACTION_MIN_LENGTH`.
- Produces: `redact.*` (Shared interfaces).

**Behaviour:**

- **`secret_values()`:** the union of `os.environ` and every pair `envfiles.read_env_files()` returns, so a value from either checkout's files counts even when the two disagree on a name. Every value of at least 8 characters is secret, whatever its name, except when:
  1. its upper-cased name is **non-secret**: it is in `ALLOWED_NAMES`, or it starts with an `ALLOWED_PREFIXES` entry and contains none of `SECRET_NAME_WORDS`;
  2. a non-secret name holds the same value. This covers the hostname, which `USERDOMAIN_ROAMINGPROFILE` and `COMPUTERNAME` both hold, and `production`, which `RAILWAY_ENVIRONMENT_NAME` holds;
  3. it is the path of an existing file or directory (`os.path.exists`).

  When two secret names share a value, the alphabetically first one names it.

- **`ALLOWED_NAMES`** holds OS, shell and tool-setting names, plus the app names the owner ruled public, `APP_URL` and `SENTRY_ORG` (owner read of Tasks 1–7, 2026-12-23; `PGUSER` and `SIDECAR_URL` stay secret). Adding one is an owner read.

  ```text
  _ PATH PATHEXT PYTHONPATH VIRTUAL_ENV TZ LANG LANGUAGE LC_ALL HOME USERPROFILE USERNAME USER
  LOGNAME COMPUTERNAME HOSTNAME USERDOMAIN USERDOMAIN_ROAMINGPROFILE LOGONSERVER SESSIONNAME PWD
  OLDPWD SHELL SHLVL TERM TERM_PROGRAM COLORTERM OS OSTYPE HOSTTYPE MACHTYPE MSYSTEM COMSPEC
  SYSTEMROOT WINDIR SYSTEMDRIVE HOMEDRIVE HOMEPATH TEMP TMP TMPDIR APPDATA LOCALAPPDATA
  PROGRAMDATA ALLUSERSPROFILE PUBLIC PROGRAMFILES PROGRAMFILES(X86) PROGRAMW6432
  COMMONPROGRAMFILES PSMODULEPATH PROCESSOR_ARCHITECTURE PROCESSOR_IDENTIFIER PROCESSOR_LEVEL
  PROCESSOR_REVISION NUMBER_OF_PROCESSORS CLAUDECODE NODE_ENV VERCEL_ENV PGAPPNAME PGOPTIONS
  MPLBACKEND POLARS_MAX_THREADS APP_URL SENTRY_ORG
  ```

- **`ALLOWED_PREFIXES`** = `VSCODE_`, `CLAUDE_CODE_`, `GITHUB_`, `RUNNER_`, `RAILWAY_`.
- **`SECRET_NAME_WORDS`** = `TOKEN`, `KEY`, `SECRET`, `PASSWORD`, `PASS`, `AUTH`, `CREDENTIAL`, `COOKIE`, `SESSION`, `DSN`, `PRIVATE`.

  So `CLAUDE_CODE_QUESTION_PREVIEW_FORMAT=markdown` and `GITHUB_SHA` are left, while `CLAUDE_CODE_OAUTH_TOKEN` and `GITHUB_TOKEN` stay secret.

**Owner decision 10 (2026-12-22, plan review 2), recorded in the spec.** The spec's rule was "whatever the variable's name, minus a short allowlist". The owner kept these exceptions after review 2 measured them: with them, 160 of 10,193 existing text files under the three roots would still be refused (`PGHOST` 109, `NEON_PROJECT_ID` 27, `SENTRY_PROJECT` 12, `R2_BUCKET_FULLTAPE` 5), none of them a study report. Review 1 of this plan had found the literal rule damaging real records:

- `USERDOMAIN_ROAMINGPROFILE` holds the hostname, so every record's `hostname` was redacted.
- `GITHUB_SHA` holds HEAD, so `git.head` was redacted in CI.
- `CLAUDE_CODE_QUESTION_PREVIEW_FORMAT=markdown` and a `VSCODE_*` variable equal to `undefined` would have refused 557 of 8,974 existing text files under `docs/tmp/` and `ml/experiments/`.
- Railway's `RAILWAY_ENVIRONMENT=production` would fail any nightly report that contains the word "production".

Exceptions 1–3 keep "whatever the name" for every other value. Exception 3 exists because a secret is never the path of something on disk, and every path-valued variable would otherwise mangle `argv` and module paths. A value the rule wrongly calls secret is refused by name (`SecretInAttachment` names the variable), so the owner can add that name.

- **`redact`:** recurses into dict keys and values and into lists (tuples become lists). In each string it replaces every secret value, longest first, with `[redacted:<NAME>]`. Other scalars pass through unchanged.
- **`find_secret`:** returns the name of the first variable whose value occurs in the text, checking longest first, else `None`.

- [ ] **Step 1: Write the failing tests:**
  - `test_a_value_is_redacted_from_every_string_and_key_whatever_its_name` (`REDIS_URL`, `KV_URL`, `RECOVERY_TWILIO_CODE`, from both `os.environ` and the env files)
  - `test_values_shorter_than_eight_characters_are_left`
  - `test_allowlisted_names_are_left`
  - `test_a_name_the_owner_ruled_public_is_left_wherever_it_is_set` — `APP_URL` and `SENTRY_ORG` are left in the environment, in an env file and in lower case; the same value under `DEMO_<name>` is replaced (the control).
  - `test_a_public_app_value_stays_in_a_record_beside_a_redacted_secret` — the URL and the slug stay in a record next to a redacted `DEMO_API_TOKEN`.
  - `test_the_other_names_the_owner_weighed_stay_secret` — `PGUSER` and `SIDECAR_URL` are still redacted.
  - `test_a_value_held_by_a_non_secret_name_is_left` — `DEMO_API_TOKEN` (a secret name) and `COMPUTERNAME` hold the same 12-character value: the value is left. Control in the same test: `DEMO_API_TOKEN` alone, with a value no other name holds, is replaced. Without the control the test would pass with rule 2 missing.
  - `test_family_names_are_left_unless_they_carry_a_secret_word` — `CLAUDE_CODE_QUESTION_PREVIEW_FORMAT` and `GITHUB_SHA` are left; `CLAUDE_CODE_OAUTH_TOKEN`, `GITHUB_TOKEN` and `RAILWAY_PRIVATE_DOMAIN` are redacted.
  - `test_a_value_that_is_an_existing_path_is_left`
  - `test_the_longest_value_is_replaced_first` — `A="abcdefgh12345678"`, `B="abcdefgh"`; `"x abcdefgh12345678 y abcdefgh"` becomes `"x [redacted:A] y [redacted:B]"`.
  - `test_find_secret_names_the_variable_never_the_value`
  - `test_env_file_values_count_when_os_environ_lacks_them`
  - `test_redaction_prints_nothing` (`capsys` is empty)
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS. Then `make review`.
- [ ] **Step 5: Commit** `feat(research-ledger): Redact every environment value from ledger records`.

### Task 4: `research_run`: records, status, windows, variants, metrics (Phase 1c, part 1)

**Files:**

- Create: `ml/src/research_ledger/ledger.py`, `ml/tests/test_research_ledger_run.py`
- Modify: `ml/src/research_ledger/__init__.py` (re-exports)

**Interfaces:**

- Consumes: `store.open_store`, `store.check_lock`, `redact.secret_values`, `redact.redact`, `redact.find_secret`.
- Produces: `research_run`, `Run` including `mark_error` (minus `add_daily`, `attach`, `require_attachable_dir` and `adopt_child_summary`, which Task 5 adds), `current_mode`, `LedgerWindowError`, the start and finish records.

**Behaviour:**

- **Start order:**
  1. Validate the slug (`STUDY_SLUG_RE`), `declared_window` and `params`. Each window end is a date, an ISO string or `None`, with start ≤ end. Params must be JSON-normalisable, by the same rules as `metrics` below.
  2. `secret_values()`, then `store.open_store()`, then `store.check_lock(...)`.
  3. Mint a new `run_id` and put `start.json`.
  4. Print the started line, then yield.

  Any failure before the put raises before the body runs.

- **Lock check false:** the run goes on. `start.json` records `lock_verified: false`, and stderr gets `research-ledger: WARNING the lock check failed: ledger objects can be overwritten (run verify-lock)`.
- **One active run per process.** A nested `research_run` raises `LedgerError("a run is already active: <run_id>")`. A `finally` clears the module-level `_active`.
- **Status:**
  - the body returns: `ok` (or `error` after `mark_error`);
  - `SystemExit` with code 0 or None: `ok`;
  - any other `SystemExit`: `error`, with type `SystemExit` and message `str(code)`;
  - `KeyboardInterrupt`: `interrupted`;
  - any other `BaseException`: `error`, with the type name and the redacted message, at most 2,000 characters.

  The exception re-raises after `finish.json` is written.

- **A finish write that fails:**
  - if the body raised: add the note `research-ledger: finish.json was not written (<ErrorClass>); the run will show as abandoned` with `add_note`, and re-raise the body's exception;
  - if not: raise `LedgerUnavailable`.
- **`observe_dates`:**
  - accepts pandas Series, Index or DatetimeIndex, a polars Series, numpy arrays, and iterables of `date`, `datetime`, ISO strings, `numpy.datetime64` or `pandas.Timestamp`;
  - skips nulls;
  - a tz-aware value becomes its America/New_York date, and a naive one takes `.date()`;
  - widens the observed min and max;
  - a date outside a bounded side of `declared_window` raises `LedgerWindowError`, naming the date and the window.
  - **Before raising, it marks the run as failed** (as `mark_error` does, with type `LedgerWindowError`). A study that catches the exception, such as `lottery_exit_study.run_verify`'s per-date `except Exception`, still ends `error`. The same holds for every exception a `Run` method raises on bad input, whatever its class (`metrics`' `TypeError` included): `variant`, `metrics` and, in Task 5, `add_daily` and `attach`. When a run is already marked failed, a later mark keeps the first type and message, so the record names the root cause. Task 4 owns `mark_error` and its test `test_mark_error_ends_a_clean_run_in_error` (moved from Task 5), plus `test_a_second_mark_error_keeps_the_first_cause`. Each behaviour this task states gets a test, including slug validation, `start <= end` and the params normalisation.
- **`observe_all_history`:** sets a flag that makes `finish.json`'s `observed_window` null, whatever `observe_dates` saw. A study calls it after any load with no date bound.
- **`variant`:**
  - the name matches `VARIANT_RE`, and `find_secret` must find nothing in it;
  - the same name with the same params is a no-op; the same name with different params raises `LedgerError`.
- **`metrics`:** values merge into one dict and are normalised at the call:
  - numpy scalars use `.item()`;
  - non-finite floats become `None`;
  - dates and datetimes become ISO strings;
  - a `Path` becomes its posix string;
  - nested dicts and lists are allowed;
  - anything else raises `TypeError` at the call.
- **`modules`:** every module in `sys.modules` whose `__file__` resolves under `constants.REPO_ROOT`, and not under a `.venv` or `site-packages` folder. Each is keyed by its repo-relative posix path, and the value is its git blob sha1: `sha1(b"blob %d\0" % len(data) + data)`.
- **`git`:**
  - runs `git -C <REPO_ROOT> rev-parse HEAD` and `git -C <REPO_ROOT> status --porcelain=v1 -z --untracked-files=all`, with a 10 s timeout each;
  - lines marked `??` go to `untracked`, and every other line to `modified`;
  - any failure sets that field to `"unknown"`.
- **`run_id`:** UTC now as `%Y%m%dT%H%M%S`, then milliseconds as 3 digits, then `Z-` and `secrets.token_hex(4)`.
- **`argv`:** `sys.argv`.

- [ ] **Step 1: Write the failing tests:**
  - `test_a_run_writes_start_before_the_body_and_finish_after` — inside the body, `start.json` exists and `finish.json` does not; afterwards both do, with the fields from Record shapes.
  - `test_a_start_write_failure_raises_before_the_body_runs` — `fail_next("put_object", ..., key="research-ledger/runs/demo-study/*/start.json")`; the body's flag stays unset and `LedgerUnavailable` is raised.
  - `test_status_follows_how_the_body_ended` — parametrize: return, `ValueError("boom")`, `KeyboardInterrupt()`, `SystemExit(0)`, `SystemExit(None)`, `SystemExit(3)`, `SystemExit("No fires found")`. Expect `ok`, `error`, `interrupted`, `ok`, `ok`, `error`, `error`, and every exception re-raised.
  - `test_the_error_message_is_redacted`
  - `test_a_failed_lock_check_is_recorded_and_warned` — `locked_prefixes=()`: `lock_verified is False`, the warning is on stderr, and the body ran.
  - `test_a_lock_check_that_cannot_complete_refuses_the_run` — `research_ledger.store.time.sleep` patched; three `ClientError` 500s on a canary put raise `LedgerUnavailable`; the body never ran.
  - `test_observe_dates_keeps_min_and_max_across_calls_and_types`. Inputs: a tz-aware `DatetimeIndex` at `2026-03-02T01:00Z`, recorded as `2026-03-01` ET; a polars Series; ISO strings; `date`s.
  - `test_a_date_outside_the_declared_window_ends_the_run_in_error`
  - `test_a_swallowed_window_error_still_ends_the_run_in_error` — the body catches the `LedgerWindowError` and returns normally; finish is `error`, type `LedgerWindowError`.
  - `test_a_run_that_never_observes_records_a_null_window`
  - `test_observe_all_history_nulls_the_window_even_after_observed_dates`
  - `test_variant_repeats_are_no_ops_and_conflicts_raise`
  - `test_metrics_normalise_numpy_nan_and_dates_and_reject_other_types`
  - `test_nested_runs_are_refused`
  - `test_sequential_runs_share_no_state_even_after_an_error` (Review Focus 2)
  - `test_a_finish_write_failure_keeps_the_study_exception` and `test_a_finish_write_failure_without_a_study_error_raises_unavailable` (Review Focus 3)
  - `test_records_resolve_from_the_package_checkout_not_the_cwd` (Review Focus 4) — after `chdir(tmp_path)`, `git.head` equals `git -C <REPO_ROOT> rev-parse HEAD`, and `modules` has the key `ml/src/research_ledger/ledger.py`. It must also pass in CI, where `GITHUB_SHA` equals HEAD; that relies on Task 3's family rule.
  - `test_git_unavailable_records_unknown` — `ledger.subprocess.run` raises `FileNotFoundError`.
  - `test_the_started_and_finished_lines_go_to_stderr_only` — `capsys` stdout is empty.
  - `test_current_mode_is_exploratory_inside_a_run_and_none_outside`
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS. Then `make review`.
- [ ] **Step 5: Commit** `feat(research-ledger): Record a start and a finish for every study run`.

### Task 5: The daily file, attachments, child mode, `scheduled_run` (Phase 1c, part 2)

**Files:**

- Modify: `ml/src/research_ledger/ledger.py`, `ml/tests/test_research_ledger_run.py`, `docs/ENVIRONMENT.md`

**Interfaces:**

- Consumes: Task 4's `Run`, `redact.find_secret`.
- Produces: `Run.add_daily`, `Run.attach`, `Run.require_attachable_dir`, `Run.adopt_child_summary`, `AttachmentTooLarge`, `scheduled_run` (and its re-export from `__init__.py`), child mode under `PARENT_RUN_ENV`.

**Behaviour:**

- **`add_daily(variant, frame)`:**
  - the variant must already be declared with `variant()`;
  - `pyarrow.table(frame)` accepts a pandas frame, a polars frame or a dict of lists (checked 2026-12-22 with pyarrow 23 in the ml venv);
  - the columns are exactly `date`, `n_trades`, `sum_return_pct`, `n_wins`;
  - `date` takes a `date`, a naive `datetime` or an ISO string;
  - `n_trades` and `n_wins` are integers ≥ 0, with `n_wins ≤ n_trades`;
  - `sum_return_pct` is finite;
  - `n_trades == 0` requires `sum_return_pct == 0` and `n_wins == 0`;
  - dates lie inside the declared window;
  - a (variant, date) pair seen before raises.

  Bad input raises `LedgerError` at the call.

- **The daily file at finish:**
  - written when any rows were added, as `daily.parquet`;
  - columns `date` (date32), `variant` (string), `n_trades` (int64), `sum_return_pct` (float64) and `n_wins` (int64), sorted by variant, then date;
  - over `constants.DAILY_MAX_BYTES` it is not uploaded, and the run ends `error` (type `LedgerError`, message `daily file over 20 MiB`).
- **`attach(path)`:**
  - `Path(path).resolve(strict=True)` is contained in a root when `os.path.normcase` of both, compared with `Path.is_relative_to`, says so. The roots are `constants.ATTACHMENT_ROOTS`, or the run's `attach_root` in a scheduled run.
  - It must be a file of at most `ATTACHMENT_MAX_BYTES`, and the run's total must stay within `RUN_ATTACHMENTS_MAX_BYTES`. Either cap raises `AttachmentTooLarge`, so the nightly parent (Task 13) can tell a refused file from an outage.
  - The basename matches `ATTACHMENT_NAME_RE`, is unique within the run, and is not `DAILY_NAME`.
  - The bytes are read at the call.
  - A suffix in `TEXT_SUFFIXES` means the file is decoded as UTF-8 with `errors="replace"` and scanned with `find_secret`. A hit raises `SecretInAttachment` naming the variable.
- **`require_attachable_dir(path)`:** raises `LedgerError("<path> is outside docs/tmp/, ml/experiments/ and ml/plots/: the ledger could not keep this run's reports")` unless the folder resolves inside a root, by the same containment test as `attach`. The folder need not exist yet. It is a no-op in a child.
  - A study that takes its report folder from an argument (`--out-dir`) calls it first thing in the run block, before any read or write (Wiring rule 5).
  - **Builder call:** the spec refuses attachments from anywhere else. Without this check, `credit-spread-regime run --out-dir D:/reports` would write its reports and only then end in `error`, leaving reports the ledger does not hold. Refusing up front keeps every report the study writes inside the ledger.
- **Finish order:**
  1. Upload the attachments with `put_new` under `files/`, `daily.parquet` first.
  2. Write `finish.json` listing them.

  An upload failure ends the run `error` and raises the way a finish failure does (Task 4).

- **`mark_error(error_type, message)`:** the finish status becomes `error` with that type and the redacted message, without any exception.
- **Child mode.** When `PARENT_RUN_ENV` is set, `research_run`:
  - checks the value against `RUN_ID_RE`, raising `LedgerError` on a mismatch;
  - opens no store and writes nothing to R2;
  - when `CHILD_SUMMARY_ENV` names a path, writes there at exit, whatever the status: `{schema, parent_id, observed_window, all_history, variants, metrics, error}` (`parent_id` is the run id the child was given, and the parent refuses a summary that names another run), normalised as in a recorded run, through a temp file and `os.replace`. `error` is `{type, message}` or null: the child's own cause as the finish status takes it, a marked failure first, else the body's exception (a clean body and `SystemExit(0)` give null). A child that catches its own `LedgerError` and exits 0 still tells the parent. Without the variable it writes no file;
  - prints `research-ledger: child of run <id> (<study>), recorded by the parent` to **stderr** (test `test_a_child_announces_itself_on_stderr_only`: stdout stays empty);
  - yields a `Run` whose `observe_dates`, `variant`, `add_daily` and `metrics` validate exactly as in a recorded run, and whose `attach` only checks the file exists, because the parent attaches from its own root.

  `current_mode()` returns `"scheduled"` inside a child.

- **`scheduled_run(...)`:**
  - mode `scheduled`, with `argv` as given;
  - `declared_window` recorded as `{start: null, end: null}`, and `seeds` as `null`;
  - attachments must sit under `attach_root`;
  - everything else as in `research_run`.
- **`adopt_child_summary(path)`** works in a scheduled run only; anywhere else it raises `LedgerError`.
  - A missing file is a no-op, and the window stays null.
  - Otherwise it checks the JSON's shape: ISO dates, variant names matching `VARIANT_RE`, normalised metrics, and an `error` that is null or exactly `{type, message}` as text. It then merges the observed window, the all-history flag, the variants and the metrics into the parent's finish record.
  - A set `error` is passed to `mark_error(type, message)` after the merge, so the first cause wins and the message is redacted at finish like any other.
  - A malformed file calls `mark_error("ChildSummaryInvalid", <the first problem>)`, and the run carries on, so the attachments are still recorded.

  **Builder call:** this replaces the spec's silent child. Without it, a scheduled record's window is always null ("all history"), though outcome-mining reads 90 days and lineage 30. Its variants would be empty too, though outcome-mining scans about 20,000 combinations a night (review 1, finding 8).

- [ ] **Step 1: Write the failing tests:**
  - `test_daily_rows_are_written_once_sorted_with_the_schema` — read back with `pyarrow.parquet.read_table`; check the schema, the sort and the row count.
  - `test_add_daily_accepts_pandas_and_polars_frames`
  - `test_add_daily_rejects_bad_rows` — parametrize: undeclared variant, extra column, missing column, negative trades, wins over trades, NaN return, a return with zero trades, a repeated date, a date outside the window.
  - `test_a_daily_file_over_the_cap_ends_the_run_in_error` (`constants.DAILY_MAX_BYTES` patched to 1 KiB)
  - `test_attach_stores_the_bytes_seen_at_the_call` — the file is rewritten after the call; the stored body is the first version.
  - `test_attach_refuses_a_path_that_resolves_outside_the_roots` — `docs/tmp/../x.md`, an absolute path outside the roots, a missing file.
  - `test_attach_accepts_either_drive_letter_case` — `skipif(os.name != "nt")`; the same file named with its drive letter swapped in case (Review Focus 1).
  - `test_attach_enforces_the_caps_and_unique_names` (parametrized; a cap breach raises `AttachmentTooLarge`)
  - `test_require_attachable_dir_refuses_a_folder_outside_the_roots_and_accepts_one_inside`
  - `test_require_attachable_dir_is_a_no_op_in_a_child`
  - `test_a_text_attachment_holding_a_secret_is_refused_by_variable_name`
  - `test_an_upload_failure_ends_the_run_in_error`
  - `test_child_mode_writes_nothing_and_still_validates` — `fake.calls == []`, and an out-of-window `observe_dates` still raises.
  - `test_child_mode_rejects_a_malformed_parent_run_id`
  - `test_a_child_writes_its_summary_where_the_parent_said_even_on_error`
  - `test_the_parent_adopts_a_child_summary`, `test_a_missing_child_summary_leaves_the_window_null`, `test_a_malformed_child_summary_ends_the_parent_in_error_and_keeps_attachments`
  - `test_adopt_child_summary_outside_a_scheduled_run_raises`
  - `test_scheduled_run_records_the_child_command_and_attaches_from_its_root`
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS. Then `make review`.
- [ ] **Step 5:** Add one row to the table in `docs/ENVIRONMENT.md`: `RESEARCH_LEDGER_PARENT_RUN`, `RESEARCH_LEDGER_CHILD_SUMMARY` | "Internal: set only by nightly's report step for its child; never set by hand" (Global Constraints, owner's R7 exception). Run `npm run review`.
- [ ] **Step 6: Commit** `feat(research-ledger): Attach daily results and reports, and record nightly runs from the parent`.

### Task 6: `note`, `list`, the README and CLAUDE.md (Phase 1c, part 3)

**Files:**

- Modify: `ml/src/research_ledger/cli.py`, `ml/tests/test_research_ledger_cli.py`, `CLAUDE.md`
- Create: `ml/src/research_ledger/README.md`

**Interfaces:**

- Consumes: `LedgerStore.list/get/head/put_new`, `redact.*`.
- Produces: the `note` and `list` subcommands.

**Behaviour:**

- **`note <study> <run_id> --text TEXT --author-kind {owner,claude,other}`:**
  - exits 1 when that run's `start.json` is missing;
  - with `CLAUDECODE=1`, refuses any author kind but `claude`, exiting 2 (a usage error);
  - writes a redacted note under `notes/`.
- **`list [--study SLUG] [--since YYYY-MM-DD]`:**
  - prints one line per run, newest first: run id, study, mode, status, `lock=yes|no`, the start time in CT (from `start.json`'s `LastModified`), the note count, and argv[0]'s basename;
  - the status comes from `finish.json`; with no finish, it is `running` until `ABANDONED_AFTER` after the start by `_now()`, then `abandoned`;
  - `--since` compares against the CT date of the start.
- **README** (`ml/src/research_ledger/README.md`) covers:
  - what the ledger is, linking the spec;
  - wiring a study: the `research_run` block, the window rules, variants, attachments, the registry entry and the test assertion;
  - the CLI invocation;
  - child mode: what `RESEARCH_LEDGER_PARENT_RUN` and `RESEARCH_LEDGER_CHILD_SUMMARY` do, and why a Claude session must never set either;
  - the record shapes.
- **CLAUDE.md "Owner reads":** load the `agents-md` skill first. Change "three kinds" to "four kinds", and add one bullet, "**Research ledger:**", naming `ml/src/research_ledger/` except a new entry in `registry.py`'s `STUDIES` and the value of `LEDGER_EPOCH`. The exception is owner decision 11 (2026-12-22, plan review 2). Any other change to `registry.py` or `constants.py`, such as the `Study` fields or the registry functions, stays an owner read.

- [ ] **Step 1: Write the failing tests:**
  - `test_note_writes_a_redacted_note_for_an_existing_run`
  - `test_note_refuses_an_unknown_run`
  - `test_note_from_a_claude_session_must_say_claude`
  - `test_list_prints_runs_newest_first_in_central_time`
  - `test_list_shows_running_then_abandoned` — write a start with no finish, then patch `cli._now` to 23 h after its `LastModified`, then 25 h (Review Focus 3).
  - `test_list_filters_by_study_and_since`
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement**, then write the README and the CLAUDE.md line.
- [ ] **Step 4: Run.** Expected: PASS. Then `make review` and `npm run review`.
- [ ] **Step 5: Commit** `feat(research-ledger): Add note and list, the README, and the owner-read entry`.

### Task 7: Registry, the findings guard and the conftest fixture (Phase 2a)

**Files:** this ships as five commits, 7a–7e. Each commit writes its own failing tests first, then implements: the Step 1 list below is split by sub-commit.

- **7a:** create `ml/src/research_ledger/registry.py` and `ml/tests/test_research_ledger_registry.py`.
  - Modify `ledger.py` so `research_run`, `scheduled_run` and child mode call `registry.require_registered` first, before `secret_values`, `open_store` and `check_lock`. `check_lock` puts a canary under `runs/`, so a later call would fail `test_an_unregistered_study_is_refused_before_any_write`.
  - Modify `test_research_ledger_run.py` and `test_research_ledger_cli.py`. Each gets a module-level autouse fixture that adds `demo-study` to `registry.STUDIES` with `monkeypatch.setitem`.
- **7b:** modify `ml/conftest.py`, `scripts/conftest.py`, `scripts/test_guard_twins.py`, `ml/tests/ledger_fakes.py`, `ml/pyproject.toml`; create `ml/tests/test_research_ledger_fixture.py` for `test_each_test_starts_with_only_the_canaries` and `test_a_module_scoped_fixture_run_writes_to_the_fallback_store`. Task 1's `ledger_store` stays in `ledger_fakes.py` until 7d: a module that imports it shadows the conftest fixture there, and both give an in-memory store.
- **7c:** modify `ml/src/utils/__init__.py` and the existing test module for `save_section_findings` (find it with `grep -rln save_section_findings ml/tests`).
- **7d:** remove the `from ledger_fakes import ledger_store` lines from the four Task 1–6 test modules and delete Task 1's fixture from `ledger_fakes.py` in the same commit, and add the `real_ledger_store` marker where Task 1's tests need the real functions.
- **7e:** create `ml/tests/test_study_entrypoints.py`; modify `ml/tests/capture_pin_goldens.py`.

**Interfaces:**

- Produces:
  - `registry.*`;
  - the autouse fixture `ledger_store`, which returns the `LedgerStore` (its `.client` is the `FakeS3`);
  - `ledger_fakes.HOLDER`, an object with `current`, `fallback` and `originals`;
  - `ledger_fakes.offline_ledger(extra_roots: Sequence[Path] = ()) -> ContextManager[Holder]`, the patching both the conftest and `capture_pin_goldens.py` use (below);
  - the helper `ledger_fakes.runs(fake, study) -> list[tuple[dict, dict | None]]`, which returns each run's parsed start and finish in `LastModified` order.

**Behaviour:**

- **`STUDIES`** starts empty; each wiring task adds its entries.
  - `require_registered(slug)` raises `LedgerError("study <slug> is not in research_ledger.registry.STUDIES; register it in the commit that wires it")`.
  - `study_for_entry(path)` normalises the path to repo-relative posix and returns the study whose `entry_files` holds it.
- **The registry tests hold for every entry added later:**
  - each slug matches `STUDY_SLUG_RE` and equals its key;
  - each entry file exists;
  - no entry file belongs to two studies;
  - each module name maps to one of its study's entry files (`src.a.b` and `a.b` both map to `ml/src/a/b.py`, `ml/src/a/b/__init__.py` or `ml/src/a/b/__main__.py`);
  - each make target exists in `ml/Makefile`, and its recipe names one of the entry files.
- **`save_section_findings`.** After the reserved-section check:
  - `ledger = sys.modules.get("research_ledger")`;
  - when `ledger is not None and ledger.current_mode() in {"confirmatory", "forward"}`, it prints `  Skipped: ml/findings.json (section: <name>): <mode> runs keep their outputs in the ledger`;
  - it then returns before both the file write and the DB upsert.

  `utils` never imports `research_ledger`. Modules loaded as `src.utils` from `ml/` must keep working without `ml/src` on the path.

- **The conftest block.** Identical text in both conftests, between the lines `# ── Research ledger fake` and `# ── End research ledger fake`, placed right after `# ── End no-database guard`:
  - Ensure `ml/src` is importable: `sys.path.append` of the repo's `ml/src` when absent. Append, never insert, so it never shadows a `scripts/` module. The guard above has already run, so it behaves as it does today.
  - Load `ml/tests/ledger_fakes.py` by path (`importlib.util.spec_from_file_location`) and register it as `sys.modules["ledger_fakes"]` when absent. Test modules then import the same module object.
  - **Inert without the package.** The block finds `ml/src/research_ledger/__init__.py` and `ml/tests/ledger_fakes.py` from the conftest's own folder. When either is missing, it changes no path, imports nothing, and both fixtures below yield without patching. Why: the no-database guard's self-tests (`_run_probe` in `ml/tests/test_no_database_guard.py` and `scripts/test_no_database_guard.py`) copy only the conftest into an empty folder, 11 probes per suite, and two of them add a stand-in `botocore` package that `import boto3` would trip on.
  - **`ledger_fakes.offline_ledger(extra_roots)`**, a context manager that restores everything on exit:
    - saves the real `open_store` and `read_env_files` in `ledger_fakes.HOLDER.originals`;
    - patches `research_ledger.store.open_store` to `lambda: ledger_fakes.HOLDER.current`;
    - patches `research_ledger.envfiles.read_env_files` to return `[]`;
    - patches `research_ledger.constants.ATTACHMENT_ROOTS` to the original roots plus `extra_roots`;
    - deletes `PARENT_RUN_ENV` and `CHILD_SUMMARY_ENV` from `os.environ`;
    - sets `HOLDER.current = HOLDER.fallback = make_store()[0]`, and yields `HOLDER`.
  - **A session-scoped autouse fixture, `_ledger_session(tmp_path_factory)`,** runs the session inside `offline_ledger((tmp_path_factory.getbasetemp(),))`. pytest sets session fixtures up before any module-scoped one, so a module fixture that calls a study's `main()`, such as `test_pin_golden.py`'s `scenario` or `test_lottery_exit_study.py`'s `reported`, also writes to a fake.
  - **A function-scoped autouse fixture, `ledger_store(request, monkeypatch)`:**
    - points `HOLDER.current` at a fresh `make_store()[0]`, yields it, and puts back `HOLDER.fallback` afterwards;
    - with the marker `real_ledger_store`, it instead puts the saved originals back on the two modules for that test, with `monkeypatch`, and yields `None`.
  - A test that asserts on ledger records must call `main()` itself, not through a module-scoped fixture, because each test starts with a fresh store.
  - Register `real_ledger_store` under `markers` in `ml/pyproject.toml` (`--strict-markers` rejects it before then).
- **`scripts/test_guard_twins.py`:** add `test_the_two_conftests_carry_the_same_ledger_fixture`, which compares the new section the way the guard section is compared.
- **`ml/tests/test_study_entrypoints.py` (7e)** checks Wiring rule 8 outside pytest's paths.
  - It is parametrized over every `entry_files` path and every `modules` name in `registry.STUDIES`. It collects no cases until Task 8 adds the first study.
  - Each case runs a subprocess of the current interpreter in an empty `tmp_path`, with `PYTHONPATH` removed from its env, that copies how a person starts the study:
    - for a file, `sys.path[0]` is the file's folder, then `runpy.run_path(<file>, run_name="ledger_import_check")`. A file whose dotted module form (its path under `ml/`, `/` to `.`, `.py` dropped) is in the same entry's `modules` is skipped: it is only ever run with `-m`, and the module case covers it (`ml/src/spread_regime/report.py` imports `src.spread_regime.extract`, so it cannot run as a file);
    - for a module, `sys.path[0]` is `ml/`, then `runpy.run_module(<name>, run_name="ledger_import_check")`.
  - A name other than `__main__` runs the module's top level, imports included, without running `main()`. The case asserts exit 0 and `research_ledger` in the child's `sys.modules`.
  - It is not one of the `test_research_ledger_*.py` files, because CI's nightly job runs those under nightly's venv, which lacks sklearn and the other ml-only imports.
- **`ml/tests/capture_pin_goldens.py` (7e)** wraps its scenario loop in `ledger_fakes.offline_ledger((Path(tempfile.gettempdir()),))`.
  - Why: from Task 8 on, `pin_analysis.main()` opens a run. The script stubs only `utils.load_env` and `save_section_findings`, so a capture would read the real `.env.local`, write permanent synthetic runs to R2, and fail on the `--plot` scenarios' temp-folder PNGs.
  - The extra root admits those PNGs. The module docstring's "reads no database and no .env" stays true.

- [ ] **Step 1: The failing tests, by sub-commit.** Each sub-commit's step writes its own tests first and watches them fail: 7a the registry tests and `test_an_unregistered_study_is_refused_before_any_write`; 7b `test_each_test_starts_with_only_the_canaries`, `test_a_module_scoped_fixture_run_writes_to_the_fallback_store` and `test_the_two_conftests_carry_the_same_ledger_fixture`; 7c the two findings tests; 7e the two probe self-tests (Step 7). The tests:
  - the registry tests above;
  - `test_an_unregistered_study_is_refused_before_any_write` — `fake.calls` holds no put to `runs/`;
  - `test_findings_are_not_written_in_a_frozen_mode` — `research_ledger.current_mode` patched to return `"confirmatory"`; the findings file is unchanged and `_upsert_findings_db` is not called;
  - `test_findings_are_written_in_an_exploratory_run`;
  - `test_each_test_starts_with_only_the_canaries` — `ledger_store.client.objects` has exactly the three keys in `CANARY_KEYS`;
  - `test_a_module_scoped_fixture_run_writes_to_the_fallback_store` — a module-scoped fixture in the test file registers its own slug, `demo-module-study`, inside `pytest.MonkeyPatch.context()` (the file's function-scoped `demo-study` registration runs too late for it), then calls `research_run`; `HOLDER.fallback.client` holds its start, and no `DatabaseAccessBlocked` is raised;
  - `test_the_two_conftests_carry_the_same_ledger_fixture`.
- [ ] **Step 2: Run** each sub-commit's new tests before implementing it (`cd ml && .venv/Scripts/python -m pytest <its test files> -q`; for 7b also `ml/.venv/Scripts/python -m pytest scripts/test_guard_twins.py -q` from the root). Expected: FAIL.
- [ ] **Step 3: Implement 7a**, run the ml suite, `make review`, `npm run review`. Commit `feat(research-ledger): Refuse runs of studies missing from the registry`.
- [ ] **Step 4: Implement 7b**, then run the whole ml suite and every `scripts/test_*.py` from the root. Expected: PASS, including all 22 guard probes in `ml/tests/test_no_database_guard.py` and `scripts/test_no_database_guard.py` (the inert path), and the session guards stay green: no test reached R2, and no tracked file changed. Commit `test(research-ledger): Give every test an in-memory ledger`.
- [ ] **Step 5: Implement 7c**, run the ml suite, then commit `feat(ml): Keep frozen-mode runs out of findings.json and ml_findings`.
- [ ] **Step 6: Implement 7d**, run the ml suite, then commit `test(research-ledger): Use the shared ledger fixture in the ledger's own tests`.
- [ ] **Step 7: Implement 7e.** Until Task 8 the parametrized cases are empty, so the file also carries two permanent self-tests of its probe: `test_the_probe_fails_a_script_that_cannot_find_the_ledger` (a stand-in script in `tmp_path` that imports `research_ledger` with no path setup) and `test_the_probe_passes_a_script_that_appends_ml_src`. Write them, watch the first fail against a stub probe, implement, and run the ml suite. Commit `test(research-ledger): Check that every wired study imports the ledger outside pytest`.

**Owner read of Tasks 1–7 happens here.** Wait for the yes, and for O1, O2 and O3, before merging and starting Task 8.

---

### Wiring rules (Tasks 8–11 and 14)

These apply to every wired study:

1. **The run block.**
   - It opens after argument parsing and before the first data read: `with research_run(<slug>, params=<the parsed args as a dict, Paths as str>, declared_window=<the table's>, seed=<the table's>) as run:` wraps the rest of `main`.
   - `--help` and usage errors exit before it, so they write nothing.
2. **The declared window** is the date bound the study's own query or arguments enforce. With no bound, it is `(None, None)`.
3. **Observed dates.** Every load ends with exactly one of two calls. What decides it is whether each returned row carries its own session date, not whether the query had a date bound:
   - `run.observe_dates(<the dates of the rows as the read call returned them>)` when every row carries its session date or a timestamp, whether it came from a bounded query, a whole file or a list of days. Observe before any filtering in Python, so the window covers every row read, not only those kept.
   - `run.observe_all_history()` when the rows carry no session date, such as an aggregate or snapshot computed over history (`lottery_ticker_stats`, `feed_cutoffs.json`), or when a helper filters rows before the study can see them.

   `observe_all_history()` is never wrong, only less precise: the task tables use it for the ml loaders, which return whole tables. One such call makes the run's window null, meaning "all history up to the run's start", and it is sticky: a study whose every load is undated may call it once, before its first load. The full-tier review checks each load's call against what it reads.

   **Builder call:** a window computed from filtered rows would be narrower than what the study read.

4. **Variants.** `run.variant(name, params=...)` for each candidate the study compares: a rule, policy, model config, `k` or feature combination. Anything a study tests, ranks or labels is a variant: a rule, a policy, a model configuration, a `k`, a feature scored strong or weak, a bin scored best or worst, a cohort compared, a rival method, a hypothesis test or a calendar cell labelled amplifier or anti-filter. A study that only breaks down one rule's own results (by tier, mode, hour or the like) records none (owner decision D2, 2026-12-25).
   - A name must match `VARIANT_RE`: letters, digits and `_.:=+-`, at most 128 characters.
   - When a candidate's own label does not, such as `ticker=SPXW & tod=open`, name it `<kind>-<ordinal>`, numbered in the study's own scan order, and put the label in `params`.
   - **Metrics.** `run.metrics(...)` takes the headline numbers the study already computes for its findings or report: the dict it passes to `save_section_findings`, or the summary figures its report prints. Compute nothing new for the ledger; a study with no such numbers records none. Metrics are for display only and no verdict reads them (spec, "finish"). The study's test (rule 7) asserts the metric keys, not their values.
5. **Attachments.** `run.attach(...)` each report or plot the study writes under `docs/tmp/`, `ml/experiments/` or `ml/plots/`. Per-day data files are not attached.
   - A study whose report folder comes from an argument calls `run.require_attachable_dir(<that folder>)` first thing in the run block: `credit-spread-regime`, `lottery-exit-study` and the five image scripts (`--out-dir`).
   - No study in this plan calls `add_daily` (spec, owner decision 9). Only runs under a locked plan must carry the daily file, and Plan 2 adds those runs. Each study's per-day return definition is settled, with the owner, when it goes under a plan.
6. **Registry and commits.** One commit per study: the study file, its test files and its `registry.py` entry.
7. **The study's test.** A test that calls `main()` asserts, through `ledger_fakes.runs(ledger_store.client, <slug>)`:
   - exactly one run;
   - finish status `ok`;
   - `observed_window` equal to the fixture data's first and last date (or `None` for all-history studies);
   - the expected variants, metric keys and attachment names.

   A study whose tests never call `main()` gets one such test.

8. **Importable on its own.** Every wired entry file imports `research_ledger` when run the way a person runs it, without pytest's conftest, which puts `ml/src` on the path for every test.
   - An `ml/src/` study run as `python src/<file>.py` from `ml/` already has `ml/src` first on its path. One run as a module, such as `python -m src.spread_regime.report` from `ml/`, appends `ml/src` to `sys.path` before `from research_ledger import research_run`.
   - A `scripts/` study appends the repo's `ml/src` at module top, before that import, the way `calendar_context_analysis.py` does with `ML_SRC`: append, never insert. Today `context_feature_lift_study.py`, `analyze_interval_ba_cuts.py` and `analyze_confluence_vs_solo.py` never do. `lottery_exit_study.py` does only inside `_load_helpers`, which `tune` and `report` never call. The five image scripts get it from `_report_weights`, which they import first.
   - `ml/tests/test_study_entrypoints.py` (Task 7e) checks every registry entry this way, so a missed path fails the wiring commit's own tests. Every wiring commit's Step 4 therefore also runs `ml/tests/test_research_ledger_registry.py` and `ml/tests/test_study_entrypoints.py` with the ml venv, in Tasks 10, 11 and 14 as well.
9. **Exit codes.**
   - When `main` reports failure by **returning** a nonzero code rather than raising, the block records it before it exits: `if code: run.mark_error("ExitCode", str(code))`. `credit-spread-regime` and `lottery-exit-study` both do this.
   - Every existing test asserting `main(...) == <nonzero>` also asserts `finish.status == "error"`.

### Task 8: Wire `credit-spread-regime`, `pin-analysis` and `phase2-early` (Phase 2b, part 1)

**Files:**

- Modify: `ml/src/spread_regime/report.py`, `ml/src/pin_analysis.py`, `ml/src/phase2_early.py`, `ml/src/research_ledger/registry.py`, `docs/ARCHITECTURE.md`
- Test: `ml/tests/test_spread_regime_report.py`, `ml/tests/test_pin_loading.py`, `ml/tests/test_phase2.py`

**Interfaces:** consumes `research_run` and `Run` (Shared interfaces), the `ledger_store` fixture and `ledger_fakes.runs`.

| Slug                   | Registry entry                                                                      | Window         | Observe                                                                                           | Seed   | Variants                               | Attach                                                                                       | Test                                                                                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------- | ------ | -------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `credit-spread-regime` | `ml/src/spread_regime/report.py`; module `src.spread_regime.report`; no make target | `(None, None)` | `observe_all_history()` after `load_inputs` (it reads two whole Parquet files)                    | `SEED` | each key of `report_stats.HYPOTHESES`  | the two `.md` files and the `.png` in `--out-dir`; the three PNGs in `report_plots.PLOT_DIR` | `test_run_writes_both_reports_and_the_three_plots` gains the run assertions; every `test_run_refuses_*` asserting `== 1` also asserts `error` (rule 9) |
| `pin-analysis`         | `ml/src/pin_analysis.py`; make `pin`                                                | `(None, None)` | one `observe_all_history()` in `main`, before its first load (sticky: it covers every later load) | `42`   | its 86 candidates (D1, D2)             | the three PNGs when `--plot`                                                                 | `TestMainReads::test_reads_each_dte_mode_once` gains them; the golden-stdout tests stay unchanged                                                      |
| `phase2-early`         | `ml/src/phase2_early.py`; make `early`, `early-shap`                                | `(None, None)` | `observe_all_history()` after `load_phase2_data()`                                                | `42`   | each config from `build_model_configs` | the `save_experiment` JSON in `ml/experiments/`; `phase2_shap.png` with `--shap`             | new `test_main_records_one_run_with_every_model_config` (loaders, `save_section_findings` and `ML_ROOT` patched)                                       |

`docs/ARCHITECTURE.md`, "Nightly Automation (GitHub Actions)": under the "disabled" line, add a **Before re-enabling** list. Its items:

1. The research ledger (spec, "Re-enabling `ml-pipeline.yml`"). `make all` runs wired studies, which fail closed without R2. Give the workflow R2 secrets and record its runs as `scheduled`, or remove the wired studies from `make all`.
2. Settle whether the Take-It Brier step should block (spec, "Out of scope").
3. A pointer to the write-up check in `docs/superpowers/specs/2026-12-20-plot-writeup-validates-wording.md`.
4. `UW_API_KEY` in the workflow's env and a persisted `ml/data/pin_0dte/` cache, because `make all` now runs `pin-cache` (the existing precondition in `ml/README.md`, "ml-pipeline.yml"; point to it rather than copy it).

The spec calls these the workflow's "existing re-enable preconditions". Only item 4 exists today, as a sentence in `ml/README.md`; this list gathers it with the new ones.

`credit-spread-regime`'s private-exposure message in `run` ("pick an --out-dir git ignores (docs/tmp/) or one outside the repo") changes in the same commit to "pick an --out-dir under docs/tmp/", because `require_attachable_dir` now refuses a folder outside the repo. The test that asserts the message follows.

`pin-analysis`'s variants: owner decisions D1 and D2, 2026-12-25. `declare_variants` names the 86 candidates before the first section scores any, in the order the sections take them: section 1's seven predictors at each of four checkpoints (`gravity-<hhmm>-<n>`, 28); section 3's `direction-asymmetry` rule; ten predictors from section 4 (`predictor-<n>`) and the `snapshot-price` baseline they are compared against; section 6's three predictors in each of three DTE modes (`dte-mode-<mode>-<n>`, 9, since it names a Best mode for each predictor); section 7's eight compared features (`feature-<n>`), sixteen threshold rules (`rule-<n>`) and depth-1 cross-validated tree (`cv-tree-depth-1`, with its columns in params); section 8's `always-0dte` and `always-1dte`, nine sweep thresholds (`conc-threshold=<t>`) and the `composite`. The predictor, feature, cut-off, DTE-mode and tree-column lists are module constants that the declaration and the loops both read. The features, the tree and the baseline are added by the round-2 ruling on owner decision D2, and the rest by the round-3 sweep of the whole file: what no variant names is a breakdown of one rule's own results (section 2, section 5, section 7's splits, section 8's tiers, plots 1 and 2), and the key findings' "Best BWB anchor" and plot 3 rank candidates named above.

Test files per study: `credit-spread-regime` → `tests/test_spread_regime_report.py`; `pin-analysis` → `tests/test_pin_loading.py`, `tests/test_pin.py`, `tests/test_pin_golden.py`; `phase2-early` → `tests/test_phase2.py`.

Steps 1–5 run once per study, in the table's order (Wiring rule 6):

- [ ] **Step 1:** Extend the study's test with the run assertions (Wiring rule 7, and rule 9 for `credit-spread-regime`).
- [ ] **Step 2:** Run `cd ml && .venv/Scripts/python -m pytest <the study's test files> -q`. Expected: FAIL on the new assertions only.
- [ ] **Step 3:** Wire the study and add its registry entry.
- [ ] **Step 4:** Run the same command, plus `tests/test_research_ledger_registry.py`. Expected: PASS. Then `make review` and `npm run review`.
- [ ] **Step 5:** Commit: `feat(research-ledger): Record runs of the spread-regime report`, `... of the pin analysis`, `... of the Phase 2 early models`. After the pin-analysis commit, run `tests/capture_pin_goldens.py <that commit> --out <scratchpad>/pin_golden.json` from `ml/`, so it captures the wired module. Expected: exit 0, no R2 call (Task 7e's offline ledger), and every scenario's captured output equal to the committed `tests/fixtures/pin_analysis_golden.json`.
- [ ] **Step 6:** Edit `docs/ARCHITECTURE.md`, run `npm run review`, and commit `docs(ml): List what must happen before ml-pipeline.yml is re-enabled`.

### Task 9: Wire `eda`, `clustering`, `nope-eda` and `visualize` (Phase 2b, part 2)

**Files:**

- Modify: `ml/src/eda.py`, `ml/src/clustering.py`, `ml/src/nope_eda.py`, `ml/src/visualize.py`, `ml/src/research_ledger/registry.py`
- Test: `ml/tests/test_eda.py`, `test_clustering.py`, `test_nope_eda.py`, `test_visualize.py`

| Slug         | Registry entry                          | Window         | Observe                                                | Seed   | Variants           | Attach                                                    | Test that gains the assertions                                                |
| ------------ | --------------------------------------- | -------------- | ------------------------------------------------------ | ------ | ------------------ | --------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `eda`        | `ml/src/eda.py`; make `eda`             | `(None, None)` | `observe_all_history()` after `load_data_eda()`        | `None` | none               | none (it writes findings only)                            | `TestMainRunsOnCompleteDaysOnly::test_every_analysis_gets_the_filtered_frame` |
| `clustering` | `ml/src/clustering.py`; make `cluster`  | `(None, None)` | `observe_all_history()` after `load_data_clustering()` | `42`   | each `k` evaluated | the three PNGs when `--plot`                              | `test_main_saves_a_chi_squared_with_no_grade`                                 |
| `nope-eda`   | `ml/src/nope_eda.py`; make `nope`       | `(None, None)` | `observe_all_history()` after `load_data_nope()`       | `None` | its five questions | the five `nope_*.png`                                     | `TestSavedFeatureRows` (its `_run_main` caller)                               |
| `visualize`  | `ml/src/visualize.py`; make `visualize` | `(None, None)` | `observe_all_history()` after `load_data_viz()`        | `None` | none               | every PNG it wrote this run (not the whole folder's glob) | `TestMainDrawsCompleteDaysOnly`                                               |

The four loaders' queries carry no date condition (checked 2026-12-22), so each run's window is null.

`nope-eda`'s variants: owner decision D2, 2026-12-25. `main` declares its five questions as `q1` to `q5`, in the order it runs them, before the first runs; a question that fails still shows in the record.

Steps 1–5 run once per study, in the table's order (Wiring rule 6):

- [ ] **Step 1:** Extend the study's test with the run assertions.
- [ ] **Step 2:** Run it. Expected: FAIL on the new assertions only.
- [ ] **Step 3:** Wire the study and add its registry entry.
- [ ] **Step 4:** Run it, plus the registry tests. Expected: PASS. Then `make review` and `npm run review`.
- [ ] **Step 5:** Commit: `feat(research-ledger): Record runs of the EDA`, `... of the clustering study`, `... of the NOPE study`, `... of the plot study`.

### Task 10: Wire `lottery-exit-study` and `context-feature-lift` (Phase 2c, part 1)

**Files:**

- Modify: `scripts/lottery_exit_study.py`, `scripts/context_feature_lift_study.py`, `ml/src/research_ledger/registry.py`
- Test: `scripts/test_lottery_exit_study.py`; create `scripts/test_context_feature_lift_study.py`

| Slug                   | Registry entry                          | Window                                                                                 | Observe                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Seed   | Variants                                                     | Attach                                                                                      |
| ---------------------- | --------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `lottery-exit-study`   | `scripts/lottery_exit_study.py`         | `(STUDY_FROM, STUDY_TO)`                                                               | `observe_dates` on the day list each subcommand reads: `fires_dates(...)` in `tune` and `report`, in `neon` the filtered `dates` it then reads (not `landed`, which only lists what exists), the days in `tape`, `check` and `verify`. Plus `observe_all_history()` where a subcommand reads undated rows: `neon` (`_STATS_SQL`, all of `lottery_ticker_stats`) and `report` (`ticker_stats.parquet`, `feed_cutoffs.json`). So `neon` and `report` record a null window, and `tune`, `tape`, `check` and `verify` a bounded one | `None` | `report`: its eight methods; `tune`: each of its 96 settings | the subcommand's summary reports under `--out-dir`, but never the per-day `fires/*.parquet` |
| `context-feature-lift` | `scripts/context_feature_lift_study.py` | `(None, None)` (the query's 90-day bound is relative to the database's `CURRENT_DATE`) | `observe_dates(df["date"])`: add `f.date` to `FETCH_QUERY`'s select list, which changes no result                                                                                                                                                                                                                                                                                                                                                                                                                               | `None` | each of its seven `FEATURES`                                 | its report at `REPORT_PATH`                                                                 |

The variants of both studies: owner decision D2, 2026-12-25. `lottery-exit-study`'s `report` declares the six methods every entry has and the two ask-priced ones after it finds days to read, and `tune` declares its 96 `setting-<n>` once the unready-files check has passed, in each case before the first is priced. `context-feature-lift` declares each feature it scores (`FEATURES`) before the scoring loop.

**`lottery-exit-study` and rule 9.** `main` returns 1 or 2 from about twenty paths, and the tests reach most of them through the `plumbing.run` lambdas of the function-scoped fixtures (`neon`, `tape`, `tuning`, `checking`, `reporting` and `verifying`).

- Each lambda goes through one helper, `_recorded(code)`. It takes the run ids before and after `study.main`, asserts exactly one new run, and asserts its finish is `ok` when the code is 0 and `error` otherwise.
- The direct `study.main(...)` calls that assert a nonzero code, such as the bare-folder `report` test, assert the same.
- The module-scoped `reported` fixture's runs go to the fallback store (Task 7), so no assertion may read them. The `report` run assertions use the function-scoped `reporting` fixture.

**The new `scripts/test_context_feature_lift_study.py`:**

- patches the module's `load_env` to do nothing, `REPORT_PATH` to a file under `tmp_path`, `psycopg2.connect`, and `pd.read_sql` to return a synthetic frame;
- asserts that the report is written and that one run is recorded with the frame's first and last date and the report attached;
- asserts that the SQL passed to `pd.read_sql` selects `f.date`, so the test fails if the query change is dropped.

`load_env` must be patched: unpatched, it reads the real `.env.local`, or exits when it is missing. The test must never reach Neon; the guard blocks it anyway.

Steps 1–5 run once per study, in the table's order (Wiring rule 6):

- [ ] **Step 1:** For `lottery-exit-study`, add `_recorded` to the fixtures above, the direct-call assertions, and the run assertions in `test_neon_writes_the_fires_the_flow_and_the_reference_files` (window `None`), `test_tune_writes_a_row_a_setting_and_the_best_choice` (the tune days' first and last) and one test using `reporting` (window `None`). For `context-feature-lift`, write the new test file.
- [ ] **Step 2:** Run `ml/.venv/Scripts/python -m pytest <the study's test file> -q` from the repo root. Expected: FAIL on the new assertions only.
- [ ] **Step 3:** Wire the study and add its registry entry.
- [ ] **Step 4:** Run the same command, plus `scripts/test_guard_twins.py`. Expected: PASS. Then `npm run review`.
- [ ] **Step 5:** Commit: `feat(research-ledger): Record runs of the lottery exit study`, `... of the context-lift study`.

### Task 11: Wire the interval-B/A cuts, confluence and calendar studies (Phase 2c, part 2)

**Files:**

- Modify: `scripts/analyze_interval_ba_cuts.py`, `scripts/analyze_confluence_vs_solo.py`, `scripts/calendar_context_analysis.py`, `ml/src/research_ledger/registry.py`
- Test: `scripts/test_analyze_interval_ba_cuts.py`, `scripts/test_analyze_confluence_vs_solo.py`, `scripts/test_calendar_context_analysis.py`

| Slug                     | Registry entry                          | Window         | Observe                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Seed   | Variants                                                                                                                                                                                                            | Attach                                                                                          |
| ------------------------ | --------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `interval-ba-cuts`       | `scripts/analyze_interval_ba_cuts.py`   | `(None, None)` | Every branch reads the whole outcomes CSV with `load_forward_paths`, whose rows (`alert_id`, `t_minutes`, `pct_change`) carry no time column. So, for the CSV: in the days branch, `observe_dates` on the first and last day `days.csv_days(csv_path)` returns; in the export branch, on the epochs in its `<chain>@<epoch>` ids; in the table branch, whose ids are plain integers, `observe_all_history()`. Then `observe_dates` on `fired_at` of the alerts each branch loads (as ET dates when tz-aware; check each branch's dtype) | `None` | each of its five cuts, all declared before the first runs                                                                                                                                                           | the `docs/tmp/interval-ba-analysis-*.md` it writes (none on `--dry-run`)                        |
| `interval-ba-confluence` | `scripts/analyze_confluence_vs_solo.py` | `(None, None)` | the same, per source branch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `None` | its three cohorts (`3way`, `2way`, `solo`), each with `window_sec` in params                                                                                                                                        | its `docs/tmp/interval-ba-confluence-vs-solo-*.md`                                              |
| `calendar-context`       | `scripts/calendar_context_analysis.py`  | `(None, None)` | `observe_all_history()` after the trades load                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `None` | each trade type, horizon and flag it labels, as `<trade type>-<horizon>-<flag>`, and each day-of-month and days-to-OPEX bucket, as `<trade type>-<horizon>-dom-<bucket>` and `<trade type>-<horizon>-opex-<bucket>` | the findings `.md`; the tagged CSV only within the 5 MiB cap (check the real file's size first) |

The variants of all three: owner decision D2, 2026-12-25. `interval-ba-cuts` declares all five cuts before the first runs, so a cut that fails still leaves the other four named. `interval-ba-confluence` declares its three cohorts with `window_sec` in params. `calendar-context` declares, before its findings loop, one cell for each trade type in the data and horizon (`15m`, `30m`, `60m`) under each calendar flag column it checks for an amplifier or an anti-filter (a cell with no in-flag trades is declared too), then under each day-of-month bucket (`<trade type>-<horizon>-dom-<bucket>`) and each days-to-OPEX bucket (`<trade type>-<horizon>-opex-<bucket>`, the label reduced to the variants grammar) its rows fall in, in the order the tables are scanned. Each cell carries its parts in params. The bucket tables were added by the round-2 ruling on owner decision D2.

Steps 1–5 run once per study, in the table's order (Wiring rule 6):

- [ ] **Step 1:** Add the run assertions to the study's test: `test_cuts_table_source_output_is_unchanged`, `test_confluence_table_source_output_is_unchanged` or `test_main_lists_only_the_calendar_days_inside_the_sample_window`. For the two interval-B/A studies, also assert that a `--dry-run` run records no attachment, and add one days-branch test whose `observed_window` is that fixture's first and last day.
- [ ] **Step 2:** Run its test file. Expected: FAIL on the new assertions only.
- [ ] **Step 3:** Wire the study and add its registry entry.
- [ ] **Step 4:** Run it. Expected: PASS. Then `npm run review`.
- [ ] **Step 5:** Commit: `feat(research-ledger): Record runs of the interval-B/A cuts`, `... of the confluence study`, `... of the calendar study`.

### Task 12: Put the helper in the nightly image (Phase 2d, part 1)

**Files:**

- Modify: `nightly/Dockerfile`, `nightly/tests/test_image_layout.py`, `.github/workflows/ci.yml`, `nightly/README.md`, `.dockerignore` (a comment only)

**The image gets seven files:** `ml/src/research_ledger/{__init__,constants,envfiles,store,redact,ledger,registry}.py`. `cli.py`, `__main__.py` and `README.md` stay out.

**The places that change together** (the Dockerfile header's six-place list, plus three CI lists):

1. **Dockerfile:** a third `COPY --chown=nightly:nightly` block of the seven files to `./ml/src/research_ledger/`. The header comment's "twenty-one files" becomes "twenty-eight".
2. **Railway watch paths:** owner action O5 (Before you start).
3. **`.dockerignore`:** no rule changes. `ml/src/` is not ignored, and `test_dockerignore_readmits_image_files` checks only `scripts/`. Its comment "the seven files it copies" becomes "the fourteen files".
4. **`IMAGE_FILES`** gains the seven paths.
   - `test_no_image_module_name_collides` keys each `IMAGE_FILES` path by `PurePosixPath(relative).stem` today, so `research_ledger/constants.py` would collide with `nightly/src/constants.py`. Change it to key a file by the name `import` finds at the top of the path: the stem for a file directly under `scripts/` or `ml/src/`, the folder name for a file inside a package. Each name is counted once per place, so the seven files count as one `research_ledger`.
   - `IMAGE_IMPORT_CHECK` must import them as `research_ledger` and `research_ledger.<stem>`.
   - The docstring's "twenty-one files" (module docstring) and the comment in `test_no_nightly_module_is_shadowed_in_the_test_layout` become "twenty-eight".
5. **`ci.yml`:**
   - the `nightly` paths filter gains the seven files, `ml/tests/ledger_fakes.py` and `ml/tests/test_research_ledger_*.py`, and its comment's "twenty-one shared" becomes "twenty-eight";
   - "Lint shared image files" gains the seven;
   - "ml module tests" gains the five `ml/tests/test_research_ledger_*.py` files;
   - "Import the steps in the image" gains `research_ledger, research_ledger.ledger, research_ledger.registry`.

   Load the `gha-security-review` skill before editing.

6. **`nightly/README.md`:** "copies twenty-one files" becomes "twenty-eight", and "exactly these twenty-five" becomes "thirty-two", plus seven bullets.

Run `grep -rn -i "twenty-one\|twenty-five" nightly/ .github/workflows/ci.yml .dockerignore` after the edits; it should find none of the old counts.

- [ ] **Step 1:** Add the seven paths to `IMAGE_FILES`. Run `cd nightly && .venv/Scripts/python -m pytest tests/test_image_layout.py -q`. Expected: FAIL (the Dockerfile and README don't list them, and the stem-keyed check sees `constants` twice).
- [ ] **Step 2:** Make every change in "The places that change together": the Dockerfile, `.dockerignore`, `IMAGE_FILES` in `test_image_layout.py`, the four `ci.yml` lists, the README, and the stale counts. No test reads `ci.yml`, so check those lists by hand against the seven paths.
- [ ] **Step 3:** Run the image-layout tests, then nightly's ruff check and format check. Expected: PASS.
- [ ] **Step 4:** Run the five `ml/tests/test_research_ledger_*.py` files from the repo root with nightly's venv, as CI's "ml module tests" step does. This catches Python 3.12 problems. Expected: PASS. Then `npm run review`.
- [ ] **Step 5:** Commit `build(nightly): Ship the research ledger helper in the nightly image`. Push in the nightly window (Before you start, "Pushes"), only once O5 is done. After the push, confirm in CI that "Build the image" and "Import the steps in the image" passed.

### Task 13: The report step writes `scheduled` records (Phase 2d, part 2)

**Files:**

- Modify: `nightly/src/research_reports.py`, `nightly/tests/test_research_reports.py`, `nightly/conftest.py`

**Interfaces:**

- Consumes: `scheduled_run`, `Run.run_id`, `Run.attach`, `Run.mark_error`, `Run.adopt_child_summary`, `SecretInAttachment`, `AttachmentTooLarge`, `registry.study_for_entry`, `PARENT_RUN_ENV`, `CHILD_SUMMARY_ENV`.
- Adds **no** registry entries. Each Task 14 commit adds its script's entry with its wiring (Wiring rule 6), because Task 7e's entry-point probe fails for a registered script that does not import the ledger yet. Until then `study_for_entry` returns `None` for the five scripts and the step runs as today. This task's tests register `lottery-feature-audit` → `scripts/feature_audit.py` with `monkeypatch.setitem(registry.STUDIES, ...)`. The five entries Task 14 adds:
  - `lottery-exit-policy-search` → `scripts/exit_policy_search.py`
  - `lottery-feature-audit` → `scripts/feature_audit.py`
  - `flow-inversion-timing` → `scripts/flow_inversion_timing.py`
  - `lottery-outcome-mining` → `scripts/mine_outcome_patterns.py`
  - `lottery-score-lineage` → `scripts/score_lineage_audit.py`

**Behaviour in `run_report`:**

- `study = registry.study_for_entry(report.script)`. With `None` (`whale-plots`), the step runs exactly as today.
- Otherwise the span from `run_script` through `publish` runs inside `scheduled_run(study.slug, argv=[report.script, *args], params={"step": report.step, "session": ctx.last_session.isoformat()}, attach_root=work)`. Here `args` is the `report.extra_args(...)` list the existing code passes to `run_script` inline: bind it once to a local and pass that to both. `run_report` already names its `ScriptRun` `run`, so call the ledger's `ledger_run`.
  - The child env is `{**script_env(ctx.settings, report.step), PARENT_RUN_ENV: ledger_run.run_id, CHILD_SUMMARY_ENV: str(work / "ledger-child.json")}`. The summary sits in `work`, outside `OUT_DIR`, so `publish` never uploads it. `script_env` itself is unchanged, so `test_script_env_carries_no_store_or_uw_secrets` stays as it is.
  - Right after `run_script` returns, call `ledger_run.adopt_child_summary(work / "ledger-child.json")`.
  - When `failure_detail` returns a phrase, call `ledger_run.mark_error("ScriptFailed", detail)`.
  - Otherwise `ledger_run.attach` each output file the step's globs matched, then publish as today.
  - **A refused output** (over a size cap, or holding a secret: `SecretInAttachment` or `AttachmentTooLarge`) does not stop publishing. The step catches those two classes only, per file: the refusal has already marked the run `error` (Task 4), and the file stays out of the record. It attaches the rest and publishes every output as today. Every other `LedgerError` still propagates at once. After the block closes it raises the first refusal again, so the step ends `failed` and Sentry alerts.
    - Why: the research-report family in R2 is private and its objects can be deleted, and today it receives these files unchecked. A wrong refusal, such as a short production value that happens to appear in a report, would otherwise block that report every night until someone changed the code. The write-once ledger is what must never hold a secret; the report family keeps today's behaviour, and the alert tells the owner to look.
  - The block closes inside the `try`, before the `finally` removes `work`.
- A `LedgerError` propagates. `steps._run_one` turns it into a `failed` step whose Sentry event carries only the class name.
- The parent's own process has the four `R2_*` variables; the child still has none.

**`nightly/conftest.py` gains an autouse fixture, `_no_ledger_store(monkeypatch)`:**

- it patches `research_ledger.store.open_store` to raise `LedgerUnavailable("this test has no ledger store")`;
- it patches `research_ledger.envfiles.read_env_files` to return `[]`, so no nightly test reads the real `.env.local`;
- it deletes `PARENT_RUN_ENV` and `CHILD_SUMMARY_ENV` from `os.environ`.

A test that runs a registered report step gets its store from its rig, which patches `open_store` after the autouse fixture has run. Any other path to a registered step then fails loudly instead of reaching the network guard after the canary retries' sleeps. `test_research_reports.py` is today the only nightly test that calls `run_report` (`grep -rn "run_report" nightly/tests`); `test_pipeline.py` replaces `research_reports.run_step` with a recorder.

- [ ] **Step 1: Write the failing tests.** Inside the rig's `mock_aws`, the rig patches `research_ledger.store.open_store` to return `LedgerStore(<the rig's moto client>, BUCKET)`. moto has no lock, so `lock_verified` is `false` there, and that is expected.
  - `test_a_registered_report_writes_scheduled_start_and_finish_around_the_script` — the keys sit under `research-ledger/runs/lottery-feature-audit/<run_id>/`; mode `scheduled`; `argv[0] == "scripts/feature_audit.py"`; finish `ok`; the attachments are the output names.
  - `test_the_child_env_adds_only_the_two_ledger_variables` — spy on `run_script`: `set(env) - set(script_env(...)) == {PARENT_RUN_ENV, CHILD_SUMMARY_ENV}`; the first is the recorded run id, and the second lies in the step's work folder, outside `OUT_DIR`.
  - `test_the_parent_records_the_child_summary` — the stand-in script writes a seven-field summary (`{schema, parent_id, observed_window, all_history, variants, metrics, error}`, with `error` null and `parent_id` the run id in its env) with a window and two variants to the path in its env; the finish carries both.
  - `test_the_child_summary_is_not_published` — no R2 key under the report family ends in `ledger-child.json`.
  - `test_a_failed_script_is_a_scheduled_error_with_the_fixed_phrase`
  - `test_an_unregistered_report_writes_no_ledger_record` (`whale-plots`)
  - `test_a_ledger_outage_fails_the_step_before_the_script_runs` — the autouse fixture's `open_store` is left in place; the stand-in script's marker file is never written.
  - `test_an_output_the_ledger_refuses_is_published_as_today_and_fails_the_step` — the stand-in writes two outputs, one holding a value the test puts in `os.environ` under a secret name; both are published under the report family; the finish record is `error` with type `SecretInAttachment` and attaches only the clean file; the step result is `failed`, and its Sentry detail is the class name `SecretInAttachment` only.
  - `test_a_finish_write_failure_fails_the_step_after_publishing` — moto cannot inject a failure, so patch `research_ledger.store.LedgerStore.put_new` with a wrapper that raises `LedgerUnavailable` for a key ending `/finish.json` and calls through otherwise; the step result is `failed` with `LedgerUnavailable`, and the already-published outputs stay published.
- [ ] **Step 2:** Run `cd nightly && .venv/Scripts/python -m pytest tests/test_research_reports.py -q`. Expected: FAIL.
- [ ] **Step 3:** Implement and add the conftest fixture.
- [ ] **Step 4:** Run the whole nightly suite, its ruff check and format check, and the ml registry tests. Expected: PASS. Then `npm run review`.
- [ ] **Step 5:** Commit `feat(nightly): Record each research report run in the ledger from the parent step`. Push in the nightly window.

### Task 14: Wire the five image scripts (Phase 2d, part 3)

**Files:**

- Modify: `scripts/exit_policy_search.py`, `scripts/feature_audit.py`, `scripts/flow_inversion_timing.py`, `scripts/mine_outcome_patterns.py`, `scripts/score_lineage_audit.py`
- Test: `scripts/test_report_cli.py`, `scripts/test_policy_timing_derive.py`, `scripts/test_report_weights.py`

**Subprocess tests.** `test_a_failed_weights_read_ends_the_script_with_a_named_error_and_no_dsn`, in both `test_policy_timing_derive.py` and `test_report_weights.py`, runs the scripts as real `__main__` subprocesses. The in-process ledger fake doesn't reach them.

- Both drivers add `PARENT_RUN_ENV` (a fixed id matching `RUN_ID_RE`) to the subprocess env. The scripts then run in child mode, as the nightly runs them: no store is opened, and `require_attachable_dir` does nothing.
- Task 1's `PYTEST_CURRENT_TEST` refusal in `open_store` is the backstop. A future subprocess test that forgets the variable fails loudly instead of writing permanent runs to R2 from the main folder's `.env.local`.

| Slug                         | Window                     | Observe                                             | Variants                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Attach (local runs; in the image the parent attaches) |
| ---------------------------- | -------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `lottery-exit-policy-search` | `(None, None)`             | `observe_all_history()` after each load             | each policy searched                                                                                                                                                                                                                                                                                                                                                                                                                                      | its `.md` in `--out-dir`                              |
| `lottery-feature-audit`      | `(None, None)`             | `observe_all_history()` after each load             | each feature bin it scores, as `bin-<n>` in scan order, with `feature` and `bin` in params                                                                                                                                                                                                                                                                                                                                                                | its `.md`                                             |
| `flow-inversion-timing`      | `(None, None)`             | `observe_all_history()` after each load             | none: one rule, its cuts are descriptive                                                                                                                                                                                                                                                                                                                                                                                                                  | its `.md`                                             |
| `lottery-outcome-mining`     | `(as_of − 90 days, as_of)` | `observe_all_history()` after `load_active_weights` | each feature combination `scan_combos` counts in `n_scanned`, as `combo-<ordinal>` with `params={"combo": <its label>}`; their count equals the printed "Total combinations scanned". `scan_combos` stays pure: it gains a fourth return value, the label of every combination it scanned, in scan order, and its direct callers in tests unpack four values; the stub in `scripts/test_report_cli.py` that patches `scan_combos` returns four values too | its `.md`                                             |
| `lottery-score-lineage`      | `(as_of − 30 days, as_of)` | `observe_all_history()` after `load_active_weights` | none                                                                                                                                                                                                                                                                                                                                                                                                                                                      | its `.md`                                             |

- Owner decisions D2 and D3, 2026-12-25. `lottery-outcome-mining` and `lottery-score-lineage` read the active weights, which no date bounds, so each calls `observe_all_history()` right after `load_active_weights`: the record shows an observed window of null, though the declared window stays `(as_of − 90 days, as_of)` and `(as_of − 30 days, as_of)`. `lottery-feature-audit` declares each bin it scores as it scores it (the bins depend on the data, so they can't be named before the scan). The per-tier and per-mode strata of `lottery-exit-policy-search` and the cuts of `flow-inversion-timing` break down one rule's own results, so they record no variant.
- Each script imports `research_ledger` after the import that puts `ml/src` on `sys.path` (`_report_weights`, per the scripts' own comments). In the image, `PYTHONPATH` already holds `/app/ml/src`.
- `sys.exit("No fires found ...")` inside the run ends it `error`: the exit code is nonzero, which is correct.
- In the image, each script runs as a child: it writes nothing to R2, only its summary file, and Task 13's parent records the run.
- `lottery-outcome-mining` declares about 20,000 variants a night (review 1). Its `finish.json` is then about 2–3 MB, which no cap limits; that is the cost of recording every combination it tried.

Steps 1–5 run once per script, in the table's order (Wiring rule 6). The first one also adds `test_a_child_run_of_a_report_script_writes_nothing`: with `PARENT_RUN_ENV` set to a valid id, `fake.calls` holds no put to `runs/`.

- [ ] **Step 1:** Add the run assertions to the script's test: `test_feature_audit_writes_into_out_dir`, `test_mining_window_is_anchored_to_as_of`, `test_lineage_window_is_anchored_to_as_of`, or the `EXIT_KIT` or `TIMING_KIT` case at `test_policy_timing_derive.py`'s `main` call.
- [ ] **Step 2:** Run its test file. Expected: FAIL on the new assertions only.
- [ ] **Step 3:** Wire the script and add its registry entry (Task 13's list), in the same commit (Wiring rule 6).
- [ ] **Step 4:** Run every file in CI's "Shared image file tests" list with the ml venv, then the same list with nightly's venv from the root. Expected: PASS. Then `npm run review`.
- [ ] **Step 5:** Commit: `feat(research-ledger): Record runs of the exit-policy search`, `... of the feature audit`, `... of the flow-inversion timing study`, `... of the outcome mining`, `... of the score lineage audit`. Push in the nightly window. After each push, confirm in CI that "Run the report scripts' entry points in the image" passed.

### Task 15: Set `LEDGER_EPOCH` (Phase 2d, last commit)

**Files:**

- Modify: `ml/src/research_ledger/constants.py`, `ml/tests/test_research_ledger_registry.py`

**Behaviour:**

- `LEDGER_EPOCH: Final[date]` is the CT date of the day **after** this commit is pushed. Pushes land after 15:00 CT, so that day's session could already have been studied by a script that was not wired yet; starting the next day keeps every epoch-day look recorded. Commit and push in the same sitting; if the CT date changes before the push, amend the value.
- Nothing in this plan reads it. Plan 2's holdout register does.

- [ ] **Step 1:** Write `test_the_epoch_is_set_and_every_study_is_registered`. It asserts:
  - `LEDGER_EPOCH >= date(2026, 12, 22)`;
  - `set(STUDIES)` holds at least the 17 slugs from Tasks 8–11 and 13 (a superset check, so a later wiring adds its entry without editing this test).
- [ ] **Step 2:** Run it. Expected: FAIL (`LEDGER_EPOCH` is undefined).
- [ ] **Step 3:** Add the constant.
- [ ] **Step 4:** Run it. Expected: PASS. Then `make review` and `npm run review`.
- [ ] **Step 5:** Commit `feat(research-ledger): Start the ledger epoch now that every study is wired`. Push in the window.

---

## After this plan

Plan 2 covers Phases 3, 4a–4d: verdicts, plans, families, signing and the lock guard. Plan 3 covers Phases 5a–6c: the forward test, the transcript audit, the gate and the rules text. Plan 3's reverse audit must expand the aggregate make targets `all` and `full` (`ml/Makefile`) through their prerequisites: the registry lists only targets whose own recipe runs an entry file, so `make all` would otherwise match no study. The same holds for the root `Makefile`'s `make update` (its recipe runs the five Task 14 scripts and `scripts/daily_tracker.py`): `Study.make_targets` names only `ml/Makefile` targets, so the audit must read `update` beside `all` and `full`. Plan 3's audit check 3 (any Claude-written file in the window that holds `research-ledger/`, `put_object` or `PutObject`) must also exempt the helper's own source and tests, plus the test files that set `RESEARCH_LEDGER_PARENT_RUN` or `RESEARCH_LEDGER_CHILD_SUMMARY` in a subprocess env (Tasks 5, 7 and 14), `ml/src/research_ledger/` and the ledger's test files, or the ledger's own later work would fail it. Each is written from what this plan actually lands. Plan 2 also adds the `plan` and `forward` parameters to `research_run`.
