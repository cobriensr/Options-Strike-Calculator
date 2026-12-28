# Tooling gate area Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a commit that changes only `.claude/hooks/`, `.claude/scripts/` or `.claude/settings.json` runs Prettier and a new syntax check in the small lane instead of a full gate. Every full gate, `app` gate and CI run also runs the syntax check.

**Architecture:**

- **The check:** a new `tooling-syntax` check (a pure-ish library plus a CLI, on the `build-output` model) parses every tooling file in the working tree with the right tool: `bash -n`, `node --check`, a Python `compile()` or `JSON.parse`.
- **Where it runs:** it joins `review:steps` and CI's `checks` job as a twelfth segment, and the gate's summary gives it a zone.
- **The area:** a new `tooling` area plans Prettier and the check, and `isSmallPlan` lets that plan into the small lane.

**Tech Stack:** Node 24 ESM (`.mjs`), Vitest 4 (`vitest.scripts.config.ts`), Git Bash on Windows / bash on Linux, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-28-hooks-gate-area-design.md` (approved 2026-12-28). Read its Design section before any task.

## Global Constraints

- **Area order:** `AREAS` becomes `global, guarded, app, scripts, docs, tooling, python, none`. `tooling` goes after `docs`, so Markdown stays `docs`, and before `python`, so `.claude/hooks/env-shell-guard.py` is `tooling`.
- **Patterns:** the tooling patterns are exactly `.claude/hooks/**`, `.claude/scripts/**` and `.claude/settings.json`. Any other `.claude/` path stays `unknown`.
- **The new segment:** `node scripts/check-tooling-syntax.mjs`, placed right after the Prettier segment in `review:steps` and right after the `Prettier` step in CI's `checks` job.
- **The new stage:** `{ id: 'tooling-syntax', label: 'tooling syntax' }`, after `prettier` in `STAGES`.
- **Which files:** every path `git ls-files -z --cached --others --exclude-standard` lists in the repo root that matches the tooling patterns and exists on disk, except any with a `tests/` path segment.
  - That is the tracked files plus the untracked ones git doesn't ignore: the files `changedPaths` plans from and the seal records. So a new hook that hasn't been added yet is checked.
  - A tracked file deleted from the working tree is neither checked nor counted, because a deleted file can't go live.
  - It checks all of them, not only the changed ones.
  - The CLI's root is `git rev-parse --show-toplevel` run in its working folder, so a run from a subfolder still lists every tooling file. Finding no tooling file at all is a failure, not a pass.
- **The checks:**
  - `.sh`: `bash -n <file>`;
  - `.mjs` `.js` `.cjs`: `node --check <file>` with `process.execPath`;
  - `.py`: `compile()` of the file's bytes, as Python itself reads them, under `python3 -I -S -X utf8`, run through the chain's bash, writing nothing;
  - `.json`: `JSON.parse` in-process;
  - any other extension: no check, and not counted.
- **The shell:** `chainShell()`. That is `npm_config_script_shell`, else `C:\Program Files\Git\bin\bash.exe` on Windows (throws `no Git Bash at …` if missing), else `/bin/bash`. Never PowerShell's `bash`, which is WSL.
- **Output:** every line the checker prints starts with `tooling syntax: `.
  - first, before any file is checked: `tooling syntax: checking <n> files`, on stdout. It opens the summary's zone, so a crash or a hold-cap kill during the check is charged to the check and not to Prettier;
  - one line per failing file: `tooling syntax: <path>: <message>`, on stderr. `<message>` is always one line, with any `\r` stripped (see "How each kind reports its message");
  - then the total, `tooling syntax: <n> files, <k> failed`, on stdout when `k` is 0 and stderr otherwise. The total is the text matching `/^(\d+) files, (\d+) failed$/`, and only a `k` of `0` passes;
  - for anything that stops the check as a whole, one line `tooling syntax: <message>` and no total. That covers no shell, a failed listing (a `GitError`), no tooling files found, or any other throw;
  - exit 1 when `k > 0` or when the check stopped as a whole.
- **Time limits:** every child the checker starts gets `FILE_CHECK_TIMEOUT_MS` (`60_000`, the repo's `CHILD_TIMEOUT` for one child under load). One killed at that limit fails its file with the message `timed out after 60 s`. The `git` calls go through `git()` in `scripts/_lib/git-run.mjs`, which already has `GIT_TIMEOUT_MS`.
- **Missing interpreters:** a missing interpreter fails each file that needs it, by name (`python3 not found`, `bash not found at <path>`). A file is never skipped silently.
- **CI pins** (`ci-split.test.mjs`):
  - 12 segments;
  - `checks` = segments 2–7;
  - shards = segment 8;
  - `app` = segment 9;
  - marker = segment 10;
  - scripts run = segment 11;
  - seal = segment 12.
- **The lane:** `isSmallPlan` may now also allow the stages `prettier` and `tooling-syntax`. Its other rules stay: at most `SMALL_MAX_TEST_FILES` (3) tests, no folder filter, nothing in `SPAWN_RULE_TESTS`. The lane's line text doesn't change.
- **The R-rules:** no new env var (R7). Tests use made-up files in a fresh `mkdtemp` folder; no real session data in fixtures.
- **Editing `ci.yml`:** load the `gha-security-review` skill first.

## Review Focus

1. **A file with a space or a non-ASCII name:** it must check, not crash. Pass paths as arguments, never through a shell string. Test in Task 1.
2. **Non-ASCII text inside a `.py` or `.json` file:** a comment or string with `é` or `—` must pass. Read both as UTF-8 explicitly, never the Windows locale default (Task 1).
3. **A new tooling file not yet `git add`ed, and a tracked one deleted from the working tree:** the new one must be checked, because the seal records it. The deleted one must be neither checked nor counted, and must not throw (Task 1).
4. **The PowerShell `npm :` prefix on stderr lines in a log:** review-summary must still open the zone and count the failure (Task 2 fixture).
5. **A tooling plan whose seal is all that fails:** the summary must show Prettier and the syntax check passed and the seal failed, not "skipped" (Task 3 fixture).

---

### Task 1: The syntax check, on its own

Spec Design 2 (all but its `review:steps` and CI bullets). The check gets no chain yet.

**Files:**
- Create: `scripts/_lib/chain-shell.mjs`
- Create: `scripts/_lib/tooling-syntax.mjs`
- Create: `scripts/_lib/tooling-syntax.test.mjs`
- Create: `scripts/check-tooling-syntax.mjs`
- Modify:
  - `scripts/_lib/review-gate.fixtures.mjs`: drop its `chainShell` and re-export the shared one;
  - `scripts/_lib/gate-runner.test.mjs`: drop its private `chainShell` copy and import the shared one;
  - `scripts/_lib/gate-plan.mjs`:
    - `TOOLING_PATTERNS`;
    - `'chain-shell'` and `'tooling-syntax'` in `GATE_LIB_PREFIXES`;
    - `'scripts/check-tooling-syntax.mjs'` in `AREA_PATTERNS.global`;
    - `'scripts/_lib/tooling-syntax.test.mjs'` in `READS_ONLY_COVERED`, with the comment `// Runs scripts/check-tooling-syntax.mjs (global) in a temp dir.`, as `build-output.test.mjs` has. The test has a root anchor and an `fs` import, so `readsRepoFiles` counts it as a reader. It must not get a RULES row: that would give every tooling plan a spawn test, and Task 3's small-lane plan would be gone;
  - `scripts/_lib/gate-plan.test.mjs`: classification rows for the three new files;
  - `vitest.scripts.config.ts`: `scripts/_lib/tooling-syntax.test.mjs` in `SCRIPTS_SPAWN_TEST_FILES`, since it starts processes and `spawn-test-group.test.mjs` enforces the list.

That is over five files, because moving `chainShell` touches its two old homes. The gate is full: the new files are `global`.

**Interfaces:**
- Produces:
  - `chainShell(): string` in `scripts/_lib/chain-shell.mjs`, the body moved unchanged from `review-gate.fixtures.mjs`. `review-gate.fixtures.mjs` keeps exporting `chainShell` (re-export), so `review-gate.cli.test.mjs`'s import doesn't change.
  - `TOOLING_PATTERNS: readonly string[]` in `gate-plan.mjs` = `['.claude/hooks/**', '.claude/scripts/**', '.claude/settings.json']`, frozen. Task 3 makes it `AREA_PATTERNS.tooling`.
  - In `scripts/_lib/tooling-syntax.mjs`:
    - `checkerFor(filePath: string): 'bash' | 'node' | 'python' | 'json' | null`, by extension, case-sensitive.
    - `toolingFiles(trackedPaths: string[]): string[]`: the paths that match a `TOOLING_PATTERNS` entry (`matchesPath`), have a checker, and have no `tests/` segment. Kept in input order.
    - `FILE_CHECK_TIMEOUT_MS = 60_000`, exported.
    - `checkFile(root: string, filePath: string, shell: string): { file: string, message: string | null }`. `message` is `null` on a pass. It never throws: a read error on the file is that file's failure, with the error's message.
    - `listToolingFiles(root: string): string[]`.
      - It lists paths with `git(['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], gitEnv())`, both from `scripts/_lib/git-run.mjs`. `git()` takes no `cwd`, and `gitEnv()` drops the `GIT_DIR`-style variables a git hook exports.
      - It drops the paths that don't exist under `root`, then keeps `toolingFiles` of the rest.
    - `checkTooling({ root, shell, files }: { root: string, shell: string, files?: string[] }): { checked: number, failures: { file: string, message: string }[] }`. `files` defaults to `listToolingFiles(root)`.
    - `formatReport(result): { out: string[], err: string[] }`: the per-file and total lines in Global Constraints.
- The CLI `scripts/check-tooling-syntax.mjs`, on the `check-build-output.mjs` model:
  - It wraps everything below in one try/catch. A throw prints `tooling syntax: <the error's first line>` and exits 1.
  - Its root is `git rev-parse --show-toplevel` run through `git()` in `process.cwd()`.
  - It calls `chainShell()` and `listToolingFiles(root)`. No files gives `tooling syntax: no tooling files found under <root>` and exit 1.
  - It prints `tooling syntax: checking <n> files`, calls `checkTooling({ root, shell, files })`, prints the report, and exits `failures.length > 0 ? 1 : 0`.

**How each kind reports its message.** The message is always a single line, with `\r` stripped and the ends trimmed. A child killed at `FILE_CHECK_TIMEOUT_MS` gives `timed out after 60 s`.
- **bash:** the first non-empty line of `bash -n`'s stderr. Only a spawn `ENOENT` on the shell gives `bash not found at <shell>`. An exit of 127 is bash's own "No such file or directory" for the script, such as a hook removed between the listing and the check, and reports that stderr line like any other failure.
- **node:** the first stderr line that matches `/^\w*Error\b/`, else the first non-empty line. When `node --check`'s first stderr line ends in `:<n>`, as its `<file>:<line>` header does, the message gains ` (line <n>)`.
- **python:**
  - Run `<shell> -c 'python3 -I -S -X utf8 - "$1"' _ <file>`, with `cwd` the root, the inherited environment, and the Python code on stdin (`input`). The code goes on stdin, not in argv, because MSYS rewrites an argv value that starts with `/` (`.claude/hooks/_hook-lib.sh`, note 3). `<file>` is the repo-relative path.
  - The code calls `compile(open(path, 'rb').read(), path, 'exec')`. Passing the bytes lets Python decode them as it does when the hook runs, a UTF-8 BOM and a PEP 263 coding line included.
  - On any `Exception`, it prints `<Type>: <msg>` on one line, any newline in `<msg>` collapsed to a space, and exits 1. A `SyntaxError` adds ` (line <n>)`.
  - A spawn `ENOENT` on the shell gives `bash not found at <shell>`. An exit of 127 gives `python3 not found`. Nothing is written, so no `__pycache__` appears.
- **json:** `JSON.parse` on the text read as UTF-8. The message is the error's `.message` with each run of whitespace that holds a newline collapsed to one space. Node 24's message quotes the text, newlines included, and its first line alone says only `Unexpected token '`.

- [ ] **Step 1: Write the failing tests** in `scripts/_lib/tooling-syntax.test.mjs`. Each case uses made-up files in a fresh temp folder that is a `git init` repo with the files committed. The shell is `chainShell()`. Use the house fixtures, because every case starts processes and a loaded box slows each start about tenfold:
  - call `setupScratchGit()` from `scratch-git.fixtures.mjs` once at the top. It sets every test's limit to `FIXTURE_TIMEOUT` and gives git an empty config;
  - make folders with `makeTempDir`, and build each fixture repo with git under `cleanEnv()`;
  - run the CLI with `spawnChild` from `spawn-timeout.fixtures.mjs`.

  Name the cases:
  - `checkerFor maps .sh, .mjs, .js, .cjs, .py, .json and nothing else`: `.md`, `.txt` and `.SH` give `null`.
  - `toolingFiles keeps the three patterns and drops tests/ and unchecked kinds`. The input holds:
    - `.claude/hooks/a.sh`;
    - `.claude/hooks/tests/b.test.mjs`;
    - `.claude/hooks/tests/fixtures/c.json`;
    - `.claude/scripts/weekly-review/lib/d.mjs`;
    - `.claude/settings.json`;
    - `.claude/settings.local.json`;
    - `.claude/launch.json`;
    - `.claude/hooks/README.md`;
    - `src/x.mjs`.

    Expected: `['.claude/hooks/a.sh', '.claude/scripts/weekly-review/lib/d.mjs', '.claude/settings.json']`.
  - `a good file of each kind passes`: `checkTooling` returns `{ checked: 4, failures: [] }` for a `.sh`, an `.mjs`, a `.py` and a `.json`.
  - `a broken file of each kind fails with its name`:
    - `fi` alone in a `.sh`;
    - `const = ;` in an `.mjs`;
    - `def (:` in a `.py`;
    - `{,}` in a `.json`.

    Each failure's `file` is its path, and each `message` is non-empty. The `.py` message starts with `SyntaxError:` and ends with `(line 1)`. The `.mjs` one matches `/SyntaxError/` and ends with `(line 1)`.
  - `an early error Prettier accepts fails node --check`: `let a; let a;` in an `.mjs`.
  - `a broken file under tests/ is skipped`: it isn't counted.
  - `non-ASCII text in a .py and a .json file passes`: a `# é —` comment and a `"é"` value.
  - `a .py that starts with a UTF-8 BOM passes`, as Python itself accepts it.
  - `a file whose name has a space and a non-ASCII letter is checked`: `.claude/hooks/my hook é.sh`, valid, passes; a broken copy fails by its name.
  - `a new file not yet added is checked, and an ignored one is not`: an untracked broken `.claude/hooks/new.sh` fails by its name. A broken `.claude/hooks/skip.sh` listed in the temp repo's `.gitignore` isn't counted.
  - `a tracked file deleted from the working tree is not checked`: commit a valid `.sh` and a valid `.mjs`, delete the `.sh`; `checkTooling` gives `{ checked: 1, failures: [] }`.
  - `every message is one line`:
    - a `.json` holding `{\n"a": tru\n}` gives a message with no `\n` and no `\r` that contains `is not valid JSON`;
    - a `.py` holding the bytes `0xff 0xfe` gives a message that starts `SyntaxError:` and is one line.
  - `a file gone between the listing and the check fails without throwing`: `checkFile` on a `.sh` path that doesn't exist gives bash's own message, not `bash not found at …`. On a `.json` path that doesn't exist it gives the read error's message.
  - `a child killed at its limit fails by name`: in this one case, `vi.doMock('node:child_process', …)` with `vi.resetModules()` and a fresh import of `tooling-syntax.mjs`, so that `spawnSync` returns `{ status: null, error: <an Error with code 'ETIMEDOUT'> }`. `checkFile` on a `.sh` gives `timed out after 60 s`.
  - `a missing python3 fails the .py file by name`: with `vi.stubEnv('PATH', <an empty temp folder>)`, `checkFile` on a valid `.py` gives the message `python3 not found`.
    - The shell is an absolute path, so it still starts.
    - Call `checkFile`, not the CLI, because the CLI's `git ls-files` needs `PATH`.
    - Put the old `PATH` back in a `finally` (`vi.stubEnv('PATH', saved)`), because `setupScratchGit` unstubs only in `afterAll`.
  - `a missing shell fails by name`: `checkFile` with `shell` set to a path that doesn't exist gives `bash not found at <that path>` for a `.sh` and a `.py`. The CLI run with `npm_config_script_shell` set to that path, in the temp repo, exits 1.
  - `the CLI prints the report and exits 0 on a clean tree`: stdout's first line is `tooling syntax: checking <n> files` and its last is `tooling syntax: <n> files, 0 failed`.
  - `the CLI run from a subfolder checks the whole repo`: run from `.claude/hooks` in the temp repo, it gives the same `<n>` as from the root.
  - `the CLI fails when it finds no tooling file`: in a temp repo holding only `src/x.mjs`, it exits 1 with `tooling syntax: no tooling files found under <root>`.
  - `the CLI reports a failed listing in one line`: in a temp folder that isn't a git repo, it exits 1; stderr has one `tooling syntax: ` line and no stack line (nothing matching `/^\s+at /m`).

  The spec's "the real tree passes" case is not a Vitest case here; Step 6 runs it instead (see "Order and stops").
- [ ] **Step 2: Run them and watch them fail.** Run `npm run test:scripts -- scripts/_lib/tooling-syntax.test.mjs`. Expected: FAIL, because the module isn't found.
- [ ] **Step 3: Implement** `chain-shell.mjs` (a move), `TOOLING_PATTERNS`, `tooling-syntax.mjs` and the CLI to the Interfaces above. Run every child with `spawnSync(cmd, args, { cwd: root, encoding: 'utf8', timeout: FILE_CHECK_TIMEOUT_MS })`: an args array, no shell string. Make `review-gate.fixtures.mjs` and `gate-runner.test.mjs` import the shared `chainShell`.
- [ ] **Step 4: Add the classification rows and the reader entry.**
  - Add rows to `gate-plan.test.mjs`'s `classifyPath` table: `scripts/check-tooling-syntax.mjs`, `scripts/_lib/tooling-syntax.mjs` and `scripts/_lib/chain-shell.mjs` → `global`.
  - The test "the _lib modules the global gate scripts import" must pass, with `scripts/_lib/chain-shell.mjs` and `scripts/_lib/tooling-syntax.mjs` reached.
  - "names every reader in RULES, READS_ONLY_TEMP or READS_ONLY_COVERED" must pass with the `READS_ONLY_COVERED` entry from the Files list.
- [ ] **Step 5: Run the tests and see them pass.** Run `npm run test:scripts -- scripts/_lib/tooling-syntax.test.mjs scripts/_lib/gate-plan.test.mjs scripts/_lib/spawn-test-group.test.mjs`. Expected: PASS.
- [ ] **Step 6: Run the check on the real tree, timed.** Run `node scripts/check-tooling-syntax.mjs` once, warm, from Git Bash at the repo root. This is the spec's "the real tree passes" case: it answers whether any hook is broken today.
  - Expected: exit 0 and `tooling syntax: <n> files, 0 failed`.
  - If a file fails, stop and report it rather than fixing it (spec Design 2).
  - Put the seconds and the file count in the report, for the spec's As built notes.
- [ ] **Step 7: Run the gate.** Run `npm run review`. The plan is `full`; expect exit 0.
- [ ] **Step 8: Commit.** Stage the files by explicit path, with the message `feat(gate): Add a syntax check of the Claude Code tooling`.
- [ ] **Step 9 (controller): push**, as spec Phase 1 does. The files are under `scripts/`, so Vercel skips the build, and none is a `nightly` watch path.

### Task 2: The check joins `review:steps`, CI and the summary

Spec Design 2's last two bullets, Design 4's `appChainFor` bullet and Design 7's full-plan half.

**Files:**
- Modify:
  - `package.json`: `review:steps` gains `node scripts/check-tooling-syntax.mjs` right after the `prettier --write …` segment;
  - `scripts/_lib/gate-stages.mjs`: `STAGES` gains `{ id: 'tooling-syntax', label: 'tooling syntax' }` after `prettier`;
  - `.github/workflows/ci.yml`, in the `checks` job, right after `Prettier`:
    - a step `uses: actions/setup-python@v6` with `python-version: '3.14'`. The hooks run under this box's Python 3.14, and ubuntu's own `python3` is 3.12, which would reject 3.13+ syntax that works live;
    - then a step `name: Tooling syntax`, `run: node scripts/check-tooling-syntax.mjs`;
  - `scripts/_lib/ci-split.test.mjs`: the new pins (Global Constraints) and their test names, "twelve segments" and "checks runs segments 2-7";
  - `scripts/_lib/gate-plan.mjs`: `appChainFor` pushes `segmentFor(steps, TOOLING_SYNTAX_TOOL)` right after the Prettier segment, with `TOOLING_SYNTAX_TOOL = 'node scripts/check-tooling-syntax.mjs'`. Comments that say "all nine" stages become ten;
  - `scripts/_lib/gate-plan.test.mjs`:
    - the full plan's verbatim pin still holds;
    - an `app` plan's chain holds the syntax segment right after Prettier, and a `scripts` plan's chain doesn't;
    - the app-chain pins built on `appHead()` gain the syntax segment. The cases built on `prettier --write x` are `scripts` and `guarded` plans and don't change;
  - `scripts/_lib/review-summary.mjs`:
    - a `TOOLING_SYNTAX` line pattern `/^(?:\S+ : )?tooling syntax: (.*)$/`;
    - a `ZONE_STARTS` entry for `ZONE['tooling-syntax']`, between Prettier's and Vite's;
    - a scanner on the `scanBuildOutput` model, reading the text after `tooling syntax: `:
      - `checking <n> files` (`/^checking \d+ files$/`) opens the zone and sets nothing;
      - a total (`/^(\d+) files, (\d+) failed$/`) sets `passed` when its second number is `0`, and `failed` otherwise;
      - every other line is a problem line: it sets `failed` and is shown under the stage. So the CLI's lone `tooling syntax: no Git Bash at …`, or its one-line report of a crash, reads as a failure with its reason, not as "no result";
    - a `tooling-syntax` case in `detailsFor`: the problem lines, capped, else the total line. Without it the stage falls through to the seal's text;
  - `scripts/_lib/review-summary.test.mjs`:
    - the hard-coded `IDS` list gains `tooling-syntax` after `prettier`;
    - "lists the nine stages" becomes ten, and so do the "nine stages" comments and test names;
    - every `expectedStatuses(passing, …)` call whose `passing` is 3 or more gains one;
    - the other pins that count stages move with them: `toHaveLength(9)` and `toHaveLength(11)`, and the `scripts-vitest` `findIndex` of 7. The `planStatuses` calls for app-plan fixtures gain `'tooling-syntax': 'pass'`, because an old app log reaches Vite, so the new stage reads as passed. The failing tests list any others;
    - two new fixtures in `scripts/_lib/review-summary-fixtures/`: `pass-full-tooling-syntax.txt` and `fail-tooling-syntax.txt`. Make both by copying an existing full-plan fixture and inserting the checker's lines after Prettier's, the `checking <n> files` line first. The fail one carries one stderr problem line with PowerShell's `npm :` prefix;
  - `scripts/README.md`:
    - the `review-summary.mjs [logfile]` bullet's stage list gains the tooling syntax check after Prettier;
    - the opening line that names `check-build-output.mjs` and `check-coverage-floor.mjs` as run by `npm run review` names `check-tooling-syntax.mjs` too.

That is about ten files, past the five-file guide, because the summary's stage list is pinned in several places. Splitting them would leave a commit whose summary misreads every log.

**Interfaces:**
- Consumes: Task 1's CLI and its output lines.
- Produces: the stage id `'tooling-syntax'` in `STAGES` and `STAGE_IDS`, and `TOOLING_SYNTAX_TOOL`, both used by Task 3.

- [ ] **Step 1: Write the failing tests.**
  - `ci-split.test.mjs`:
    - `review:steps is twelve segments, from clear to seal`: `SEGMENTS[11]` is the seal;
    - `segment 5 is the tooling syntax check`: `SEGMENTS[4] === 'node scripts/check-tooling-syntax.mjs'`;
    - `segment 10 is the scripts stage marker and segment 11 the scripts run`;
    - `checks runs segments 2-7`: `SEGMENTS.slice(1, 7)`;
    - the shard test uses `SEGMENTS[7]`, the `scripts-vitest` job `SEGMENTS[10]`, and `app` `SEGMENTS[8]`.
  - `gate-plan.test.mjs`: `the app chain runs the tooling syntax check right after Prettier`, and `a scripts plan's chain has no tooling syntax check`.
  - `review-summary.test.mjs`:
    - `pass-full-tooling-syntax.txt` reads as passing, with `tooling syntax` among the stages run;
    - `fail-tooling-syntax.txt` reads as failed at `tooling syntax`, shows the problem line, and shows the later stages as not reached;
    - a log whose only checker line is `tooling syntax: no Git Bash at C:\x\bash.exe` reads as failed at `tooling syntax`, with that line shown;
    - a log that ends after `tooling syntax: checking 61 files` reads as Prettier passed and `tooling syntax` failed with no result, not as a Prettier failure;
    - a total of `10 files, 10 failed` reads as failed.
- [ ] **Step 2: Run and watch them fail.** Run `npm run test:scripts -- scripts/_lib/ci-split.test.mjs scripts/_lib/gate-plan.test.mjs scripts/_lib/review-summary.test.mjs`. Expected: FAIL on the segment counts, the chain and the zone.
- [ ] **Step 3: Implement** the changes in the Files list. Edit `ci.yml` under the `gha-security-review` skill.
- [ ] **Step 4: Fix the stale text.** Search the repo (`scripts/`, `docs/`, `.github/`, `CLAUDE.md`) for `eleven segments`, `segments 2-6`, `segments 2–6`, `segment 7`, `segment 8`, `segment 10`, `Segments 9 and 10` and `nine stages`/`all nine`. Update each match that describes `review:steps` or `STAGES` today. Leave dated specs' history alone.
- [ ] **Step 5: Run and see them pass.** Same command as Step 2. Expected: PASS.
- [ ] **Step 6: Run the gate.** Run `npm run review`; the plan is `full`. Expect exit 0, with a `tooling syntax:` line in the log after Prettier's.
- [ ] **Step 7: Commit.** Stage by path, with the message `feat(gate): Run the tooling syntax check in review:steps and CI`.
- [ ] **Step 8 (controller): push, then watch the first CI run.** Its `App Checks` job must show a passing `Tooling syntax` step.
- [ ] **Step 9 (controller): time the check beside a full gate, before Task 3.** Task 3 puts about 60 process starts into the small lane, where a start can run about ten times slower beside a full gate (`2026-12-23-gate-small-lane-design.md`). No synthetic load: wait for a real full gate, then measure.
  - While a full gate is in its Vitest stage (about five minutes after it starts; any session's, or Task 3's own), run `time node scripts/check-tooling-syntax.mjs` once from Git Bash in the worktree.
  - Record the seconds in the ledger and, later, in the spec's As built note.
  - **Stop number: 60 s.** Above that, don't push Task 3: bring the owner the number. The lane exception was approved on "costs seconds". The fix to offer is to cut the starts: one `node` child that compiles every `.mjs` as a `vm.SourceTextModule`, and one `python3` for every `.py`, which leaves the 21 `bash -n` starts.

### Task 3: The `tooling` area, its stages, chain and lane

Spec Designs 1, 3, 4, 5, 6, 7's tooling-plan half, and 8.

**Files:**
- Modify:
  - `scripts/_lib/gate-plan.mjs`:
    - `AREAS` and the `Area` typedef gain `tooling` after `docs`;
    - `AREA_PATTERNS.tooling = TOOLING_PATTERNS`, with a comment saying why it runs Prettier and the check;
    - `SEALED_AREAS` gains `tooling`;
    - `stagesFor`: a plan whose areas include `tooling` adds `prettier` and `tooling-syntax`;
    - `chainFor`: for a plan that isn't `app`, push the Prettier segment when the stages include `prettier` but not `type-check`, then `segmentFor(steps, TOOLING_SYNTAX_TOOL)` when they include `tooling-syntax`, ahead of any Vitest stage;
    - `isSmallPlan`: its allowed stages become `seal`, the Vitest stages, `prettier` and `tooling-syntax`, and its doc comment says so;
  - `scripts/_lib/gate-plan.test.mjs`;
  - `scripts/_lib/review-gate.test.mjs`: the `needsMarker` table;
  - `scripts/_lib/review-gate.cli.test.mjs`;
  - `scripts/_lib/review-summary.test.mjs`, plus a fixture `pass-tooling-plan.txt`.

That is five files plus a fixture; the area change and its tests can't be split without a commit whose plans and summary disagree.

**Interfaces:**
- Consumes: `TOOLING_PATTERNS` (Task 1), `TOOLING_SYNTAX_TOOL` and the `tooling-syntax` stage (Task 2).

- [ ] **Step 1: Write the failing tests** in `gate-plan.test.mjs`.
  - **The classification table:** these become `tooling`:
    - `.claude/settings.json` (it was `unknown`);
    - `.claude/hooks/no-verify-guard.sh`;
    - `.claude/hooks/env-shell-guard.py` (it was `python`);
    - `.claude/hooks/tests/no-verify-guard.test.mjs`;
    - `.claude/hooks/tests/fixtures/x.json`;
    - `.claude/scripts/watch-agent.mjs`;
    - `.claude/scripts/weekly-review/lib/x.mjs`.

    These stay as they are: `.claude/launch.json` and `.claude/settings.local.json` stay `unknown`; `.claude/hooks/README.md` and `.claude/agents/implementer.md` stay `docs`. The `AREAS` and `SEALED_AREAS` expectations update.
  - **Plan cases**, each with these names and assertions:
    - `only tooling paths`: not full; areas `['tooling']`; `stagesFor` is `['prettier', 'tooling-syntax', 'seal']`; `isSmallPlan` true; `isNothingToCheck` false; the chain is `clear && <prettier segment> && node scripts/check-tooling-syntax.mjs && node scripts/review-gate.mjs seal`;
    - `tooling plus scripts/README.md`: not small, because its RULES test is in `SPAWN_RULE_TESTS`; stages `prettier`, `tooling-syntax`, `scripts-vitest` and `seal`;
    - `tooling plus a scripts/ file`: stages are the `scripts` lint stages plus `tooling-syntax`, and the chain has exactly one Prettier segment, then the syntax check;
    - `tooling plus a src/ file`: the `app` chain, holding the syntax segment;
    - `tooling plus package.json`: full;
    - `tooling plus docs and python paths`: areas `['docs', 'tooling', 'python']` in `AREAS` order, the same three stages as tooling alone, and small.
  - **The plan line:** `formatPlanLine` gives `review-gate: plan tooling, …` with no brackets, and `parsePlanLine` reads it back as `{ full: false, areas: ['tooling'], vitest: [] }`.
  - **`review-gate.test.mjs`:** `needsMarker` is true for a commit of only `.claude/hooks/a.sh`.
  - **`review-gate.cli.test.mjs`:** a commit of only a `.claude/hooks/` file with no seal is refused; after a `tooling` gate in the scratch repo, it passes. Follow the file's existing seal and refuse cases.
  - **`review-summary.test.mjs`:** `pass-tooling-plan.txt` reads as passing. It shows Prettier and the syntax check run, and type-check, ESLint, Vite, build-output, the Vitest stages and the coverage floor skipped.
  - **A seal-only failure** (Review Focus 5): a copy of the fixture whose seal fails reads as Prettier and the syntax check passed, the seal failed.
- [ ] **Step 2: Run and watch them fail.** Run `npm run test:scripts -- scripts/_lib/gate-plan.test.mjs scripts/_lib/review-gate.test.mjs scripts/_lib/review-gate.cli.test.mjs scripts/_lib/review-summary.test.mjs`. Expected: FAIL on the new rows.
- [ ] **Step 3: Implement** the `gate-plan.mjs` changes in the Files list. `tooling` stays out of `TESTED_AREAS`, so a tooling-only plan with no Vitest stage isn't refused.
- [ ] **Step 4: Run and see them pass.** Same command. Expected: PASS.
- [ ] **Step 5: Run the gate.** Run `npm run review`; the plan is `full`. Expect exit 0.
- [ ] **Step 6: Commit.** Stage by path, with the message `feat(gate): Give the Claude Code tooling its own gate area in the small lane`.
- [ ] **Step 7 (controller): push.** After the push, a commit of only a hook file plans `tooling` and runs in the small lane.

### Task 4: Docs

Spec Designs 9 and 10.

**Files:**
- Modify:
  - `CLAUDE.md`, Commit gate:
    - "A gate whose plan is a few non-spawn tests, or a Prettier and syntax check of the Claude Code tooling, runs at once in a small lane beside it."
    - The line "A commit of only Python, docs or `.github` files needs no seal" gains the tooling exception: `.claude/hooks/env-shell-guard.py` is `tooling` now, so it needs a seal.
  - `scripts/README.md`: the area list gains `tooling`; the `isSmallPlan` description gains Prettier and the syntax check; the list of `review:steps` segments gains the new one, if Task 2's stale-text search didn't already update it.
  - `.claude/agents/implementer.md`: the same small-lane sentence, and the hand-run line below.
  - `.claude/README.md`, "Running the tests": the commit gate runs Prettier and a syntax check (`bash -n`, `node --check`, a Python compile, a JSON parse) over these files, but not their tests. Add the hand-run line.
  - `.claude/agents/code-reviewer.md`: for a tooling change, the review checks that the report names the tooling tests that were run and their result.
  - `docs/superpowers/specs/2026-12-23-gate-small-lane-design.md`, decision 4: a status line recording the owner's exception (2026-12-28) for Prettier and the syntax check, for tooling plans.
  - `docs/superpowers/specs/2026-12-28-hooks-gate-area-design.md`: an As built section with Task 1's timing.
- **The hand-run line** (spec Design 10, in its own words): after changing a tooling file, run the tests that read it from Git Bash.
  - The `hooks` path filter's comment in `ci.yml` maps which test reads which file.
  - For a shared file (`_hook-lib.sh`, `_spec-review-lib.sh` or `settings.json`), run every hook test.
  - For `implementer.md`, run `claim-gate.test.mjs`.
  - If `no-verify-guard.test.mjs` or `main-ff-after-push.test.mjs` misses a time limit, run it again alone before calling it a failure.

That is seven files, all docs, past the five-file guide; they describe one change and land together.

- [ ] **Step 1: Make the edits.**
- [ ] **Step 2: Run the guarded tests.** Run `npm run review`. The plan is `guarded`, and it runs `private-content.hook.test.mjs` for `scripts/README.md`. Expect exit 0.
- [ ] **Step 3: Run the claim-gate test.** From Git Bash, run `node --test .claude/hooks/tests/claim-gate.test.mjs`, or the command `.claude/README.md` gives for the hook tests. Expected: pass.
- [ ] **Step 4: Commit.** Stage by path, with the message `docs(gate): Describe the tooling gate area and the hand-run line`.
- [ ] **Step 5 (controller): push.**

## Order and stops

- **Order:** Tasks 1, 2, 3, then 4, one implementer at a time. The check lands in every full gate (Task 2) before tooling commits stop running full gates (Task 3), as the spec's Phases require.
- **Departures from the spec:**
  - Spec Phase 1 calls the first step a `scripts` plan. The new files are gate scripts, so `classifyPath` makes them `global`, and Task 1 runs a full gate.
  - Spec Design 2 lists "every tracked file (`git ls-files`)". The plan lists the tracked files plus the untracked ones git doesn't ignore, and drops any missing from disk. That is the set `changedPaths` plans from and the seal records. A plain `git ls-files` would seal a new, unadded, broken hook unchecked, and would fail the gate on a hook deleted but not yet committed.
  - Spec Design 2's tests include "the real tree passes". A Vitest case that reads the repo root makes `tooling-syntax.test.mjs` a repo reader, and `gate-plan.test.mjs`'s guard would then call for a RULES row that puts a spawn test in every tooling plan. So Task 1 Step 6's CLI run answers the same question once, and from Task 2 on every full gate, `app` gate and CI run checks the real tree.
  - CI's check runs under Python 3.14 (`actions/setup-python`), to match the Python the hooks run under here. The spec says nothing about CI's Python.
  - The spec's output is the failure lines and the total. The plan adds a first line, `tooling syntax: checking <n> files`, so the summary charges a crash or a hold-cap kill to the check rather than to Prettier. It also fails a run that finds no tooling files, which the spec doesn't mention.
- **Owner decision (2026-12-28):** a hook syntax error on `main` holds app deploys. The check stays in the `checks` job that the Deploy Gate waits on, as the spec has it, not in the Hook Tests job.
- **Reviews:** every task gets a Full-tier code review. None touches an owner-read area.
- **Stops:**
  - after Task 1, if Step 6 finds a broken tooling file today, stop and report it to the owner before going on;
  - before Task 3's push, if Task 2 Step 9 times the check above 60 s beside a full gate, stop and bring the owner the number.
