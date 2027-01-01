# research_ledger

A write-once run log for the research studies, kept in the private R2 bucket under `research-ledger/`.

Every run of a wired study puts a **start record** in R2 before the study reads anything, and a **finish record** after it. The finish names every variant the run tried, the dates it actually read, its headline metrics, the repo files it loaded and the reports it kept. Nothing can edit or delete a record afterwards: the bucket's lock rule refuses it. So a result cannot be reported without the record of what was tried to get it.

The design, the owner's decisions and the phases not built yet (the forward test's nightly notice, the gate, the audit) are in [`docs/superpowers/specs/research-integrity-safeguards-2026-12-22.md`](../../../docs/superpowers/specs/research-integrity-safeguards-2026-12-22.md). The forward test's own decisions, cited below as F1 to F18, are in [its plan](../../../docs/superpowers/plans/2026-12-31-research-ledger-forward-test.md). This README is how to use what exists.

## Rules that hold everywhere

- **Fail closed.** If `start.json` cannot be written, `research_run` raises before the study body runs. There is no offline mode and no flag or variable that skips recording other than the nightly child variable (see [Child mode](#child-mode-the-nightly-parent)).
- **Import it as `research_ledger`, nowhere else.** `src.research_ledger` raises `ImportError`: two copies of the package would each hold their own active run.
- **Records are write-once.** A mistake in a record is corrected by a [`note`](#the-command-line), never by an edit. A note is a record of its own.
- **No secret reaches a record.** Every string passes through `redact.redact` first, then the bytes are scanned again and a record that still holds a secret value is refused, naming the variable. Errors name keys, variable names and error codes, never a value. The hosts of a URL-shaped secret are secrets too, since a driver's error text names the host and not the URL. The set is the union of what libpq, SQLAlchemy (which `make_engine` builds the engine with) and `urlsplit` read from the URL, because they differ: a password may hold a `?` or `#` that libpq reads past, and a `/` that only SQLAlchemy reads past, and libpq takes a `host=` of the query and decodes `%XX` escapes. So it holds the comma-separated lists at the start of the URL, after every `@` and in each `host=` of the query, each cut twice, at the first `/`, `?` or `#` (where `urlsplit` ends a host) and at the first `/` or `?` (where libpq and SQLAlchemy end it, so a `#` stays in the name: `user@db#x.example.test` is the host `db#x.example.test` to both), without its port, and a name with escapes both as written and decoded (and, when `%2C` decodes to a comma, part by part, as libpq splits it). A host counts when it has a dot, is not an IP address and has at least eight characters; but a host that holds an `@` (a password with an `@` makes both drivers read `pw@host`) is part of a secret, so the set holds the whole host the driver reads, with no filter but the length. The claim is pinned to a test: over the shapes `test_every_host_a_driver_reads_over_the_grid_is_held` generates (user information, host and ending shapes, each URL parsed by `psycopg2.extensions.parse_dsn` and `sqlalchemy.engine.make_url`, which only parse), the set holds every host either driver reads that passes the filters. Two limits stay: a `pw@host` shorter than eight characters is not held, so a short password fragment stays visible in a driver's error; and a keyword-form DSN (`host=... password=...`, no `://`) has only its whole value held, not its host. The nightly parent also learns the secrets of the environment it gives its child (`scheduled_run(child_environ=...)`: the direct database URL beside the pooled one it holds itself), and the child redacts its own summary before it writes it.
- **The helper's own lines go to stderr**, so a study's stdout stays its own: `research-ledger: run <run_id> started (<study>, <mode>)` and `research-ledger: run <run_id> finished (<status>)`.
- **Importing the package does no I/O.** It reads no environment variable or file and opens no client. The package never imports pandas or polars: it only looks them up in `sys.modules`, so it recognises their values when the study has imported them. numpy, scipy and statsmodels are imported only by `verdict`. No file the nightly image copies imports it: the helper loads it, through `plan`, only in a run under a plan ([confirmatory](#confirmatory-runs) or [forward](#forward-runs)), which the nightly never makes. pyarrow is imported on first use, inside the functions that build or read the daily file.

## Wiring a study

### The run block

Open the run after the arguments are parsed and before the first data read, so `--help` and usage errors write nothing. The block wraps the rest of `main`:

```python
from research_ledger import research_run

with research_run(
    "my-study",  # the slug, in the registry
    params={"k": args.k, "out": str(args.out)},  # the parsed arguments, as plain values
    declared_window=("2025-01-02", "2026-06-30"),  # or (None, None)
    seed=42,  # an int, a list of ints, or None
) as run:
    run.require_attachable_dir(args.out)  # only when the folder comes from an argument
    frame = load_days()
    run.observe_dates(frame["date"])
    for name, rule in rules.items():
        run.variant(name, params=rule)
    ...
    run.metrics({"n_days": len(frame), "hit_rate": hit_rate})
    run.attach(report_path)
    if code:
        run.mark_error("ExitCode", str(code))
```

`params` and every other value a record holds are turned into plain JSON values first: numpy scalars by `.item()`, a non-finite float to `null`, a date to its ISO text, a `Path` to its posix text. A value the helper cannot read as one of those raises `TypeError` naming the place and the type.

The entry file must import `research_ledger` when a person runs it, without pytest's conftest. A study run as `python src/<file>.py` from `ml/` already has `ml/src` on the path. One run as a module (`python -m src.a.b`) or from `scripts/` appends the repo's `ml/src` to `sys.path` first. Append, never insert.

### The window

- **`declared_window=(start, end)`** is the date bound the study's own query or arguments enforce, or `(None, None)` when it has none. It takes dates, datetimes and ISO strings. A time zone converts to the America/New_York date. A start after the end raises `LedgerError`.
- **Every load ends with exactly one of two calls.** What decides it is whether each returned row carries its own session date.
  - `run.observe_dates(values)` when every row carries a session date or a timestamp. Pass the dates as the read returned them, before any filtering, so the window covers every row read. It takes a pandas or polars column, a numpy array or any iterable. Nulls are skipped, and a number is never read as an epoch time.
  - `run.observe_all_history()` when the rows carry no date (an aggregate or a snapshot over history), or a helper filters rows before the study sees them. The finish records `observed_window: null`, which means "all history up to the run's start". It is sticky: one call makes the window null whatever else was observed. It is never wrong, only less precise.
- A date outside a bounded side of the declared window raises `LedgerWindowError`. The window records the date first, because the study did read it.

### Variants and metrics

- **`run.variant(name, params=...)`** for each candidate the study scores or compares, declared before the scan starts and in scan order, except where the candidates depend on the data, such as bins below a fire-count floor, which are declared as they are scored (owner decision D2, 2026-12-25). A candidate is a rule, a policy, a model configuration, a `k`, a feature scored strong or weak, a bin scored best or worst, a cohort compared, a rival method, a hypothesis test, or a calendar cell labelled amplifier or anti-filter. A study that only breaks one rule's own results down (by tier, mode, hour or the like) records none.
  - A name must match `constants.VARIANT_RE`: letters, digits and `_ . : = + -`, at most 128 characters, starting with a letter or digit. When a candidate's own label does not, name it `<kind>-<ordinal>` in the study's scan order and put the label in `params`.
  - A repeat with the same params is a no-op. The same name with other params raises `LedgerError`. A name that holds a secret value is refused.
- **`run.metrics({...})`** takes the headline numbers the study already computes. They are for display only: no verdict reads them. The study's test asserts the metric _keys_, not their values.
- **A method that raises on bad input also marks the run failed**, so catching the exception does not hide it from the record.
- **A returned failure.** When `main` reports failure by returning a nonzero code rather than raising, call `run.mark_error("ExitCode", str(code))` before the block ends. `mark_error(error_type, message)` ends the run `error`; the first cause wins, so a later mark, or an exception raised after a mark, leaves the record naming the root cause.

### Attachments and the daily file

- **`run.attach(path)`** keeps a report or plot with the run, as it is at that call: the bytes are read then, and the finish uploads what was read.
  - The path must resolve to a file inside `docs/tmp/`, `ml/experiments/` or `ml/plots/` of the checkout running the code. A path that escapes through `..` is refused. A Windows drive letter in either case matches.
  - The name must match `constants.ATTACHMENT_NAME_RE`, not be `daily.parquet`, and not repeat one already attached.
  - At most 5 MiB a file and 25 MiB a run, else `AttachmentTooLarge`.
  - A `.md .txt .json .csv .tsv .html .yaml .yml .log` file is scanned for secret values. **`attach` refuses a secret in a file's name as well as in a text file's bytes**, with `SecretInAttachment` naming the variable.
  - **The finish scans again against the final secret set** (a secret that entered the environment mid-run counts): every attachment name, every text attachment's bytes and every variant name that has daily rows. A hit drops that file, or the whole `daily.parquet`, and ends the run `error`. The error's type is `SecretInAttachment` unless an earlier cause was already marked: the first cause wins, so a body that raised, or a `mark_error`, keeps its own type.
- **`run.require_attachable_dir(folder)`** first thing in the block, for a study whose report folder is an argument, so it never writes reports somewhere the ledger would then refuse to keep. The folder need not exist yet.
- **`run.add_daily(variant, frame)`** collects one declared variant's per-day results. The frame has exactly the columns `date`, `n_trades`, `sum_return_pct` and `n_wins`, and finish writes every row as one `daily.parquet` (at most 20 MiB) sorted by variant, then date. **`add_daily` keeps its own copy of the rows at the call**: a later edit of the caller's frame in place changes nothing. A [confirmatory](#confirmatory-runs) or [forward](#forward-runs) run must have it. No study calls `add_daily` yet, and nothing in `add_daily` itself limits it to such a run.

### The registry entry and the test

Each wired study has one entry in `registry.py`'s `STUDIES`, a `Study(slug, entry_files, modules, make_targets)`:

- **`slug`** is the study's name.
- **`entry_files`** are the files a person starts it from, as repo-relative posix paths.
- **`modules`** are the names a `python -m` call could use. `src.a.b` and `a.b` both name `ml/src/a/b.py`, `ml/src/a/b/__init__.py` or `ml/src/a/b/__main__.py`.
- **`make_targets`** are the `ml/Makefile` targets whose recipe runs an entry file.

Where the entry is checked and used:

- **`registry.require_registered(slug)`** is called by `research_run` and `scheduled_run` right after the slug's own check. A slug that is not in the registry raises `LedgerError` before the environment is read, a secret is scanned, the store is opened or a canary is written. A nightly child process is refused the same way.
- **`registry.study_for_entry(path)`** gives the study whose `entry_files` holds a path (repo-relative, or absolute under the checkout), or `None`.
- **Add the entry** in the commit that wires the study, with the study file and its tests.
- **The registry's own tests** check every entry: the slug matches `STUDY_SLUG_RE` and its key, each entry file exists and belongs to one study, each module name maps to one of its entry files, and each make target exists and its recipe names an entry file.
- **The entry-point tests** (`ml/tests/test_study_entrypoints.py`) start each entry file, and each module name, in a fresh interpreter with no pytest conftest. A file whose `src.` name the study also lists in `modules` (`src.a.b` for `ml/src/a/b.py`) is covered by its module case alone.
- **A test that needs a study of its own** registers a made-up one with `monkeypatch.setitem(registry.STUDIES, slug, Study(...))`.

Every test runs against an in-memory ledger: the conftest patches `store.open_store` and `envfiles.read_env_files` for the whole session, and its autouse `ledger_store` fixture gives each test a fresh store (`ledger_store.client` is the `FakeS3`, holding only the three lock canaries at the start). A test that needs the real `open_store` or `read_env_files` carries `@pytest.mark.real_ledger_store`. A test that asserts on ledger records calls `main()` itself, not through a module-scoped fixture, because each test starts with a fresh store: a module-scoped fixture's run lands in `ledger_fakes.HOLDER.fallback` instead, unless the fixture wraps the run in `ledger_fakes.own_ledger`, which gives it a store of its own. `ledger_fakes.runs(fake, slug)` returns each run's parsed start and finish (or `None`), oldest first.

The study's test calls `main()` and asserts, through `ledger_fakes.runs(ledger_store.client, "<slug>")`:

- exactly one run;
- finish status `ok`;
- `observed_window` equal to the fixture data's first and last date, or `None` for an all-history study;
- the expected variants, metric keys and attachment names.

A test that asserts `main(...) == <nonzero>` also asserts the finish status is `error`.

## The command line

Run it from `ml/src`, with the ml venv (`../.venv/Scripts/python` on Windows, `../.venv/bin/python` elsewhere):

```text
python -m research_ledger init
python -m research_ledger verify-lock
python -m research_ledger note <study> <run_id> --text "..." --author-kind {owner,claude,other}
python -m research_ledger list [--study SLUG] [--since YYYY-MM-DD]
python -m research_ledger report <study>
python -m research_ledger report --family <study>
python -m research_ledger init-signer --key <private key>
python -m research_ledger lock <plan file> [--key <private key>]
python -m research_ledger checkout <study> <plan_id>
```

Exit codes: `0` ok, `1` a check failed, `2` the ledger was unavailable or the usage was wrong. A usage error reads and writes nothing: every argument is checked before the store is opened. R2 credentials come from the environment, then from the repo's `.env` and `.env.local` files (a worktree reads the main checkout's files first).

- **`init`** writes the three lock canaries once, after the bucket's lock rule on `research-ledger/` exists. A repeat prints `already`.
- **`verify-lock`** checks, for each canary, that it is present and that a plain overwrite and a plain delete are both refused. Its probes are real writes: without the lock rule the overwrite probe may rewrite a canary with its own body, and the delete probe deletes it, so the run may then need `init` again. **A missing canary shows as one line** (`<key>: head: missing: run init`), not three: a probe over a key that is not there would create it, and the lock rule would then keep that object, so a missing canary is not probed.
- **`note`** adds a note under a run that exists, and exits 1 when its `start.json` is not there. A note explains a run, such as an abandoned or errored one. The text is redacted like any record. The author kind is self-declared, and with `CLAUDECODE=1` in the environment only `claude` is accepted (exit 2). The record carries `CLAUDECODE` too, for whoever reads the note.
- **`list`** prints one line per run, newest first, by the start object's time in R2:

  ```text
  <run_id>  <study>  <mode>  <status>  lock=yes|no  <YYYY-MM-DD HH:MM> CT  notes=<N>  <argv[0] basename>
  ```

  - The time is America/Chicago, and `--since` compares the Chicago date of that time.
  - The status is the finish record's. A run with no finish is `running` until 24 hours after its start (`constants.ABANDONED_AFTER`), then `abandoned`. That is what a run shows when its process died or its finish write failed.
  - `lock=` is the start record's `lock_verified`.
  - A record that fails its integrity check, or is not the JSON the helper writes, shows as `unreadable` in the fields it feeds. `list` still prints every other run, then exits 1. The word is decided where the value is read, so a script that is itself named `unreadable` is an ordinary run.
  - **An object that belongs to no run is counted, and the exit is 1.** That is a run folder with no `start.json`, a key under the prefix that is not `runs/<study>/<run_id>/...` with a real study slug and run id, or a name inside a run folder (a `start.json` or not) that the helper never writes. The helper writes `start.json`, `finish.json`, `files/<name>` (a name `attach` takes, or `daily.parquet`) and `notes/<run id>.json`; any other key in the folder is counted, such as `finish.json.bak`, `files2/x.md`, `files/a/b.md` or a note with a name that is not a run id's shape. After every run line, `list` prints one stderr line with the count and no key text: these are objects the helper never writes, so it is tampering or a bug, and the owner looks in the bucket. `--study` counts only the objects under that study's prefix. `--since` never narrows this count. The store leaves out exactly the three lock canaries (`constants.CANARY_KEYS`, so `runs/_lockcheck.json` is not counted) and lists every other key, so a forged key is counted even when it has a `_` segment or looks like a canary (`runs/_x/finish.json`, `runs/_lockcheck.json.bak`).
  - **`list` checks key names only.** A forgery that fits a name the helper writes is not flagged: a `files/<plain name>` that `finish.json` does not list, or a `notes/<run id>.json` the CLI did not write. The spec gives those to the transcript audit (its Phase 6a, not built yet), which detects them and does not prevent them. `list` does not look outside `runs/`: `report` counts the strays under `plans/`.
  - **An unfiltered `list` reads up to two records per run** (`start.json`, and `finish.json` when the run has one). `--study` and `--since` bound the reads, so use them once the log is long.
  - The command name is the one value that is not fixed by a pattern, so it is printed as ASCII with a backslash escape (`caf\xe9.py`). A redirected Windows console then cannot fail on it. Every other printed field is an ASCII slug, a word, a yes or no, a time or a number.
  - `list` and `report` read the ledger through one module, `records.py`: `list_runs` pages the listing once and reads no body, then `read_run` reads one run's records as that run is shown (`report` also reads the plan objects, through `scan_plans`). `list`'s output, order of reads and exit codes are as they were before `report` existed, with one exception: a finish whose status is the word `unreadable`, which the helper never writes, now counts as an unreadable record (the line shows `unreadable`, the stderr line counts the run and the exit is 1), so `list` and `report` agree about it. Before, `list` printed the same word and exited 0.

- **`report <study>`** prints every run behind a study, from the ledger alone, to stdout as UTF-8 bytes (a character UTF-8 cannot encode, such as a lone surrogate, is written as a backslash escape). The study must be in the registry (exit 2 otherwise, and nothing is read). **This is the interim check the owner asked for on 2026-12-27:** before any finding is traded, its study's `report` shows every run behind it and how many candidates they tried. Read the Summary first, then the runs.

  ```text
  # Research ledger report: <study>
  Built <YYYY-MM-DD HH:MM> CT from ledger objects only, by checkout <HEAD 12 chars>.

  ## Summary         runs by mode and status; distinct candidates tried; runs that need a note;
                     runs whose lock check failed; objects the helper never writes
  ## Plans           when the study has a plan object, or any study has one that does not
                     count (see "Plans in the report")
  ## Confirmatory runs with no plan      only when there are any
  ## Forward runs with no plan           only when there are any
  ## Candidates tried   | Variant | Runs that tried it | Distinct params | First run | Last run |
  ## Runs
  ### Run <i> of <n>: <run_id>      oldest first by the start object's time
  ```

  - **A run's section** lists its mode, status, start time (Chicago) and `lock_verified`; its argv; the git head with the modified and untracked counts; the declared window and the observed window (`all history up to the run's start` when the finish says `null`); seeds; the variants (count, then names); the metrics, under the label `display only: no verdict reads these`; the attachments with their sizes; the error type and message; the finish record's `forward` block when it has one (each candidate's state and counts, then the pending and stuck sessions and the fill error); and every note in full, with its author kind and time.
  - **A run that needs a note** is one that ended `error` or `interrupted`, or was `abandoned`, and has no note; an `incomplete` [forward run](#forward-runs) needs none. A run with no finish is `running` for 24 hours and `abandoned` after (the same rule as `list`), and its finish-fed fields read `no finish record`. A candidate is a variant name: the Summary counts each distinct name once, however many runs tried it, and the table gives the runs and the distinct sets of params behind each.
  - **Text from a record is untrusted, because whoever held the R2 key wrote it.** Notes, error messages, argv, variant names, metric keys and values and attachment names are all printed so they cannot forge a report line: every control character (an ESC or a carriage return included), format character (a bidi override) and line or paragraph separator is written as `\xNN` (`\uNNNN` past 0xFF, `\UNNNNNNNN` past 0xFFFF); a field on one line escapes the newline too; a note or an error message is printed with every line after a `>` and a space, so it can never start a heading or a field; and a code fence (used for plan text) is one backtick longer than the longest run of backticks in its body. The argv is also escaped to ASCII, as `list` escapes a command name.
  - **`unreadable` and the exit code.** A record that fails its integrity check, is not JSON, or holds a field the helper never writes shows `unreadable` in each field it feeds; the run still gets its section, and one bad record hides no other run. The exit is 1 when any run has an unreadable record or field, when the listing holds an object that belongs to no run (the same strays `list` counts, within this study's prefix), or for any of the plan problems in [Plans in the report](#plans-in-the-report). The report is printed first. A status or a mode the helper never writes (`done`, `weird`) is `unreadable` too. If R2 cannot be read part-way (exit 2), nothing is printed, because the summary needs every run.
  - **It reads one run at a time.** Each run's `start.json`, `finish.json` and notes are read, rendered and dropped, so memory holds one run's bodies plus the Summary's counts and the few facts of each run that families and verdicts need. When the study has a plan that counts, the other studies' runs are read the same way, for their families and holdout looks. A daily file is read for the confirmatory run a verdict or the forward candidates come from, for the forward verdict's run and for each later `ok` forward run compared with it. Picking a plan's forward candidates reads the finish of its counted confirmatory run a second time.

- **`report --family <study>`** prints a report on every study in the study's families, `<study>` first, each under `# Study <slug>` with the same sections as above, with one exception: a plan object that does not count, and whose study gets no section of its own, is listed once before the first study, under `## Plan objects that do not count`. A family's studies are those with a plan in it and those its plans name in `related_studies`. A study in no family is reported alone. The study must be in the registry.

### Signing and locking a plan

`init-signer` and `lock` are the owner's. With `CLAUDECODE=1` in the environment they exit 2 before they read anything. That is a tripwire: what makes a lock the owner's is the passphrase of the lock key. `ssh-keygen` asks for it in your terminal, and waits with no time limit. The prompt was tested in PowerShell, Git Bash and VS Code's integrated terminal (2026-12-28).

**The lock key.** Make an ed25519 key with a passphrase: the passphrase is what makes a lock the owner's. Never add the key to ssh-agent. `ssh-keygen -Y sign` signs with an agent's copy of a matching key without asking for the passphrase, so any program on the machine, a Claude session included, could then sign. Windows' OpenSSH agent service keeps added keys across reboots. `lock` and `init-signer` start `ssh-keygen` with `SSH_AUTH_SOCK` pointed at a path where no agent listens, so an agent holding the key can't sign in your place: a key with a passphrase always asks for it. Back up the key file and the passphrase offline. There is no recovery: `_signer/allowed_signers` is written once, so a lost key or passphrase means no new locks.

- **`init-signer --key <private key>`** stores the public half of the lock key, `<private key>.pub`, at `_signer/allowed_signers`, once. First it signs a probe with the private half and checks it against the line it is about to store, so a pair that does not match writes nothing. It prints `written <fingerprint>`, or `already <fingerprint>` when that key is stored. A different key exits 1: every plan is signed by the stored one, and it cannot be replaced.
- **`lock <plan file> [--key <private key>]`** signs a plan and writes it, once. The default key is `~/.ssh/research_lock`. From `ml/src` the plan file is `../plans/<study>/<plan_id>.yaml`, and it must be committed and pushed. The checks run in this order, and the first that fails exits 1, naming it, with nothing written:
  1. `HEAD` is read once. Everything after names that commit. A session that moves `HEAD` before check 5 gets the lock refused there; a move after it changes nothing.
  2. The plan file passes the policy, and matches its committed text.
  3. The plan holds no secret value.
  4. After `git fetch origin`, the commit is on `origin/main`.
  5. The plan file, every `code` path and the study's registered entry files are tracked at the commit and clean, and the holiday table (`nightly/src/calendar_nyse.py`) is clean, with `HEAD` still at that commit, so the files on disk are the ones being locked and check 9 reads the committed table.
  6. The commit has `ml/src/research_ledger/forward.py`, without which it could not run its own forward test. The file's presence is all this checks, so **lock only at the tip of `main`** (see [Forward runs](#forward-runs)).
  7. The study files import everything at the top. Every `.py` file of the `code` paths and every entry file, read as the commit holds it, imports nothing inside a function and opens `research_run` only inside one. An `import` or `from` statement counts, and so does a call to `__import__` or to anything named `import_module`. A lambda's body is a function body. A decorator or a default argument is not, unless its `def` is itself inside a function. A file that does not parse fails too. The refusal lists every problem, 20 lines at most and then `and <k> more`, such as `ml/src/example_study/run.py:41: imports my_settings inside evaluate`. Why: a confirmatory run compares what is loaded at [start check 6](#confirmatory-runs). A module imported later is compared only at the finish, after the held-back days were read, so a mismatch there uses them up.
  8. The plan id is unused, and `supersedes` names a plan of the same study.
  9. Both history windows end before today in New York, and the holdout holds at least `min_n` NYSE sessions. The holiday table (`nightly/src/calendar_nyse.py`) holds at least 2 × `n_sessions` sessions that open after the lock, the most a [forward set](#the-sets) may walk. A forward run reads the table as the locked commit holds it, so a table that ends too soon would refuse every later forward run; extend it on `main` first.
  10. A signer is stored, and every plan with a verified signature can be read.

  Then it prints the study, the plan id and the commit it is about to sign, and the family the plan would join, with this plan in it: its plans, `m` and the threshold, the holdout's state and the unpinned params. Every plan object that does not count, of any study, is listed as ignored under the report's warning; it blocks nothing. Then it asks for the plan id and then `yes`, signs, checks the signature against the stored signer, checks that redaction would leave the object as it is, and writes it. A plan id is used up only by a write.

- **`checkout <study> <plan_id>`** reads the plan object, verifies its signature, and checks out the locked commit, detached, at `.worktrees/research.<study>.<plan_id>` under the main checkout. It locks the worktree (`git worktree lock`), so the prune hook keeps it. A repeat prints the path; a worktree there at another commit exits 1. It writes nothing to the ledger and signs nothing, so a Claude session may run it. It links no data and no venv: `ml/data/` and the venvs live in the main folder. To run the study there, see [Confirmatory runs](#confirmatory-runs), [Forward runs](#forward-runs) and [Inputs in a frozen checkout](#inputs-in-a-frozen-checkout).

#### What lock check 7 does not cover

- **Files outside the scanned ones,** such as a shared helper under `ml/src/utils/`. Their imports inside functions are not checked, so one that imports a file the commit does not hold, such as a gitignored one, still fails only at the finish. A committed file imported late matches the locked commit, except under `constants.OUTPUT_PATHS` (such as `ml/experiments/`): the clean-tree check ignores changes there, so an edited or untracked `.py` in one can mismatch.
- **Other ways to import:** `exec`, `runpy`, `importlib.util.spec_from_file_location` with `exec_module`, `importlib.reload`, an `import_module` under another name (`from importlib import import_module as load`) or reached through `getattr`, and unpickling (`pickle` or `joblib` import the class's module).
- **A generator expression at module level** that is consumed later.
- **`research_run` is matched by name.** Under another name (`as rr`), or through a function that returns `research_run(…)` for the module to enter, a run at module level passes. No study does either.
- **A file edited during a run,** after it was loaded. The finish check reads the bytes on disk.
- **A Python with lazy imports** (PEP 810, planned for 3.15) would defer module-level imports. Revisit this check before the ml venv moves to one.

### Plans in the report

A **locked plan** is `plans/{study}/{plan_id}.json`: the plan's YAML, its `plan_sha256`, the git SHA it was locked at (`locked_sha`) and the owner's signature over the study, the plan id, `plan_sha256` and `locked_sha`. The lock time is the object's time in R2. The report prints each plan's YAML whole, in a fence, then its lock time, locked SHA and signature:

| Signature                        | Meaning                                                                                      |
| -------------------------------- | -------------------------------------------------------------------------------------------- |
| `verified`                       | the stored signer accepted it                                                                |
| `FAILED (<what>)`                | a field it covers is wrong, the body or the signer cannot be read, or the signer rejected it |
| `not checked (no signer stored)` | there is no public key at `_signer/allowed_signers`                                          |

**Only a plan that is `verified` and that this code can read counts.** Any other (`FAILED`, `not checked`, or `verified` but unreadable) adds nothing to any family, link or verdict, and is listed in **every** report, whatever its study, under "Plan objects that do not count", with its key, state, reason and text. Its body is unverified or unreadable, so nobody can know which family it would have joined: while there is one, each Summary and each `m` line warns that `m` may be understated, that a holdout shown `unseen` may have been seen and that a historical `pass` may really be a `capped-pass`, and the report exits 1. A related study counts only through a plan that counts, so without that plan its looks at a holdout drop out of the register. So one junk object under `plans/` makes every report exit 1, and since the lock rule refuses to delete it, it stays that way: that is the noise tampering should make. If `ssh-keygen` itself fails, the report ends with exit 1 naming it, rather than calling a plan failed.

A stored plan is read by `parse_plan` alone, not by today's policy, with one floor: `forward_candidates` at least 1, which every lock has required.

- **A family** is the plans that share a search, and so one bar. Two plans are linked when they are of the same study (so a plan and the one that supersedes it), when one names the other's study in `related_studies`, or when they share code: the plan's `code` paths and the files its confirmatory runs loaded, less `constants.INFRA_MODULES`. The report lists the family's plans, then `m`, the forward candidates of all of them, and the forward threshold `p ≤ 0.05 / m`.
- **`constants.INFRA_MODULES` may only shrink.** Families are computed by the checkout that runs, not at each plan's locked commit. Adding a module to that list would unlink the plans that share it and lower their `m`, loosening their bar after results are known. Removing one can only add links.
- **The holdout** is `seen`, `unseen` or `n/a` (no holdout), with every reason: it starts before the ledger epoch, or a run of the family read one of its dates and started before the plan's counted confirmatory run started. The plan's own accountable confirmatory runs are no look when their finish says `code_check` passed, or when they left none. Its forward runs start after its counted confirmatory run, so they are never a look at its own holdout. A forward run does read history from its tune start, so it can be a look at the holdout of another plan in the family. One limit: shared code links a run to a family only through the run's finish record, so a hard-killed run of a study outside the family and its related studies is invisible to the register even if it imported the family's code, and never counts as a look.
- **A confirmatory run is accountable** when it names this study and plan, has the locked `plan_sha256` and the locked SHA as its git head, ran on a clean tree and started after the lock. The **historical verdict** comes from the counted run, and from no other: the first accountable run to finish `ok` with `code_check` passed, by the time its `finish.json` landed in R2 (a tie goes to the earlier start, then the run id). A later finish never replaces it, however early that run started, so leaving a run to finish cannot change a result already seen. Its `daily.parquet` must be there, pass the store's integrity check and be the file the finish record lists. The verdict is printed with every number and each candidate's adjusted p; survivors are the verdict's own set, not a comparison of the printed p. A rule that bootstraps draws from the plan's first seed, so a plan of such a rule with no seed gets no verdict. It is computed by the checkout that runs, and the report says at which commit: the gate recomputes it at the locked one. Accountable runs that did not finish before the counted one, later or not at all, are listed as later runs, and flagged when their daily file differs.
- **Each plan that counts has a `#### Forward` part:** the forward candidates and the confirmatory run they came from, every [forward run](#forward-runs) that names the plan, and the forward verdict from the run that counts: the first accountable one to finish `ok` with `code_check` passed. That is one line per candidate with its label, its set and, unless it starved, n and p, then `k of c forward candidates passed at p ≤ alpha`. The report recomputes the sets from the plan's lock time, the calendar and that run's daily file, with the checkout that runs. It does not ask the fill check again. A forward run whose `start.json` names another run than the counted confirmatory one as the source of its candidates, or names none, is a problem, and if it is the run that counts the part says `forward verdict: not computed: run <id> took its candidates from run <x>, not the counted run <y>`. With the order above only a damaged or forged record can do that. The run the verdict would be read from also gives none when it records a variant that is no candidate or rival, lacks one, or records one with other params than the counted confirmatory run's: the part says `forward verdict: not computed: run <id> ...`, and no other run is taken instead. It also gives a verdict only when its own recomputation matches what the run recorded: each candidate's state, sessions with trades, trades and last session, and no session of a set among those the run recorded as pending. A calendar corrected after the run can move a set, so a mismatch, or a `forward` block that cannot be read, gives the same `not computed` line and is a problem. An accountable `ok` run that finished later is flagged when its rows for the candidates and rivals, on the sessions of the verdict's sets, differ: a flag, not a problem. The family lines add `k of c of this study's forward candidates passed`, where `c` adds up `forward_candidates` over the study's plans that count, so it can be more than the candidates those plans picked.
- **These add a problem (exit 1):**
  - a plan object that does not count, and an object under `plans/` that is not a plan (both in every report, whatever its study);
  - a confirmatory run that cannot be accounted for (no plan object, a different `plan_sha256`, a head other than the locked SHA, a dirty or unknown tree, or a start before the lock);
  - a historical verdict that cannot be computed (the report names the run and why);
  - a forward run the plan's [accountability rules](#forward-runs) reject;
  - a forward run that records a variant that is no candidate or rival, or a candidate or rival with other params than the counted confirmatory run's, whatever its status, or an `ok` or `incomplete` one that does not record every candidate and rival;
  - a forward run whose start names another run than the counted confirmatory one as the source of its candidates, or names none;
  - a forward verdict's run whose recomputed sets differ from what it recorded (a candidate's state, sessions with trades, trades or last session), or hold a session it recorded as pending, or whose `forward` block cannot be read;
  - forward candidates that could not be picked (one problem when the historical verdict already failed for the same run);
  - a forward verdict that cannot be computed;
  - a later `ok` forward run whose rows could not be compared;
  - a forward run under a plan that does not count, and a forward run with no plan object.

## Confirmatory runs

A confirmatory run is a study run under a locked plan, over the plan's history windows, and the only kind of run the historical verdict reads. Its study passes `research_run(..., plan="<plan_id>")`; no study does yet. Run it in the plan's research checkout with the main folder's venv:

```text
python -m research_ledger checkout <study> <plan_id>      # from ml/src
cd <main checkout>/.worktrees/research.<study>.<plan_id>/ml
<main checkout>/ml/.venv/Scripts/python src/<study file>.py <arguments>
```

The checkout holds no data and no env file: see [Inputs in a frozen checkout](#inputs-in-a-frozen-checkout).

**One run of a plan counts:** the first accountable one to finish `ok` with `code_check` passed, by the time its `finish.json` landed in R2. A later finish never replaces it, even from a run that started earlier, so a result you have seen stays the result. [Plans in the report](#plans-in-the-report) gives the rest.

Run a study under a plan with the repo venv, built from a Python that is not the distribution's own. A Debian or Ubuntu system Python is refused, and so is a venv made from one, because its `sitecustomize` lives in `/etc/python3.X/`, outside the roots the code check accepts.

**Before `start.json`**, each of these must hold, in this order. The first that does not raises `LedgerError`, and nothing is written:

1. `plans/{study}/{plan_id}.json` exists, reads as a plan object, and its signature verifies against the stored signer. So a plan object written without the owner's key never gives a confirmatory run.
2. This checkout's `ml/plans/{study}/{plan_id}.yaml` has the locked `plan_sha256`.
3. `HEAD` is the locked SHA.
4. No loaded module comes from outside this checkout and the interpreter's own install. This catches the main folder's edited `ml/src` reached through `PYTHONPATH`, `sys.path` or a `.pth` file. It also refuses whatever else loads from elsewhere, such as an editor's debugger or a package in the user site-packages folder. The refusal names the modules, never their paths.
5. The tree is clean outside `constants.OUTPUT_PATHS`.
6. The code check below passes on what is loaded by then. So a gitignored `.py` the study has already imported, a module from a nested worktree or a checkout with CRLF line endings is refused before the study reads anything, and no holdout is used up. A module first imported inside the run's body is compared at the finish only, after the data was read, so a mismatch there does use the holdout up: import everything at the top of the script. `lock` refuses a plan whose scanned files import inside a function ([lock check 7](#signing-and-locking-a-plan)), so their own imports happen at load.
7. The seeds are the plan's.
8. Every param the plan pins is there with the same value, and every other one is listed in `unpinned_params` (the study's own plan argument among them, when `params` is `vars(args)`). Values compare as canonical JSON, so `5` and `5.0` differ. The refusal names the key, never a value.
9. `declared_window` runs from the first day of the tune window to the last day of the holdout, or of the tune window when there is none.
10. With a holdout, the NYSE calendar covers it.
11. The lock check passes. An exploratory run only warns.

**During the run:**

- `run.variant` refuses a name past the plan's `max_variants`, and a name that is no rival past `max_variants` less the number of rivals. So a skipped rival's place cannot go to one more candidate.
- The study calls `run.add_daily` for its variants. With a holdout, every variant needs a row for every holdout session, a session with no trades included (`n_trades` 0, `sum_return_pct` 0, `n_wins` 0).

**At finish** the run ends `error` in these cases. A body that raised, or a `mark_error`, keeps its own type.

| Type              | When                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------ |
| `CodeNotLocked`   | the code check did not pass                                                          |
| `MissingDaily`    | the run has no daily rows                                                            |
| `DailyIncomplete` | a holdout session has no row for a variant, or a rival or every candidate is missing |

**The code check** passes when every repo file loaded as a module can be read and is in the locked commit byte for byte (`git ls-tree`), and no module came from outside (start check 4). `.gitattributes` forces LF for `.py` files, so that a checkout's bytes are the ones git stored. The check runs at the start (check 6), and again at finish, whether the body returned or raised, because a study can import a module mid-run. `finish.json` holds `code_check`, the finish's result: `passed`, `failed: <what it named>` or `could not check: <exception type>`. When it is not `passed`, `daily.parquet` is not uploaded. When git could not answer, its message goes to stderr.

A nightly child refuses `plan`: the nightly parent never runs one.

## Forward runs

A forward run is a study run under a locked plan, judged only on sessions that had not opened when the plan was locked. Its study passes `research_run(..., plan="<plan_id>", forward=True)`; no study does yet, and `forward=True` without `plan` raises. It runs from the same research checkout as a [confirmatory run](#confirmatory-runs), with the same commands.

### When it may start

Only once the plan has a counted confirmatory run: the first accountable one to finish `ok` with `code_check` passed, which no later finish replaces. A plan with no holdout needs it too (F3). That run fixes the candidates before any forward session is read.

A forward run passes start checks 1 to 8 of a confirmatory run, then these in place of 9 and 10, then the lock check, which refuses it too. As there, the first that fails raises `LedgerError` and nothing is written.

1. The plan's fill check is one this checkout knows.
2. `declared_window` starts at the first day of the tune window.
3. It has an end, and the 16:00 New York close of that date has passed. A weekend or holiday end passes once its own 16:00 has. The report puts the same test to the run. 16:00 is late for a half day, and so errs toward waiting.
4. There is a counted confirmatory run, the candidates can be picked from it, and its record gives the params of every candidate and rival.
5. The [fill check](#fill-checks) runs over the eligible sessions. If it cannot, the run is refused with the reason; any other failure of it refuses the run with the error's type, never its text. Nothing is written and no session is looked at.

### The window and the sessions that count

The window starts at the tune start (F18), so the study can read the history its features need, such as a 20-day average. Only the **eligible** sessions count: the NYSE sessions in the window whose 09:30 New York open is strictly after the plan object's lock time in R2. A lock made during a session leaves that session out. A daily row from before the lock is kept in `daily.parquet` and enters no set. The sessions are read from the lock's day, not the tune start, because the holiday table covers only 2025 to 2028.

### Variants, rows and arguments

- **A forward run records the candidates and the rivals, and nothing else** (F6): `run.variant` refuses any other name, and fails the run, so nothing new is tried on forward sessions. The candidates come from the counted confirmatory run's recorded variants, rivals aside. With a holdout, the `forward_candidates` of them with the smallest historical p go forward, or all of them when there are fewer (a result below its minimum n ranks as p = 1.0, and ties go by name). With no holdout, all of them do.
- **A variant's name must mean the same rule in every run of the plan.** A forward run records each candidate and rival with the params the counted confirmatory run recorded for it, and `run.variant` refuses other params and fails the run. Params compare as canonical JSON, so key order does not matter and `5` and `5.0` differ.
- **A study records `run.forward_variants` in forward mode.** It maps each name to those params, candidates in pick order and then rivals in the plan's order, and is `None` in any other run. Each read is a fresh copy, and holds the values as the record does: a tuple comes back as a list, a date as its text, a non-finite float as `None`, and text holding a secret of the environment as `[redacted:<NAME>]`, so a param must never hold one. Record each with its params, and build its rule from them: `for name, params in run.forward_variants.items(): run.variant(name, params=params)`. `report <study>` also prints the candidates under the plan's Forward part, before the first forward run too.
- **Every candidate and rival needs an `add_daily` row for every eligible session,** a session with no trades included, past the end of its set too.
- **Every argument that differs between the confirmatory run and the forward run goes in `unpinned_params`,** never in `params`: a mode flag or a window date, for example. A study passes all its arguments, and one that differs from a pinned value refuses the run, weeks after the lock, when only a superseding plan can change it.

### Lock only at the tip of `main`

Run `git fetch` and lock with `HEAD` equal to `origin/main` (F9). `lock` does not check this: [lock check 4](#signing-and-locking-a-plan) asks only that the commit is on `origin/main`, and check 6 only that it holds `forward.py`. A forward run executes the locked commit's code, and some commits from while forward mode was being built hold `forward.py` without the whole mode. A plan locked at one would have a forward run that does not start, or one that finishes without the forward checks, and a locked plan never moves to another commit.

### The sets

Each candidate has a set of its own (F2), built by walking the eligible sessions in order. The set is:

- **complete**, and ends, at the first session where it holds at least `n_sessions` sessions with trades and at least `min_trades` trades. A session with no trade stays in the set and does not count toward `n_sessions`.
- **starved**, and ends, at 2 × `n_sessions` eligible sessions without both. No rule runs on it, and the candidate's verdict is `inconclusive`.
- **growing** until one of the two happens.

### Fill checks

The plan's `windows.forward.fill_check` names what must be settled before a session counts ([the checks](../../plans/README.md#fill-checks)). The helper asks twice, each time with one read-only count on `lottery_finder_fires` over all eligible sessions: at the start, before the study reads anything, and at the finish, when no row is missing. A session pending at either one is pending. `final-at-close` asks nothing. Why both (F20): a run that starts while the last session's fires are provisional and ends after a tape pass has settled them would otherwise count the provisional values. The queries may run at night: the owner allows them to wake the database (F14). `start.json` lists the start's answer (`forward.pending_at_start`), and the `forward.pending` of `finish.json` lists both.

**A study that reads an export (a `data_dir` argument) must take it after the tape pass has settled the sessions.** Neither query can see an export, so one taken earlier can hold provisional values that no check will find.

A session is **settled** when every fire it has carries the check's stamp: `outcome_tape_version` 1 or more, or for the flow column `inversion_version` 2 or more. A session with no fire is settled. Settled is not the same as "has a value": a fire the Full Tape pass cannot price is stamped even when its outcome stays NULL, and a value written the same evening is provisional and carries no stamp. A session that is not settled is **pending**. Two more things move a stamp:

- A hand-run Bot-EOD pass also writes `inversion_version = 2`, and the tape's flow pass then skips that fire. So a Bot-EOD flow value counts as settled.
- A tape day that is landed again has its `outcome_tape_version` cleared, so a settled session can be pending again. The counted run's rows stand regardless.

A session still pending at the finish's own query, with 10 or more eligible sessions after it, is **stuck**: the finish prints it on stderr and lists it in `finish.json`. One that was pending at the start alone has settled, so it is not stuck, and a run that ends `incomplete` for it is simply run again. When the finish's query fails, no session is called stuck. Nothing is counted on unsettled data, so no run with a set that reaches a stuck session can end `ok` until a pass stamps that session. If none ever will, the way out is a superseding plan, whose eligible sessions start after its own lock (F15).

### How a forward run ends

| Status        | When                                                                                                                                                                                                                                                                                     | For the verdict                                    |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `ok`          | every candidate's set is complete or starved, and no session of a set was pending at the start or the finish                                                                                                                                                                             | can count                                          |
| `incomplete`  | a set is growing, a session of a set was pending at either query, or the finish's fill check could not run (`FillsUnavailable`; stderr gives the reason, `finish.json` only the type)                                                                                                    | never counts and needs no note; run it again later |
| `error`       | the code check did not pass (`CodeNotLocked`); a candidate or rival is not recorded, or lacks a row for an eligible session (`DailyIncomplete`); the finish's fill check failed in another way (its error type); or the body raised or marked an error, a refused `run.variant` included | never counts; needs a note                         |
| `interrupted` | a `KeyboardInterrupt` with nothing else wrong; one that left rows missing, or hit the fill check, ends `error` with the type `KeyboardInterrupt`                                                                                                                                         | never counts; needs a note                         |

**One forward run counts:** the first accountable one to finish `ok` with `code_check` passed, by the time its `finish.json` landed in R2 (a tie goes to the earlier start, then the run id). A later finish never replaces it and changes no verdict, even from a run that started earlier. A forward run is accountable when it passes the confirmatory test (this study and plan, the locked `plan_sha256`, the locked SHA as head, a clean tree, a start after the lock), and it also started after the counted confirmatory run had finished and after the close of the end it declared.

The verdict is per candidate: the plan's rule and thresholds run on the candidate's set, with the rivals on the same sessions. It is `pass` when the result has the rule's minimum n and p ≤ 0.05 / m, `fail` otherwise, and `inconclusive` when the set starved. m is the family's at the time the report is built, so a plan locked into the family later can turn a `pass` into a `fail`.

### A worked example

A plan has `n_sessions` 40 and `min_trades` 30. A candidate trades on 25 of the first 50 sessions and 14 of the next 30. It has 39 sessions with trades at session 80, so its set starves there and the verdict is `inconclusive`. It has trades enough (39 sessions with trades hold at least 39 trades, over the floor of 30), but it is one session with trades short of 40, and session 80 is 2 × 40. Until session 80 that set is growing, so no forward run of the plan can end `ok`, and the verdicts of the plan's other candidates wait too (F2).

## Inputs in a frozen checkout

Confirmatory and forward runs run in the plan's research checkout, which holds the tracked files of the locked commit and nothing git ignores: no venv, no `ml/data/`, no `.env` file.

- **Run the study from the checkout's `ml/` with the main folder's venv** (the commands are under [Confirmatory runs](#confirmatory-runs)).
- **A study wired for plans takes every gitignored input as an argument listed in `unpinned_params`** (F10): its data folders, and an env file for its own database reads. Name one of the main folder's two, `.env` or `.env.local`: redaction already reads both, so it knows their values.
- **The ledger needs no such argument.** It reads the R2 credentials, and the fill check reads `DATABASE_URL`, from the environment, then from the main checkout's env files.
- **Never link the main folder's `ml/data/` into the checkout.** Removing or pruning a worktree acts on what it holds.

## Child mode (the nightly parent)

The nightly report step runs each report script as a **child process**, and records the run itself, from the parent, as mode `scheduled` (`scheduled_run`). The child must not record a second run, so it runs in child mode. Two variables control it. They are internal and are not configuration: no operator sets them and no deploy configures them.

- **`RESEARCH_LEDGER_PARENT_RUN`** holds the parent's run id. While it is set, `research_run` records **nothing** in R2: it validates what the study tells it as a recorded run does, says on stderr that the parent records it, and uses the parent's run id. The secret scan leaves this variable alone while it holds a run id (`redact._is_non_secret`): a run id is no secret, and a scan that took it for one would blank the summary's `parent_id`. A value that is no run id is a secret, whatever the name. The other variable needs no exemption: the summary never holds the file's path.
- **`RESEARCH_LEDGER_CHILD_SUMMARY`** names a file. At exit the child writes its summary there, through a temporary file and a rename, for the parent to read back with `Run.adopt_child_summary`. The rename replaces whatever file the path names, so a Claude session that set this variable, together with the first, would make the child overwrite a file of its choosing. The summary has seven fields, `{schema, parent_id, observed_window, all_history, variants, metrics, error}`. **`parent_id`** is the run id the child was given, and the parent refuses a summary that names another run (a stale file, or another run's), as `ChildSummaryInvalid`. **`error`** reaches the parent's `mark_error`, so a child that catches its own `LedgerError` still shows `error` in the parent's finish record. The child's variants, window and metrics merge into the parent's run. The child writes the file, so the parent trusts nothing about it: it opens it without following a link or waiting on a pipe, refuses anything but a regular file, reads at most 64 MiB (`constants.SUMMARY_MAX_BYTES`), and refuses an error `type` over 200 characters. Each refusal is a `ChildSummaryInvalid` that merges nothing.

**A Claude session must never set either one.** With the first set, a local run records nothing: the study runs and reports with no start and no finish, and the ledger exists so that no run can quietly hide what it tried. Tests set them with `monkeypatch` or in a subprocess env, never in a shell.

## The records

Every record is canonical JSON (`sort_keys`, no spaces, `ensure_ascii=False`, `allow_nan=False`) in UTF-8, written once with `If-None-Match: *` and a `sha256` metadata value. The owner's public key (`_signer/allowed_signers`) is the exception to the JSON: it is one ssh allowed-signers line. Times are UTC ISO-8601 ending in `Z`. Keys sit under `research-ledger/`:

```text
runs/{study}/{run_id}/start.json
runs/{study}/{run_id}/finish.json
runs/{study}/{run_id}/files/{name}                   (attachments, and daily.parquet)
runs/{study}/{run_id}/notes/{note_id}.json           (a run id's shape: mint_run_id)
runs/_lockcheck.json                                 (a canary, beside the runs)
plans/{study}/{plan_id}.json                         (a locked plan, beside runs/)
_signer/allowed_signers                              (the owner's public key, beside runs/)
```

A run id is `20261222T231500123Z-1a2b3c4d`: UTC to the millisecond, then four random bytes. `constants.RUN_ID_RE` takes ASCII digits only (`[0-9]`, not `\d`), as the store's key pattern does.

```text
start.json   {schema, run_id, study, mode, argv, params, declared_window: {start, end},
              seeds, git: {head, modified, untracked}, python, hostname, claudecode,
              railway_deployment_id, lock_verified, client_time_utc}
finish.json  {schema, run_id, study, status, error: {type, message} | null, metrics,
              variants: [{name, params}], observed_window: {start, end} | null,
              modules: {repo-relative path: git blob sha1}, attachments: [{name, size, sha256}],
              client_time_utc}
note         {schema, study, run_id, text, author_kind, claudecode, hostname, client_time_utc}
```

- `mode` is `exploratory` for a study run, `confirmatory` or `forward` for a study run under a locked plan, and `scheduled` for a nightly parent.
- A confirmatory or forward run's `start.json` also holds `plan_id` and `plan_sha256`, and its `finish.json` holds `code_check`. The other modes' records have none of the three.
- A forward run's records also hold a `forward` block each. In `start.json` it is `{locked_at_utc, counted_run_id, candidates, pending_at_start}`, the last being the eligible sessions the fill check left pending before the study read anything. In `finish.json` it is `{eligible_through, fill_check, candidates: [{name, state, with_trades, trades, last_session}], pending, stuck, fill_error}`, and it is absent when a candidate or rival is not recorded or lacks an eligible session's row.
- `seeds` is a list, or `null`. `railway_deployment_id` is `RAILWAY_DEPLOYMENT_ID` or `null`.
- Each `git` field is read from the checkout the package sits in, never the current folder, and is the string `"unknown"` when git cannot answer (as in the nightly image).
- `lock_verified: false` means the lock check found a key that could be overwritten. The run still goes ahead, with a warning on stderr; run `verify-lock`.
- `status` is `ok`, `error` or `interrupted`, or for a forward run also `incomplete`. **An `interrupted` run (a `KeyboardInterrupt`) carries an error object** too, `{type: "KeyboardInterrupt", message}`, as an `error` run does. The message is redacted, then cut to 2000 characters.
- **`modules` hashes the bytes on disk.** It lists every repo file loaded as a module (outside `.venv` and `site-packages`) with the sha1 git would give a blob holding exactly those bytes (`git hash-object --no-filters`). On a CRLF checkout the bytes on disk are not the bytes git stored, so the hash can differ from git's blob. It is for review. Only the code check of a confirmatory or forward run compares these hashes with git, with the locked commit's.
- `attachments` lists only the files that landed in R2. A file that fails to upload ends the run `error`, and the finish is still written.
- A finish that cannot be written leaves the run with a start and no finish: `list` shows it `running`, then `abandoned`. The study's own exception, if it raised one, still propagates, with a note that the finish is missing. A clean body raises the failure instead (`LedgerUnavailable` when R2 was the cause).
