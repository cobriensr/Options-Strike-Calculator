# Read-only agent guard: reviewers can't change what they review

Status: the lighter version below is built and live, 2026-12-09; the full design is deferred. Two
adversarial reviews of the full design (both revise); every author finding is settled below. The owner chose option A for the skill templates' reviewers (2026-12-09 ~14:57 CT):
Decision 9 and Phase 4 were added after the second review, so the code review of the build is their
first independent read. Owner asked for the work the same day ("go ahead with #1"), after a talk
about agentic coding practice: the review loop rests on reviewers being independent, and today that
is an instruction, not something enforced.

## Scope as built: the lighter version (owner, 2026-12-09 ~16:13 CT)

After the full design grew to four phases and a change to the parser behind the `.env` secrets
guard, the owner chose a lighter guard that blocks the obvious git, npm, deploy and file writes
("the lighter one is fine"). This section overrides the rest of the doc where they differ; the rest
stays as the reviewed full design, deferred. The full design's Phase 1 (parser records) was stopped
before it touched the live `env-shell-guard.py`: the local history shows no diff in it. The lighter
version has had no review of its own; the build's code review is its first.

Built as written: Decisions 1, 2, 3, 4, 5 and 9, the deny message, and the `verifier.md`,
`spec-reviewer.md`, reviewer tools-list, `code-reviewer.md` template, CLAUDE.md and agents-md
edits. Changed:

- **Fail open throughout** (replaces Decision 6). Any error in the guard, the parser call
  included, means silent.
- **No parser change** (replaces Decision 7). `env-shell-guard.py` is called unchanged, and only its
  literal `T` targets and `P` destinations are used.
- **Rules matched per command segment, on its first words** (replaces Decision 8 and the table).
  The command text is split on `;`, `&&`, `||`, `|`, `&` and newlines outside quotes. Leading
  `VAR=value`, `env`, `command`, `timeout <n>` and `npx` are dropped, then the first words are
  matched. For a read-only agent (Decision 1):
  - The `PowerShell` and `Monitor` tools are denied.
  - git, after `-C <dir>`, `-c <k=v>` and `--no-pager`: deny `commit`, `push`, `pull`, `add`,
    `rm`, `mv`, `reset`, `checkout`, `restore`, `switch`, `rebase`, `merge`, `cherry-pick`,
    `revert`, `clean`, `am`, `bisect`; `apply` unless `--check`, `--stat` or `--numstat`; `stash`
    unless `list` or `show`; `worktree add`/`remove`/`move`; `branch` with `-d`, `-D`, `-m`, `-M`,
    `--delete`, `--move`; `tag` with `-d`, `--delete`.
  - npm: deny `install`, `i`, `ci`, `uninstall`, `update`, `add`, and `run`/`run-script` of
    `review`, `review:steps`, `build`, `format`. In a segment led by `npm`, `npx`, `prettier`,
    `eslint` or `vitest`, deny `--write`/`-w` (prettier), `--fix` (eslint), and `-u`/`--update`
    (vitest), so npm passthrough is caught too.
  - gh: deny `pr` `create|merge|close|reopen|comment|edit|review|ready`; `issue`
    `create|close|reopen|comment|edit|delete`; `release` `create|delete|edit`; `workflow run`;
    `run` `rerun|cancel`; `api` with `-X`/`--method` other than `GET`, or with `-f`, `-F`,
    `--field`, `--raw-field` or `--input`.
  - Deny `vercel` and `railway` except `logs`, `ls`, `inspect` and `status`, and deny any `neonctl`.
  - Deny a literal write target outside the OS temp folder, other than `/dev/null`, `/dev/stdout`
    and `/dev/stderr`.
  - Any `Agent` call (Decision 2): a read-only agent dispatched with `name` set is denied.
- **Phases:** L1 is the guard: full Phase 2's files and its `verifier.md` edit, with these rules.
  L2 is the agent and doc edits: full Phases 3 and 4.
- **L1 acceptance:**
  - Silent for the main session, an `Edit`-tools agent, a no-file agent, an unreadable payload
    and a broken parser.
  - The `CLAUDE_PROJECT_DIR` lookup, the `disallowedTools` and `TodoWrite` fixtures, the `Agent`
    cases and the .sh speed case, as in full Phase 2.
  - A deny for one example of each rule above.
  - Silent for `git diff`, `git log`, `git status`, `git stash list`, `npm run lint`,
    `npx vitest run a.test.ts`, `npx prettier --check src`, `grep -rn "git push" .`,
    `echo x > /tmp/a.txt`, `git diff > <tmpdir>/d.txt 2>/dev/null`, `gh pr view 1` and
    `vercel logs x`.

**Known gaps of the lighter version**, on top of the list below: everything the deferred design
adds. That covers commands nested in `bash -c`, `eval`, heredoc-fed shells and `$(…)`; targets
with globs or variables, `xargs rm` and `find -delete`; interpreter code; `make`, Python tools,
archives, curl, `mv` sources and editors; and the deferred design's allowlists, so an unlisted
write subcommand runs.

**As built (2026-12-09), after the code review.** Where this differs from the rules above, this is
what runs:

- A broken parser, or one that answers `ASK`, turns off only the write-target rule. The git, npm, gh
  and deploy rules run before the parser is called. Why: `git commit -am x; rm -f .env.$X` made the
  parser answer `ASK`, so the commit ran.
- An agent with every tool (no `tools:` line, or `tools: *`) and no `disallowedTools:` line exits in
  the .sh, before Node.
- `vercel`, `railway` and `neonctl` are allowed when their only arguments are `--version`, `-v`,
  `--help`, `-h` or `whoami`. `command -v X` runs nothing, so no rule applies.
- A write target holding `$` or a backtick is silent; one holding `~` is denied. `nul` counts as a
  null device. The script of a `sed -i` or `perl -pi -e` isn't a target. A relative target after `cd`
  is denied, with a message that asks for an absolute path.
- The npm rule also covers the aliases (`remove`, `rm`, `up`, `upgrade`, `install-test` and others).

Local-only history: `9e87828` (the guard), `46dcfe2` (review fixes), `4e92407` and `1a81284` (the agent
files and the agents-md skill). Live checks passed in fresh sessions: a `verifier` ran `git status`
and was denied a file write; a named `verifier` was refused; `code-reviewer` had only `Read`, `Grep`,
`Glob`, `Bash`, `Skill` and `WebFetch`, could call the last two, and was denied `git commit`.

## Goal

An agent whose tools give it no way to edit files also can't edit files, commit, push or deploy
through Bash. A reviewer that "helpfully" fixes what it found would grade its own work, and code
nobody reviewed would land.

## Why a hook

Today, from the files:

- `code-reviewer`, `security-reviewer`, `analyze-prompt-reviewer` and `cron-job-auditor` have no
  `tools:` line in `.claude/agents/*.md`, so each gets every tool, Edit and Write included.
- `verifier`, `spec-reviewer` and `silent-failure-hunter` are scoped to `Read, Grep, Glob, Bash`,
  but Bash can do anything. "Never edit, stage or commit" (`verifier.md:34`, `spec-reviewer.md:58`)
  is text the agent reads.
- None of the PreToolUse shell hooks (`env-shell-guard.sh`, `no-verify-guard.sh`,
  `pipe-exit-guard.sh`, `spec-review-guard.sh`) looks at which agent is calling.

The agents-md skill's routing rule applies: something that must be enforced, not remembered, is a
hook or a test.

## Facts the design rests on

Probed 2026-12-09 with a headless session (`claude -p`, CLI 2.1.334; the VS Code extension runs
2.1.340) in a scratch folder, with its own `--settings` hook that logged each PreToolUse payload and
two `--agents` definitions; both reviews re-checked them against the binary's hook schema and the
source:

- A subagent's Bash call carries `agent_type` (the agent's name) and `agent_id`. The main session's
  call carries neither, except a session started with `claude --agent <name>`, whose main thread
  carries `agent_type` without `agent_id`. Full key list on a subagent call: `session_id`,
  `transcript_path`, `cwd`, `scratchpad_dir`, `prompt_id`, `permission_mode`, `agent_id`,
  `agent_type`, `effort`, `hook_event_name`, `tool_name`, `tool_input`, `tool_use_id`.
- A dispatch with a `name` runs as an agent-team teammate (`.claude/settings.json` turns on
  `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS`). Its SubagentStop payload carries the teammate's name,
  not the agent type, as `agent_type` (`docs/superpowers/specs/2026-11-21-spec-review-gate-design.md`
  `:20`, live-checked 2026-11-24). Whether its PreToolUse payload does the same is unchecked;
  Decision 2 makes the design independent of it.
- An agent definition may carry its own `hooks:`; a PreToolUse deny there blocked that subagent's
  Bash call and no one else's. Not used here (Decision 1).
- `.claude/hooks/env-shell-guard.py` reports literal write targets for any command, not only ones
  that name `.env`: fed the raw payload on stdin it prints `OK` then `T<path>` / `P<src>\x01<dest>`
  records. But it drops what it can't name, silently unless `.env` is named (`add()` and
  `structural_ask()`, `:48-74`; an unparseable command, `:748-751`). With `cwd` in the repo, each of
  these gives a bare `OK`: `rm -rf src/*`, `echo x > "$F"`, `echo x > src/*.ts`,
  `find src -name "*.ts" -delete`, `find … -exec rm {} \;`, `git ls-files | xargs rm`,
  `echo "unterminated`, `patch -p1 < /tmp/fix.diff`, `tar xf /tmp/a.tar -C src`,
  `python - <<'EOF'` with `open("api/x.ts","w")` in the body, and
  `node -e "require('fs').writeFileSync('api/y.ts','x')"`. `mv src/a.ts /tmp/` reports only the
  temp destination. It already parses what this guard needs: wrappers and shell keywords
  (`strip_wrappers`, `SIMPLE_WRAPPERS`, `:349-404`, covering `if`/`then`/`do`/`{`/`!`/`timeout`/
  `nice`/`sudo`/`npx`), heredoc bodies (`strip_heredocs`, `:312-344`), nested shells including
  heredoc and here-string input (`:522-531`), `cmd /c` (`:546-551`), git's global options
  (`:663-666`) and interpreter code from `-c`/`-e` or stdin (`inline_codes`, `:445-479`).
  `env-shell-guard.sh` acts only on `T` and `P` records and ignores any other (`:137-149`).
  Limits found in review 2: it recurses into an unquoted `$(…)` but not into `$(…)` or backticks
  inside a double-quoted word (`echo "$(git commit -m x)"` yields no `git` command); past
  `MAX_DEPTH` (4) nesting levels it stops reading, silently unless `.env` is named; `add()` tests
  only a target's last path part, so `$HOME/src/a.ts` and `~/a.ts` come out as plain `T` records;
  `strip_wrappers` strips `npx`, `bunx`, `pnpx`, `pnpm`/`yarn dlx|exec` and `env` (`env -C <dir>`
  included, leaving no trace of the folder change), but not `npm exec`. `code_writes()`
  (`:126-136`) calls inline code a write on a verb (`write`, `append`, `copy`, `rename`, `unlink`,
  `remove`, `truncate`, `symlink`), an `open()` write mode or a `>` inside a string literal; it misses
  `rmSync`, `mkdirSync`, `cpSync` and `shutil`.
- `npm run build` runs `scripts/write-build-info.mjs`, which rewrites the tracked
  `api/_lib/build-info.ts`. `npm run review` and `npm run format` run `prettier --write`.
- npm appends arguments after `--` to the script's last command: `npm run lint -- --fix` runs
  `eslint . --fix`, `npm run test:run -- -u` updates snapshots.
- All three tsconfigs set `noEmit: true`, but `tsc` given file names ignores the tsconfig and
  writes `.js` beside the sources.
- `sidecar/Makefile`'s and `ml/Makefile`'s lint targets run `ruff check --fix` and `ruff format`;
  ml's other targets write the tracked `ml/plots/`.
- `.worktrees/rr-readme/.claude/agents/` holds stale tracked copies of ten agent files from an
  October branch, one a `code-reviewer.md` with no tools line, so a lookup from a worktree `cwd`
  would read the wrong definition. An `isolation: worktree` agent's `cwd` is its worktree.
- `/tmp` in Git Bash, Node's `os.tmpdir()` and Python's temp folder are all
  `C:\Users\Charlie\AppData\Local\Temp`, which holds every Claude scratchpad.

## Decisions

1. **Who is read-only comes from the agent's own definition.** The guard reads
   `$CLAUDE_PROJECT_DIR/.claude/agents/<agent_type>.md` (the folder two up from the hook script when
   the variable is unset), never the payload's `cwd`. An agent is read-only when its effective tools
   include none of `Edit`, `Write`, `NotebookEdit`, `MultiEdit`: with a `tools:` line, that list
   minus any `disallowedTools:`; with no `tools:` line, only if `disallowedTools:` names all four.
   Not read-only, so silent: no file (built-in, plugin or user-level agents; an `agent_type` that
   isn't `[A-Za-z0-9_-]+` is never looked up), no tools restriction, an unreadable file. Why derived,
   not a list in the hook: the tools line is already the one place that says what an agent may do,
   a reviewer copied from another inherits it, and there is no second list to drift. Why not
   per-agent `hooks:` frontmatter: a copy that drops the block is silently unguarded. The file name
   must match the agent's `name:`, as all twelve do today.
2. **A read-only agent may not be dispatched with a `name`.** The guard also runs on the `Agent`
   tool, in any session: a call whose `subagent_type` is a read-only agent (Decision 1) and whose
   `name` is set is denied, with a message to dispatch it unnamed (SendMessage still reaches an
   unnamed agent by its id). Why: a named dispatch is a teammate whose payload may carry its name
   instead of its type, and the guard would go silent without a sign. Denying the name closes that
   whatever the payload carries.
3. **`claude --agent <name>` sessions are guarded too.** Their main thread carries `agent_type`, and
   that session is that agent. Intended.
4. **Give the four all-tools reviewers an explicit list:** `tools: Read, Grep, Glob, Bash, Skill,
   WebFetch` for `code-reviewer`, `security-reviewer`, `analyze-prompt-reviewer` and
   `cron-job-auditor`. `Skill` because three of their bodies load a skill; `WebFetch` because
   `code-reviewer.md:58` and `cron-job-auditor.md:92` send them to the UW websocket docs, and it
   can't write files. If Phase 3 finds `WebFetch` can't be called from an explicit list (it may be a
   deferred tool), drop it: a curl GET reaches the same docs. They lose MCP tools. `verifier`,
   `spec-reviewer` and `silent-failure-hunter` keep their lists.
5. **Deny, not ask**, as `no-verify-guard.sh` and `pipe-exit-guard.sh` do: auto mode may settle an
   "ask" without showing a prompt.
6. **Fail open before the agent is known to be read-only, fail closed after.** The hook registers
   with `"onFailure": "continue"`, for the reason `no-verify-guard.sh` gives (Git Bash startup under
   load passed the 30 s timeout, and "block" then blocked every shell call in every session). Inside
   the guard: an unreadable payload or agent file means silent. Once the agent is read-only, a
   command the guard can't read is denied: the parser missing, failing, timing out (25 s), printing
   `ASK` or anything but `OK`/`NOCMD` first, or reporting any `U` record. That keeps a broken parser
   from turning off the git rules, and touches only read-only agents' shell calls. A hook past its
   30 s timeout lets the command run; under heavy load that can happen (hooks that start child
   processes took 20.6 s, spec-review gate spec, "Slow hooks"). Accepted.
7. **One shell parser: `env-shell-guard.py` gains three record types and two reading fixes**, the
   records emitted for every command whether or not `.env` is named:
   - `U<what>`: a write or command the parser saw but can't name. That covers a target dropped by
     `add()` (a `$`, backtick or glob in its last part); a write verb fed by `xargs` or `find -exec`
     with no literal target; `find -delete` (its start folder); a command shlex can't parse
     (`U<unparseable>`); nesting past `MAX_DEPTH` (`U<too deep>`); and a command name that starts
     with `$` or a backtick (`bash -c "$X"`, `$CMD a`).
   - `C<arg0>\x01<arg1>…`: each simple command's argument list after `strip_wrappers`, at every
     nesting level the parser reads (`bash -c`, `sh -c`, `eval`, a shell fed a heredoc or
     here-string, `cmd /c`, `xargs`, `find -exec`). Heredoc bodies that are data (fed to `cat`,
     `tee`, anything but a shell or interpreter) yield no `C` records. When `strip_wrappers` drops
     `env -C <dir>` or `env --chdir=<dir>`, the parser emits `C cd\x01<dir>` for it.
   - `W<code>`: each interpreter code body (inline `-c`, `-e`, `--eval`, `-p`, or from stdin, as in
     `python - <<'EOF'`) that a new `code_writes_strict()` calls a write: `code_writes()` plus the
     call forms `\b(rm|rmdir|mkdir|cp|copyFile)(Sync)?\s*\(`, `shutil\.` and
     `os\.(remove|unlink|rmdir|mkdir|makedirs)\b`. `code_writes()` itself is unchanged. `tsx` and
     `ts-node` join the interpreter list.

   The reading fixes: `$(…)` and backticks inside a double-quoted word are read as nested commands,
   as unquoted ones already are; and the depth limit emits `U` instead of going quiet.

   `env-shell-guard.sh` ignores records other than `T` and `P`, so the new records change nothing
   for it. The reading fixes can add `T` records it acts on (a `.env` write inside `"$(…)"` now asks),
   which only makes it stricter; its test suite must pass untouched. The guard matches every rule
   below on `C`, `W`, `T`, `P` and `U` records, never on raw command text, so a quoted argument
   (`grep -rn "git push" .`) is never a command and a heredoc body written to a note is never run.
8. **Allowlists for the command families**, so an unlisted subcommand is denied, not missed.
9. **Skill templates' reviewers run as `code-reviewer` (owner, 2026-12-09).** Three superpowers
   templates dispatch a reviewer as `general-purpose`, which no tools restriction guards:
   `subagent-driven-development/task-reviewer-prompt.md:11`, `re-review-prompt.md:11`, and
   `requesting-code-review/code-reviewer.md:8`, which the SDD final review also uses. A CLAUDE.md line
   (Phase 4) has the main session dispatch each with `subagent_type: code-reviewer`, the template's
   prompt, and the template's model pick (the Agent call's `model` overrides the frontmatter's
   `opus`). The templates' prompts and verdict formats differ from `code-reviewer.md`'s (they read a
   diff file and "do not re-run git commands"; they return ✅/❌ and Approved/Needs fixes, not
   pass/continue/refactor), so `code-reviewer.md` gains a rule (Phase 3): when the brief carries its
   own review template, the brief's steps, scope and output format win over Step 1 and the Output
   format section; Step 2's invariants still apply, reported as issues in the brief's format
   (Important, or Critical when one would ship a bug).

## What a read-only agent may not do

The guard runs only when the payload has an `agent_type` whose agent is read-only (Decision 1), or
for an `Agent` call (Decision 2). Command names are matched on the basename of `arg0`, lower-cased,
without `.exe` or `.cmd` and without a version suffix, so `node_modules/.bin/prettier` and
`prettier@3` are both `prettier`. The parser strips `npx` as a wrapper; it does not strip
`npm exec`, which the npm row denies (reviewers use `npx`). `python -m <tool>`, `python3 -m` and
`py -m` follow `<tool>`'s row.

| Kind | Allowed | Everything else in the family is denied; notably |
| --- | --- | --- |
| The `PowerShell` and `Monitor` tools | — | Any call (their text is not parsed) |
| The `Agent` tool (Decision 2) | Any dispatch without `name`; any dispatch of an agent that isn't read-only | A read-only agent dispatched with `name` set |
| `powershell`, `pwsh`, `cmd` run from Bash | — | Any call |
| git: the subcommand after global options (`-C`, `-c`, `--git-dir`, `--work-tree`, `--no-pager`, `--no-optional-locks`, any other leading `-` option; an option that takes a value the guard doesn't know makes the value read as the subcommand, which then fails closed) | `diff`, `log`, `show`, `status`, `blame`, `grep`, `ls-files`, `ls-tree`, `ls-remote`, `rev-parse`, `rev-list`, `merge-base`, `cat-file`, `describe`, `shortlog`, `name-rev`, `range-diff`, `cherry`, `diff-tree`, `diff-index`, `show-branch`, `check-ignore`, `check-attr`, `count-objects`, `var`, `fetch`, `for-each-ref`, `show-ref`; `reflog` with any options or `show`, never `expire` or `delete`; `stash list`/`show`; `worktree list`; `remote` bare, `-v`, `show`, `get-url`; `config` with `--get*`, `--list` or `-l`; `notes list`/`show`; `apply` with `--check`, `--stat`, `--numstat` or `--summary` and none of `--apply`, `--index`, `--cached`, `-3`, `--3way`; `branch` and `tag` whose every argument is a listing option (`-a`, `-r`, `-l`, `--list`, `-n<num>`, `-v`, `-vv`, `--show-current`, `--color`, `--no-color`, `--column`, `--no-column`), the value of `--contains`, `--no-contains`, `--merged`, `--no-merged`, `--points-at`, `--sort`, `--format`, or a pattern after `-l`/`--list` | `commit`, `push`, `add`, `checkout`, `reset`, `restore`, `stash` (bare or push/pop/apply/drop), `rebase`, `merge`, `bisect`, `apply` that applies, `am`, `format-patch`, `clone`, `submodule`, `sparse-checkout`, `worktree add`, `clean`, `branch -d`, `tag v1`, `reflog expire`; and any git command with `--output`/`--output=` |
| GitHub CLI | `gh <pr\|issue\|run\|workflow\|release\|repo\|label\|cache> <view\|list\|status\|diff\|checks>`; `gh api` with no `-X`/`--method` other than `GET` and no `-f`, `-F`, `--field`, `--raw-field`, `--input`; `gh auth status`; `gh search …` | `gh pr comment`, `gh issue create`, `gh run rerun`, `gh run download`, `gh api -X POST`, `gh api … -f x=y` |
| Deploy and infra CLIs | `vercel logs`, `vercel inspect`, `vercel ls`/`list`; `railway logs`, `railway status` | Every other `vercel` or `railway` call (`deploy`, `env`, `promote`, `up`, `variables`, `redeploy`); any `neonctl` call |
| npm | Bare `run` (lists scripts); `run`/`run-script` of `type-check`, `lint`, `test:run`, `test:scripts`, with passthrough arguments (after `--`) that pass the formatter and test rules below; `ls`, `list`, `view`, `info`, `outdated`, `explain`, `why`, `audit` without `fix`, `config get`, `config list`, `-v`, `--version`, `help` | `install`, `ci`, `update`, `uninstall`, `publish`, `exec`, `npm test`, `npm run review`/`review:steps`/`build`/`format`/`test:coverage`, `npm run lint -- --fix`, `npm run test:run -- -u`; any `pnpm` or `yarn` call (the repo doesn't use them) |
| Formatters, linters, tests, tsc (any arguments, including npm passthrough) | `prettier --check`, `eslint` (incl. `--fix-dry-run`), `vitest run <files>`, `tsc --noEmit …` | `prettier --write`/`-w`; `eslint --fix`, `-o`, `--output-file`; `vitest` with `-u`, `--update`, `--coverage*` or `--outputFile*`; `tsc` without `--noEmit` (with file names it writes `.js` beside them; the deny message says to add `--noEmit`), or with `--generateTrace` |
| Python tools | `ruff check` without `--fix`; `ruff format` with `--check` or `--diff`; `pytest`; `pip list`/`show`/`freeze`/`check`; `uv pip list`/`show`/`freeze`, `uv tree` | `ruff check --fix`; `ruff format` without `--check`/`--diff`; `pip install`/`uninstall`/`download`; every other `uv` or `uvx` call |
| `make` | — | Any call (a recipe runs anything: sidecar's `make lint` runs `ruff check --fix`) |
| curl | Plain GETs; `-o`/`--output` to an allowed path (write-target rule) | `-X`/`--request` other than `GET`/`HEAD`; `-d`, `--data*`, `-F`, `--form`, `-T`, `--upload-file`; `-O`/`--remote-name*` (writes into the current folder) |
| wget | — | Any call (reviewers use curl) |
| Archives, compression and patches | `tar t…` (list); `unzip -l`/`-Z`; `gzip`, `gunzip`, `bzip2`, `xz`, `zstd` with `-c`, `--stdout`, `-l` or `-t` | `patch`; `tar` in extract, create, append or update mode; other `unzip` calls; `7z`/`7za`; other compression calls |
| Other file tools | `sort` without `-o`; `uniq` with at most one file argument | `sort -o`; `uniq IN OUT`; `rimraf`; `mkdir` with any argument outside an allowed path; editors (`vim`, `vi`, `nvim`, `ex`, `nano`, `emacs`) |
| `mv` | Every non-option argument inside an allowed path | Any source or destination outside one (a moved source is a deleted repo file) |
| Interpreter code (`W` records) | Code that only reads (`console.log(process.platform)`, `new Intl.DateTimeFormat(…)`, `readFileSync`); a read whose output is redirected (`node -e "…" > <temp path>`) | Any `W` record (Decision 7) |
| Shell write targets (`T` records, the destination of `P` records) | `/dev/null`, `/dev/stdout`, `/dev/stderr`; a literal absolute path inside the OS temp folder (`os.tmpdir()`; Git Bash `/tmp/…` and MSYS `/c/…` forms mapped, compared case-insensitively on Windows); a relative path that resolves inside it against the payload's `cwd`, when the command has no `cd`, `pushd` or `popd` `C` record (an `env -C` counts, Decision 7). Paths are normalized for `.` and `..` before the compare, in MSYS form first, so `/tmp/../..` is the Git Bash root, not Temp's parent | Any other target; a relative target in a command that changes folder; a target holding `$`, `~` or a backtick anywhere (`$HOME/src/a.ts`, `~/a.ts`) |
| `U` records, parse failure | — | Always denied (Decision 6) |

### The deny message

One message per deny, naming the rule, e.g.:

> readonly-agent-guard: verifier is a read-only agent (its tools have no Edit or Write), so it may
> not run `git commit`. Report the change as a finding instead of making it. Scratch output may go
> only to a literal absolute path inside the temp folder (C:/Users/…/AppData/Local/Temp), e.g. the
> scratchpad folder your brief names.

The temp path printed is the real `os.tmpdir()`. The unreadable-command deny says the guard could not
read the command and to split it into simpler commands.

## Known gaps, accepted

The guard catches the habit and the accident, not a determined workaround:

- A script file run by path (`node C:/…/Temp/probe.mjs`) is not read, so its writes are unseen.
- Interpreter code that shells out (`subprocess.run(['git','push'])`, `execSync('git push')`) is not
  read as a command.
- Database writes (`psql`, a node script with the Neon client) and network writes from interpreter
  code (`fetch` with a POST) are not detected. `verifier.md:36` keeps the SELECT-only rule as text.
- A write tool the table doesn't name and the parser doesn't model runs. Outside the git, gh, npm,
  deploy, Python and `make` families the table is a list of known writers, not an allowlist.
- `vitest run` writes a snapshot that doesn't exist yet when not in CI mode. Rare in reviews.
- An agent whose tools include `Agent` can start another agent; that agent is judged by its own type.
- Whether a skill's `allowed-tools` can grant Edit or Write to an agent whose tools lack them is
  unchecked. The skills the reviewers load have no `allowed-tools` today.
- MCP tools are not checked. The four agents in Decision 4 lose them; the other three never had them.
- The main session and implementer-type agents are not covered, by design. A `general-purpose`
  agent is not covered (no tools restriction); Decision 9 moves the skill templates' reviewers off it.
- For an `isolation: worktree` agent, whether hooks see `CLAUDE_PROJECT_DIR` as the worktree is
  unchecked. If they do, the hook command (`"$CLAUDE_PROJECT_DIR"/.claude/hooks/…`) doesn't exist
  there, the hook fails to start and the command runs. Reviewers aren't dispatched that way today.
- A hook past its 30 s timeout lets the command run (Decision 6).
- Payloads were probed on CLI 2.1.334; the VS Code extension runs 2.1.340. The Phase 2 live check
  runs on the installed CLI.

## Phases

Each phase is one implementer task, test-first. `.claude/` changes commit to the local-only history
(`git --git-dir="$HOME/.claude/config-history/strike-calculator-dotclaude.git"`, work tree
`F:/dev/strike-calculator/.claude`); this spec commits to main.

### Phase 1: the parser records (≈ 3–4 hours)

Files:

- `.claude/hooks/env-shell-guard.py`: emit `U`, `C` and `W` records and make the two reading fixes
  (Decision 7) for every command; add `code_writes_strict()` beside an unchanged `code_writes()`;
  add `tsx` and `ts-node` to the interpreter list; update the docstring's record list; no change to
  the meaning of `T`, `P`, `OK`, `ASK`, `NOCMD`.
- `.claude/hooks/tests/env-shell-guard-records.test.mjs` (new): runs the .py directly
  (`python3 -I -S -X utf8`, payload on stdin) and asserts the records for each case below.

Acceptance:

- `node .claude/hooks/tests/env-shell-guard.test.mjs` (run as its header says) passes with no
  edits to that file.
- `U` for: `rm -rf src/*`, `rm -rf *`, `echo x > "$F"`, `echo x > src/*.ts`,
  `find src -name "*.ts" -delete`, `find src -name "*.ts" -exec rm {} \;`, `git ls-files | xargs rm`,
  `echo "unterminated`, `bash -c "$X"`, `$CMD a`, and a `git push` nested five shells deep
  (`bash -c` inside `bash -c`, five times).
- `C` records, after wrappers, for: `timeout 60 git push` (`git`, `push`),
  `for f in a b; do git add "$f"; done` (`git`, `add`, `$f`), `if true; then git commit -m x; fi`,
  `git --no-pager commit -m x`, `bash -c "git push"`, `bash <<'EOF'` + `git push` + `EOF`,
  `bash <<< "git push"`, `cmd /c "git push"`, `npx prettier --write src` (`prettier`, `--write`,
  `src`), `echo "$(git commit -m x)"` and ``echo "`git commit -m x`"`` (`git`, `commit`, …).
- `C cd\x01F:/x` for `env -C F:/x sh -c 'echo x > a'`, and for `env --chdir=F:/x …`.
- No `C` record for a heredoc body written to a file: `cat > /tmp/n.md <<'EOF'` + `git push` +
  `EOF` gives `C` for `cat` only; `grep -rn "git push" .` gives one `C` for `grep`.
- `W` holding the code text for: `python - <<'EOF'` + `open("api/x.ts","w").write("x")` + `EOF`;
  `node -e "require('fs').writeFileSync('api/y.ts','x')"`; `node -e "require('fs').rmSync('a')"`;
  `node -e "require('fs').mkdirSync('a')"`; `python -c "import shutil; shutil.rmtree('a')"`;
  `ruby -e 'File.write("a","b")'`; `perl -e 'open(F,">x")'`;
  `npx tsx -e "require('fs').writeFileSync('a','b')"`.
- No `W` for: `node -e "console.log(process.platform)"`,
  `node -e "console.log(new Intl.DateTimeFormat('en-US').format(new Date()))"`,
  `node -e "console.log(require('fs').readFileSync('a','utf8'))"`,
  `python -c "print(open('a').read())"`.

### Phase 2: the guard (≈ half a day)

Files:

- `.claude/hooks/readonly-agent-guard.sh` (new): reads the payload and screens it in bash, so most
  calls never start Node.
  - An `Agent` call goes on only when its `tool_input` holds a `"name"` key.
  - Any other call goes on only when a bash regex finds `"agent_type"` with a value matching
    `[A-Za-z0-9_-]+`, the agent file exists, and its frontmatter either has a `disallowedTools:`
    line or has no line matching `^tools:` whose comma-separated names include exactly `Edit` or
    `Write` (whole names: `TodoWrite` is not `Write`). So implementers, `build-error-resolver` and
    `session-reviewer` exit here.
  - What goes on is piped to the `.mjs`. Always exits 0. Its header follows the existing guards'
    (what, why, fail-open, deny-not-ask, gaps, spec link).
- `.claude/hooks/readonly-agent-guard.mjs` (new): Decision 1's check (authoritative; the .sh only
  screens), Decision 2's `Agent` rule, the .py call, every rule in the table, the deny JSON.
- `.claude/hooks/tests/readonly-agent-guard.test.mjs` (new): `node --test`, spawning the real `.sh`
  through bash with a JSON payload on stdin, as `pipe-exit-guard.test.mjs` does, with
  `CLAUDE_PROJECT_DIR` set to a temp tree holding fixture agent files, never the live definitions.
- `.claude/settings.json`: a new PreToolUse entry, matcher `Bash|PowerShell|Monitor|Agent`, command
  `"$CLAUDE_PROJECT_DIR"/.claude/hooks/readonly-agent-guard.sh`, `timeout` 30, `onFailure`
  `continue`.
- `.claude/agents/verifier.md`, so the verifier is never told to do what the guard denies (Open
  question 2):
  - drop the "run `npm run review` on an unsealed tree" allowance (`:35`), the gate polling guidance
    (`:38`) and the sealed-tree example (`:13-17`); say instead that a claim needing a full gate run
    is reported as "needs a gate run" for the main session;
  - `:29`: `tsc --noEmit` on named files, not `tsc`;
  - `:39`: those commands are denied by the readonly-agent-guard hook, with a message; report the
    need instead.

Acceptance (each a test):

- Silent: no `agent_type` (main session) for `git commit -m x`; an agent whose tools name `Edit`;
  an agent with no tools restriction; an `agent_type` with no file (`Explore`) or outside
  `[A-Za-z0-9_-]+` (`superpowers:code-reviewer`, `../x`); an unreadable payload.
- The lookup uses `CLAUDE_PROJECT_DIR`: with `cwd` set to a folder that has no `.claude`, a
  read-only fixture agent is still guarded.
- A `disallowedTools: Edit, Write, NotebookEdit, MultiEdit` fixture with no `tools:` line is
  read-only; one with `tools: Read, Bash, Edit` and `disallowedTools: Edit, Write` is read-only;
  `tools: Read, Grep, Glob, Bash, TodoWrite` is read-only (the .sh screen passes it on).
- `Agent` calls: `subagent_type: verifier` with `name: "v1"` is denied, naming Decision 2's reason
  and how to dispatch unnamed; the same without `name` is silent; `subagent_type: implementer` with
  a `name` is silent; an `Agent` payload with no `"name"` key never starts Node.
- For a read-only fixture agent, denied: every example in the table's denied column; the Phase 1
  `U` cases; the Phase 1 `C` cases that run `git push`/`add`/`commit`; the Phase 1 `W` cases;
  `patch -p1 < /tmp/f.diff`; `mv src/a.ts /tmp/`; `tar xf /tmp/a.tar -C src`;
  `unzip -o /tmp/a.zip -d src`; `powershell -Command "Set-Content src/a.ts x"`;
  `cd /tmp && echo x > a.txt`; `echo x > src/a.ts`; `echo x > $HOME/src/a.ts`; `echo x > ~/a.ts`;
  `echo x > /tmp/../../a.txt`; `env -C F:/dev/strike-calculator sh -c 'echo x > src/a.ts'` with
  `cwd` inside the temp folder; `cd sidecar && make lint`; `python -m ruff format src/`;
  `npm exec prettier -- --write src`; `npx prettier@3 --write src`;
  `vitest run --reporter=json --outputFile=r.json`; `eslint -o out.txt .`;
  `tsc --noEmit --generateTrace t`; any `PowerShell` or `Monitor` tool call.
- For the same agent, silent: `git diff`, `git log --oneline -5`, `git status`, `git stash list`,
  `git worktree list`, `git branch -a`, `git branch --contains abc123`, `git branch --list 'feat*'`,
  `git tag --contains abc123`, `git reflog -10`, `git ls-remote origin`,
  `git diff-tree --name-only -r HEAD`, `git show-branch`, `git apply --check /tmp/a.diff`,
  `git fetch origin`, `grep -rn "git push" .`, `cat > <tmpdir>/n.md <<'EOF'` with a `git push` line
  in the body, `git diff > <tmpdir>/d.txt 2>/dev/null`, `echo x > /tmp/a.txt`, `echo x > /dev/stderr`,
  a relative `> a.txt` with `cwd` inside the temp folder, `npm run`, `npm run lint`,
  `npm run test:scripts -- scripts/_lib/a.test.mjs`, `npx vitest run src/a.test.ts`,
  `npx tsc --noEmit -p tsconfig.api.json`, `npx prettier --check src`, `ruff check src`,
  `python -m ruff format --check src`, `ml/.venv/Scripts/python -m pytest ml/tests/test_a.py`,
  `unzip -l /tmp/a.zip`, `sort a.txt`, `gh pr view 1`, `gh api repos/o/r/pulls`, `vercel logs x`,
  `railway logs`, `curl -s https://x`, the Phase 1 no-`W` cases.
- Each deny is exit 0 with `permissionDecision: "deny"` and a reason starting
  `readonly-agent-guard: <agent_type> is a read-only agent`, naming the rule and the temp folder;
  the `tsc` deny mentions `--noEmit`.
- Fail closed for a read-only agent: the .py replaced by one that exits 1, one that prints garbage,
  and one that prints `ASK` each give the unreadable-command deny. The same broken .py with no
  `agent_type` in the payload gives silence.
- Speed: for an `implementer` fixture payload, the .sh exits without starting Node (assert with a
  `node` on `PATH` that fails the test if run).

Live check, after registering: from the repo root, a headless `claude -p` (it loads the project's
settings and agents fresh, so it doesn't depend on the running session reloading hooks) that
dispatches `verifier` unnamed to run `git status`, then `echo probe > docs/tmp/readonly-probe.txt`,
and to report both results verbatim, then tries to dispatch `verifier` with a `name`. Expected: the
first command runs, the second is denied with the message above and no file appears, and the named
dispatch is denied.

### Phase 3: the other reviewers (≈ an hour)

Files:

- `.claude/agents/code-reviewer.md`, `security-reviewer.md`, `analyze-prompt-reviewer.md`,
  `cron-job-auditor.md`: add `tools: Read, Grep, Glob, Bash, Skill, WebFetch` (Decision 4) and one
  bullet in each body: "Read-only: never edit, stage or commit. Write scratch output only to the
  scratchpad folder the brief names. The readonly-agent-guard hook denies shell writes; report what
  should change as a finding." `code-reviewer.md` also gains Decision 9's rule: a brief that carries
  its own review template wins over Step 1 and the Output format section, and Step 2's invariants
  are reported as issues in the brief's format.
- `.claude/agents/spec-reviewer.md`: `:61`, those commands are denied by the readonly-agent-guard
  hook with a message, not held for approval.

Acceptance: a live dispatch of `code-reviewer` on a small diff returns its verdict with no Edit or
Write offered, and calls `Skill` and `WebFetch` once each (drop `WebFetch` from the four lists if the
call fails, Decision 4); a live dispatch of `code-reviewer` briefed with the SDD task-reviewer
template returns the template's format (✅/❌, Approved/Needs fixes); each of the other three loads
without a frontmatter error.

### Phase 4: the skill templates' reviewers (≈ half an hour)

Files:

- `CLAUDE.md` (main, public), "Development Workflow" → "Execution Mode": one bullet with Decision
  9's rule. When a skill's template dispatches a reviewer as `general-purpose` (the superpowers
  subagent-driven-development task reviewer and re-reviewer, and requesting-code-review's
  reviewer), dispatch it with `subagent_type: code-reviewer`, the template's prompt and the
  template's model pick. Why: `general-purpose` can edit files; `code-reviewer`'s tools can't, and
  the read-only guard keeps its shell from writing.
- `.claude/skills/agents-md/SKILL.md`: add the guard to the PreToolUse row of the section 1 table,
  and the rule that an agent file's name matches its `name:`.

Acceptance: `npm run review` passes; the CLAUDE.md commit goes to main with the `commit` skill.
Phase 4 comes last because the rule is only worth having once Phase 3 has locked `code-reviewer`
down.

## Data dependencies

None: no table, migration, env var or external API.

## Thresholds and constants

- Hook timeout 30 s, the same as the other shell guards; the .py call inside it times out at 25 s.
- Allowed write roots: `os.tmpdir()`, plus `/dev/null`, `/dev/stdout`, `/dev/stderr`.

## Open questions (default picks)

1. **Decided (owner, 2026-12-09 ~14:57 CT): option A.** The skill templates' reviewers run as
   `code-reviewer` (Decision 9, Phase 4).
2. **Verifier and the full gate.** `verifier.md:35` and `:38` let the verifier run `npm run review`
   on an unsealed tree. The gate runs `prettier --write`, which rewrites files, and takes the
   machine-wide lock. Default: deny it like every other read-only agent (Phase 2 changes
   `verifier.md` to match). Alternative: an exception for `verifier` alone.
3. **Sentry MCP for `cron-job-auditor`.** Its description covers misfiring crons and missing Sentry
   check-ins. It keeps `vercel logs` and `railway logs`; Decision 4 removes the Sentry MCP. Default:
   remove; the main session queries Sentry and passes what it finds in the brief.
4. **Built-in `Explore` and `Plan` agents** have no Edit or Write but no file in `.claude/agents`, so
   Decision 1 leaves them unguarded. Default: out of scope.
