# Pin the Railway Python services to exact package versions

**Status:** Proposed 2026-12-02. The owner asked for the Dependabot backlog to
be cleared and left the choice between pinning and pushing the open
minimum-version PRs to the author ("whichever you prefer"). This doc is that
choice. The compile step (Design 1) was picked by the author under that
delegation; the owner may veto it, in which case the fallback under
"Alternative" applies. Two spec reviews (the cap) ran on 2026-12-02; their
findings are settled in this doc. Still open: Q4 (owner).

## Goal

Make `sidecar`, `uw-stream` and `nightly` install exactly the package versions
that run today, so a Railway build can only change a package when a commit
changes its pin, while keeping the deliberate version caps the files carry.

## Background

- `sidecar/requirements.txt` and `uw-stream/requirements.txt` are mostly open
  floors (`websockets>=14.0`, `numpy>=1.26.0`) with a few deliberate caps and
  pins carrying rationale comments (`sentry-sdk>=2.0.0,<3`,
  `scikit-learn==1.8.0`, `duckdb==1.5.6`, `asyncpg==0.32.0`).
  `nightly/requirements.txt` is capped ranges (`numpy>=2.4.4,<2.5`,
  `duckdb>=1.5.6,<1.6`). None pins transitive packages, and there is no
  lockfile. (`ml/requirements.txt` mixes exact pins and ranges; it is not
  deployed and is out of scope.)
- Each Dockerfile copies `requirements.txt` and runs `pip install` before it
  copies the code (`sidecar/Dockerfile` lines 11–12, `uw-stream/Dockerfile`
  7–8, `nightly/Dockerfile` 16–17). A code-only build can reuse the cached
  install layer. A changed requirements file, a new `python:3.12-slim` base
  image or an evicted build cache re-resolves every package to its newest
  allowed version. So any build can move a live service's packages, and a
  requirements change always does.
- Nine open Dependabot PRs only raise floors: #270, #272, #275, #276
  (sidecar), #278, #288, #289, #290, #292 (uw-stream). Every runtime floor
  they ask for is already met by what runs today. Pinning supersedes them.

## What runs today

From each service's last Railway build that ran `pip install`. The later
non-skipped builds reused that cached layer; their build logs have no install
line. Railway project `Theta-Options`, environment `production`.

| Service | Deployment (build) | Built | Packages |
|---|---|---|---|
| uw-stream | `a0dedc6c-9b9c-47d1-944c-09c675048ac4` | 2026-11-25 02:26 UTC | 22 |
| sidecar | `ef2f483e-d065-4a2d-a208-c40d40d6a266` | 2026-11-25 02:27 UTC | 28 |
| nightly | `589149a6-85ff-49d0-b4ff-2c6b100b441d` | 2026-11-24 21:01 UTC | 37 |

The full lists are each build's "Successfully installed" line (Railway MCP
`get-logs`, `types: ["build"]`, `filter: "Successfully installed"`). Versions
that matter here: uw-stream `websockets 17.4`, `pydantic 2.14.4`,
`sentry-sdk 2.76.0`; sidecar `numpy 2.5.5`, `pytz 2026.6`, `xgboost 3.4.1`,
`shap 0.54.1`, `scikit-learn 1.8.0`; nightly `numpy 2.4.6`, `polars 2.2.0`,
`duckdb 1.5.6`, `matplotlib 3.10.9`.

## Design

1. **Two files per service.**
   - `requirements.in` is today's `requirements.txt`, unchanged: its ranges,
     caps, pins, markers and every rationale comment on its line. People edit
     this file.
   - `requirements.txt` is generated from it with
     `uv pip compile --universal --python-version 3.12 requirements.in -o requirements.txt`
     (uv is installed on the dev box). It pins every package, transitive ones
     included, and writes platform markers itself, for example
     `nvidia-nccl-cu13==2.32.6 ; sys_platform == 'linux'` (xgboost 3.4.1
     requires it only on Linux) and `colorama==… ; sys_platform == 'win32'`.
   - The first compile must reproduce today's versions. Pass the build-log list
     as a constraints file (`-c`, not committed) and set the header with
     `--custom-compile-command` to the plain command above, so the header shows
     the command a person or Dependabot re-runs. Then re-run the plain command
     once: it drops the `# via -c constraints.txt` notes that would point at
     the uncommitted file and keeps every pin (checked in the spec review). The
     review checked that `uv pip compile --universal --python-version 3.12
     requirements.in -c <log set>` gives Linux sets equal to each build log;
     the only extra lines are `tzdata ; sys_platform == 'win32'` (uw-stream)
     and `colorama ; sys_platform == 'win32'` (sidecar).
   - Compile with Python 3.12 (the images). Sidecar CI runs 3.13; the 3.12 set
     resolves there identically. `psycopg2` 2.9.13 has no Linux wheel and is
     built from its sdist, as today (CI and the image have `libpq-dev`). Pip
     builds it in an isolated environment with the newest `setuptools`, so that
     build tool is the one thing still resolved fresh on each build.
2. **Install exactly the file, and check it.** Each Dockerfile installs with
   `pip install --no-cache-dir --no-deps --prefix=/install -r requirements.txt`,
   and the final stage runs `python -m pip check` after copying `/install`
   (before any `USER` switch). A lock missing a dependency, or holding a pair
   that doesn't fit (`pydantic` needs one exact `pydantic-core`), fails the
   build. Railway then keeps the current deployment.
3. **Dev requirements keep ranges.** `requirements-dev.txt` (`-r
   requirements.txt` plus test tools) affects only CI and local tests. Apply
   #289 (`pytest>=9.2.0`) and #290 (`pytest-asyncio>=1.5.0`) in
   `uw-stream/requirements-dev.txt`, and add
   `asyncio_default_fixture_loop_scope = "function"` to
   `uw-stream/pyproject.toml` `[tool.pytest.ini_options]` (uw-stream has no
   async fixture broader than function scope).
4. **Dependabot.** In `.github/dependabot.yml`:
   - Switch `/sidecar` and `/uw-stream` from `pip` to `uv`, and add `/nightly`
     as `uv`. Dependabot's uv updater regenerates uv-compiled requirements
     files, reading `--universal` and `--python-version` back from the header
     (`dependabot-core` `uv/lib/dependabot/uv/file_updater/compile_file_updater.rb`,
     `uv_compile_options_from_compiled_file`). `/ml` stays on `pip`.
   - Keep Dependabot's default versioning strategy. For these app folders
     (no `[project]` table) it is `BumpVersions`, which raises a `>=` floor to
     the new version and moves a `<X` cap up (dependabot-core
     `Python::UpdateChecker#requirements_update_strategy`,
     `bump_upper_bound_less_than`). Raising a floor is harmless, since the lock
     pins the version anyway. Moving a cap is not, so:
   - `ignore` rules mirror every cap and deliberate exact pin in the three
     `requirements.in` files. A cap below the next minor (`numpy<2.5`,
     `pandas<3.1`, `matplotlib<3.11`, `duckdb<1.6`, `httpx<0.29`,
     `psycopg2-binary<2.10`, ...) ignores `version-update:semver-minor` and
     `version-update:semver-major` for that package. A cap below the next major
     (`sentry-sdk<3`, `pyarrow<24`, `polars<3`, `boto3<2`, ...) ignores
     `version-update:semver-major`. An exact pin with a rationale comment
     (`scikit-learn==1.8.0` in `/sidecar`, which moves with `/ml` because the
     calibrators are pickled on 1.8.0; `duckdb==1.5.6`; `asyncpg==0.32.0`)
     ignores patch, minor and major updates, so it moves only by hand; `/ml`
     ignores `scikit-learn` the same way, so neither folder's pin moves alone.
     The builder lists the ignores from the
     files as they are and adds no cap that the file doesn't have. With these,
     the caps and the nightly image-layout test (Phase 3) stay as they are.
   - One group per directory for minor and patch updates
     (`update-types: [minor, patch]`, `exclude-patterns: ["ruff"]`), so routine
     updates arrive as one weekly PR per service, a major as its own PR, and a
     `ruff` cap bump as its own PR. The dev files' ruff comment promises that
     new lint findings arrive in a ruff bump PR, not in an unrelated change.
5. **Docs.** Each service README gets a short "Dependencies" section:
   - To change a range, edit `requirements.in` and re-run the command in
     `requirements.txt`'s header. That keeps every other pin; to move one
     package within its range, add `-P <package>`.
   - Run the service's tests; the Dockerfile installs the file with
     `--no-deps`, and `pip check` fails a build whose file is incomplete.
   - Land a change on main at the service's safe time, because a push
     redeploys it: `sidecar` and `uw-stream` after 15:00 CT, `nightly` outside
     07:15–12:30 UTC. This holds for an applied Dependabot PR too. The repo
     applies those on main instead of merging them on GitHub, and the pre-push
     hook guards only local pushes.

   CLAUDE.md's three service descriptions (the `sidecar/`, `uw-stream/` and
   `nightly/` entries under Architecture, which say "Own requirements.txt")
   change to name `requirements.in` as the edited file and `requirements.txt`
   as the uv-compiled lock.

## Phases

All files change in one worktree off `origin/main`. One `npm run review` seals
the tree, then one commit per phase by path. Nothing pushes before 15:00 CT
(owner rule for `sidecar/` and `uw-stream/`). The nightly commits also push
outside 07:15–12:30 UTC (its Dockerfile is a watch path).

1. **uw-stream** (5 files): `requirements.in` (new), `requirements.txt`,
   `requirements-dev.txt`, `pyproject.toml`, `Dockerfile`.
2. **sidecar** (3 files): `requirements.in` (new), `requirements.txt`,
   `Dockerfile`.
3. **nightly** (4 files): `requirements.in` (new), `requirements.txt`,
   `Dockerfile`, `tests/test_image_layout.py`. That test
   (`test_requirements_pin_the_report_dependencies`, `REPORT_REQUIREMENTS` at
   line 60, checked at lines 186–191) asserts the literal lines
   `duckdb>=1.5.6,<1.6` and `matplotlib>=3.10.8,<3.11` in `requirements.txt`.
   It changes to assert those capped lines in `requirements.in`, and exact
   `duckdb==` and `matplotlib==` pins inside those caps in `requirements.txt`.
4. **Dependabot** (1 file): `.github/dependabot.yml`.
5. **Docs** (5 files): `uw-stream/README.md`, `sidecar/README.md`,
   `nightly/README.md`, `CLAUDE.md` (the three service entries), and this spec
   itself, which is untracked in the main folder until this phase commits it.
   Delete the main folder's untracked copy before pushing, or the post-push
   fast-forward of the main folder stops on it.
   **Review fixes** (two commits, added by the code review): the exact-pin
   ignores also take patch updates, and `/ml` ignores `scikit-learn`
   (`.github/dependabot.yml`, this spec); comments that still sent readers to
   the generated `sidecar/requirements.txt` point at `requirements.in`
   (`sidecar/src/archive_query.py`, `ml/README.md`, `ml/requirements.txt`),
   and the `uw-stream/Dockerfile` comment on wheels is corrected.
6. **After push (no files):** verify (below), close the 9 PRs with a comment
   naming the commits, remove the `.worktrees/dependabot-batch` worktree, and
   delete its branch `chore/dependabot-batch-2026-12-02`, whose two unpushed
   floor commits (`ed05ff2c5`, `f4ef5bfeb`) this supersedes (`git branch -D`
   is an ask rule, so the owner approves it at the prompt).

Phase 3 keeps nightly on today's `matplotlib 3.10.9`, behind its `<3.11` cap,
even though today's commit `7c96e309e` moved `ml/requirements.txt` to
`matplotlib==3.11.2`. The goal is to change nothing that runs. Moving nightly
to 3.11.x is a separate, tested change (Q4).

## Verification

Before commit:

- For each service, the lines of `requirements.txt` that apply on Linux x86_64
  with Python 3.12 (markers evaluated) equal that build's log set, compared
  case-insensitively with `-` and `_` treated alike. Lines for other platforms
  (such as `tzdata; sys_platform == "win32"`) are excluded from the comparison.
- A fresh Windows venv installs each service's `requirements-dev.txt`, and each
  suite passes:
  `npm run review:sidecar`, uw-stream's `ruff` and `pytest` as CI runs them,
  nightly's `pytest` (including the updated image-layout test).
- If Docker is available on the box, `docker build` each image and confirm the
  `pip check` step passes; if not, say so, since the Railway build is then the
  first run of the new Dockerfile lines.
- `npm run review` green.

After push (each service rebuilds, because its requirements file changed):

- Each build log's "Successfully installed" set equals the Linux set of its
  `requirements.txt`, and the `pip check` step passed.
- uw-stream: `/healthz` (`uw-stream/src/health.py` line 273) answers HTTP 200
  with `ok` or `ok_market_closed`. It reports `starting` for 300 s after a
  deploy; any channel's message counts as activity, so `futures_trades` keeps
  it `ok` until 16:00 CT and from 17:00 CT. New `futures_bars` rows after the
  17:00 CT futures reopen; new `ws_option_trades` and `ws_flow_alerts` rows
  after the next 08:30 CT open. No new Sentry errors.
- sidecar: `/health` and `/takeit/health` answer OK.
- nightly: its next 07:15 UTC run completes (the `nightly-tape` cron monitor).
- CI's Sidecar, uw-stream and nightly quality gates pass on the pushed commits.
- Dependabot: run "Check for updates" for the three `uv` entries (Insights,
  Dependency graph, Dependabot) and confirm each job finishes without error.

Rollback: Railway's rollback to the previous deployment is the real restore.
Reverting these commits brings back the old floor files, which re-resolve to
the newest versions, not to today's set.

## Data dependencies

None: no tables, migrations, env vars or external APIs.

## Alternative (if the owner vetoes the compile step)

Freeze-style exact pins written by hand from the build logs, one file per
service, with each rationale comment kept on its line and the platform markers
copied from the parents' metadata; the same `--no-deps` and `pip check`
Dockerfile lines; Dependabot stays on `pip` with the same groups and `ignore`
rules. It works, but a person must find new transitive packages when adding or
upgrading one, and Dependabot bumps coupled pins (`pydantic` and
`pydantic-core`) one at a time, which `pip check` then rejects.

## Open questions, with default picks

- **Q1.** Pin with hashes (`--generate-hashes`)? Default: no. Hashes guard
  against a tampered upload but make every hand edit harder, and the pins
  already stop silent upgrades.
- **Q2.** Pin the base image (`python:3.12-slim`) to a patch version or digest?
  Default: no. Its patch releases bring security fixes, and with exact pins a
  new base image reinstalls the same versions.
- **Q3.** What if a Dependabot `uv` job fails on these directories? Switching
  them to `pip` is not a safe fallback: with a `requirements.in` present, the
  pip updater regenerates `requirements.txt` with `pip-compile` on its Linux
  runner (`pip_compile_file_updater.rb`). pip-compile has no `--universal`, so
  the Windows-only lines (`tzdata`, `colorama`) would drop out and uw-stream's
  Windows tests would break. Default: fix the `uv` configuration; if it can't
  be fixed, remove the three entries and upgrade by hand with the header
  command and `-P <package>`.
- **Q4 (owner).** Should nightly move to `matplotlib 3.11.x` to match the ml
  pin? `ml/src/whale_plots.py` and `ml/src/takeit_drift_monitor.py` ship in
  the nightly image, and since `7c96e309e` the ml CI tests them on 3.11.2 while
  nightly runs them on 3.10.9. Default: keep 3.10.9 in this change, which
  changes nothing that runs, and move nightly to 3.11.x as its own change
  (raise the cap in `nightly/requirements.in`, re-compile, update the
  image-layout test, run nightly's tests).
