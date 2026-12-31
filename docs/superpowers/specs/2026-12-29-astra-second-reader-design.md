# Astra as a second reader (design)

**Date:** 2026-12-29. **Status:** Phases 1 and 2 are done ("As built", under Phases). The owner saw the results on 2026-12-30 and approved the trial. Phase 3 is built, so the trial is running. Phase 4 ends it, on 2027-01-31 at the latest. The design had two adversarial reviews and every finding is settled here. The second round's fixes weren't reviewed again, because two rounds is the limit.

## Goal

Before the owner reads a new spec or an owner-reads change, OpenAI's Astra model reads it too, and Claude checks what Astra says, so a mistake that Claude's own reviewers miss has one more chance of being caught.

## Why

Claude writes the work here and Claude reviews it. A model trained by another company may miss different things. On 2026-12-29 we tested that on six old commits that each shipped a bug someone found later. Both models got the same neutral prompt.

| Known bug                                 | Astra with a shell, 2 runs | Claude Opus 5.6, 2 runs | Astra with no tools, 1 run |
| ----------------------------------------- | -------------------------- | ----------------------- | -------------------------- |
| Late trades rebuild a pruned bucket       | caught                     | caught                  | caught                     |
| Christmas treated as a trading day        | caught                     | missed                  | missed                     |
| A hung database write has no time limit   | missed                     | caught                  | caught                     |
| Too few IV readings stored as real zeros  | partly                     | partly                  | caught                     |
| Sentry throttle loses its held-back count | partly                     | partly                  | caught                     |
| Take-It rounding differs from XGBoost's   | missed                     | missed                  | missed                     |

Where a model ran twice, both runs scored the same.

The first shell run of each also reported other problems. Three `verifier` agents checked those 40 distinct claims without knowing which model made them:

|                     | Astra with a shell | Claude |
| ------------------- | ------------------ | ------ |
| Real                | 12                 | 16     |
| Minor or accepted   | 17                 | 11     |
| Wrong               | 0                  | 1      |
| Couldn't be settled | 1                  | 1      |

Some claims came from both, so the columns add up to more than 40. Of the 17 real ones, Astra alone found 1 and Claude alone found 5.

**What this supports:** a trial, not more. Astra isn't the better reviewer. It caught one known bug that Claude missed twice, and it added one real finding of its own.

**What it doesn't show:**

- **Six commits is a small sample**, picked because their bugs were found later.
- **The mode this design uses has one run behind it**, on a text built by a throwaway script. The repeat failed on the ChatGPT account's usage limit. That run missed the Christmas bug, the best argument for Astra, although `isFuturesMarketOpen` in `src/utils/timezone.ts` was in the text it got. Its extra findings weren't checked.
- **Nobody has tried Astra on a spec.** All six cases were code.
- **A second look by Claude might do as well.** After one Claude read of the six commits, Astra added two real findings: the Christmas bug and one of the 17. Two of Claude's own real findings showed up in its first run and not in its second, so a repeat read by Claude adds about as much. Whether Astra beats that is the question that decides if it's worth keeping.

Phase 2 closes the second and third gaps before the step becomes a rule. The trial itself answers the fourth (section 7).

## Owner decisions

- 2026-12-29: liked the flow "Claude writes, Astra reviews, Claude fixes what it agrees with and disputes the rest".
- 2026-12-29: "write the spec for adding astra as a second reader", in answer to a proposal of a read-only second reader for new specs and owner-reads changes, not for every commit.
- 2026-12-30: **"Build and test, then ask me"**, picked over running the whole trial at once, over a second Claude read with no OpenAI, and over dropping it. So the work stops after Phase 2, and nothing reaches daily work before the owner has seen the results.
- 2026-12-30, with Phase 2's results in hand: **"Start the trial"**. They had been told that the rule in section 7 would drop Astra on those numbers, and that nine items are too few to go by.
- 2026-12-30: stay on ChatGPT Plus.
- 2026-12-30: login and token changes are included, and the script runs without asking each time ("Open questions", at the end).

Two things differ from the flow the owner liked. There is no back-and-forth: a `verifier` checks each finding against the code, which settles it better than two models arguing. And Astra gets a prepared text instead of a shell, for the reason in the next section.

## Approaches considered

|                 | How Astra sees the work                                       | Trade-off                                                                                                                                                                                                             |
| --------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A (default)** | One prepared text: the diff or doc, plus the files it touches | It can't read this machine. 25 to 51 s a review. It can't look up a file we left out.                                                                                                                                 |
| B               | A read-only shell in a copy of the repo                       | It can follow any lead, and it caught the Christmas bug twice. But Codex's read-only mode on Windows stops writes, not reads: a test with a made-up file showed it can read outside its folder. 64 to 135 s a review. |
| C               | B inside WSL or Docker                                        | Would contain the reads. Another environment to build and look after, and untested. Worth a look only if A passes its trial and its misses trace back to missing files.                                               |
| D               | An MCP bridge that lets the two models talk                   | More parts, a second program holding the ChatGPT login, and no gain over a script: the review is one question and one answer.                                                                                         |

A isn't clearly cheaper. It used about 74,000 input tokens a review against 470,000 to 650,000 for B, but most of B's were cached repeats. New input was about the same, 60,000 to 70,000. How the ChatGPT plan counts cached tokens is unknown.

## Goals

1. Every new spec and every owner-reads change gets one Astra read after Claude's review passes and before the owner's message.
2. The owner never sees a raw claim from it. They see what survived a check.
3. A run that failed is never reported as a clean review.
4. After a fixed number of runs, the numbers say keep or drop, and they can say drop.

## Non-goals

- Replacing a reviewer. `spec-reviewer`, `code-reviewer`, the review tiers and the owner's own read all stay as they are.
- Ordinary commits, plans, or anything outside this repo. A plan's mistakes also get caught by the build, its tests and its reviews.
- Astra writing code, running commands or editing a file.
- A hook that enforces the step. During the trial it is a rule in `CLAUDE.md`. If Astra is kept, a hook can come later.
- Buying ChatGPT credits or a bigger plan.

## Anti-goals (a failure even if it works)

- The owner reading more, not less, because of unchecked claims.
- Work held up by OpenAI. A usage limit costs seconds, and a hung connection to it costs 3 minutes at most.
- A second reader that finds nothing new and stays because nobody looked at the numbers.
- Anything untracked, such as an `.env` file, leaving this machine.

## Design

### 1. When it runs

| Item                  | Runs after                                                                                | Runs before                    |
| --------------------- | ----------------------------------------------------------------------------------------- | ------------------------------ |
| A new spec            | the `spec-reviewer` findings marked `author` are settled and the doc is committed locally | the owner gets the spec        |
| An owner-reads change | the Strict review returns `pass` and the change is committed on its worktree branch       | the owner gets the one message |

"New spec" means a new file in `docs/superpowers/specs/`. "Owner-reads change" means what `CLAUDE.md` means by it, so a change only to comments, formatting or tests doesn't count, and a revert doesn't wait.

Running last means Astra doesn't spend its findings on what Claude already fixed.

One run per item. If a finding leads to a fix, the fix goes through the normal review again (Strict for code), not through Astra again.

**How often:** in the 30 days to 2026-12-29 the repo gained about 80 specs, and 159 commits touched owner-reads paths (73 of them in the research ledger). The second number is a ceiling, because one change can be several commits. So expect two or three specs a day and up to five changes.

**The delay:** in Phase 2 both reads together took at most 132 s, because they run at the same time. The `verifier` takes most of the rest. So during the trial an item reaches the owner roughly 10 to 15 minutes later than it does now.

**The allowance:** the test's 34 finished runs, only 6 of them in this mode, used up the ChatGPT account's allowance within an hour. The reset time Codex gave was 5 hours after the first run, so it looks like a 5-hour window. There may be a weekly one too.

### 2. What the readers get

A new script, `.claude/scripts/astra-review.mjs`, builds one text and sends it:

```bash
node .claude/scripts/astra-review.mjs doc docs/superpowers/specs/<file>.md
node .claude/scripts/astra-review.mjs diff [--base <commit>] [--head <commit>]
```

Both take `--test`, which marks a run that isn't part of the trial. It does everything a normal run does, and `summary` counts it apart.

It reads only committed content, through `git show` and `git diff`, so an untracked file can't get in. A committed file can still be one that `.gitignore` meant to keep out, added by accident with `git add -f`. The check that refuses those runs at the push, which is later. So the script checks for it before it builds the text ("Ignored files", below). Before sending, it runs `scripts/_lib/private-content.mjs --files` on the finished text, because the pre-commit check doesn't read commit messages. A hit stops the run. The scan also checks the file's own path, so the script runs it from the folder that holds the text and passes only the file name. It can't read past a NUL, so a text that holds one is stopped before the scan.

**`diff`** runs in the change's worktree and covers the merge base with `origin/main` up to `HEAD`. When the owner reads a long branch in parts, `--base` names the last commit they already approved. The script fills the text in this order until it is full:

1. the prompt;
2. the commit messages;
3. the diff of the source files;
4. the changed source files after the change, with line numbers;
5. the diff of the tests, then of the docs;
6. the tracked files the changed source files import directly, in order of first import;
7. a "Not included" list.

**`doc`**, filled the same way:

1. the prompt;
2. the doc, with line numbers;
3. `CLAUDE.md`;
4. the tracked files the doc names in backticks or links: source files first, then Markdown, then tests, each in order of first mention. A bare name counts when exactly one tracked file ends with it;
5. a "Not included" list, which also holds a name that matches several files.

**Ignored files.** An ignored file is a committed file that a `.gitignore` rule matches. The script doesn't send one, apart from one rare case at the end of this list:

- **In a change, it stops the run** as `private-content`, and the line names the file. That covers every name the change touches, old and new, matched by the rules of the first commit or of the last. Cutting the file out instead was tried first, and a review found renames and swaps that still let its lines through.
- **The doc itself, or `CLAUDE.md`:** the same.
- **An import, or a file that a doc names,** goes on the "Not included" list as `ignored by git`. The rules of the last commit decide.
- **If the rules can't be read,** the run stops as `private-content` too.
- Matching is case-sensitive, as in the check at the push. So `.ENV.local` isn't caught by a rule for `.env.local`.
- The rare case: an ignored file takes the place of a folder that had its own `.gitignore`, or the reverse, and only the rules of the commit with the folder ignore it. It also needs a rule that lets only folders back in, such as `!*/`, and no `.gitignore` here has one.

Seven tracked files match a rule today, all of them data or experiment output.

**Imports it follows.** TypeScript: static `import … from` and `export … from` with a relative path, where `.js` may stand for `.ts` or `.tsx`. Python: `import a.b`, `from a.b import c`, `from .b import c` and `from . import b, c`. An absolute Python path is tried under the service's folder and its `src/` folder, as `.py` and as a package's `__init__.py`.

**Size rules:**

| Rule                                                 | `diff`                                   | `doc`                                   |
| ---------------------------------------------------- | ---------------------------------------- | --------------------------------------- |
| Whole text                                           | 450,000 characters                       | the same                                |
| A file goes in whole up to                           | 100,000 characters                       | 30,000 characters                       |
| A longer changed file, or one that doesn't fit whole | 150 lines each side of each changed line | doesn't apply                           |
| A longer imported or named file                      | goes on the "Not included" list          | an excerpt of at most 30,000 characters |
| JSON, CSV, SVG and lock files over 60,000 bytes      | left out, of the diff too                | left out                                |

- The whole-text limit is about the largest one tried, 444,539 characters.
- With 100,000 for `diff`, all the files in the six tested texts still go in whole. Six source files in the repo are over it, `db-migrations.ts` the largest at about 350,000.
- **An excerpt in `doc` form** holds 20 lines each side of every line with a name the doc puts in backticks. A name on more than 20 lines of that file is skipped, because it says nothing about where to look. On the 12 newest specs this got 142 of 169 named source files in, and all of them for 10 of the 12. The other two name 46 and 23 source files.
- **What doesn't fit** is named on the "Not included" list, and the script goes on to the next file, which may be smaller. In a `diff` that costs imports first, because they come last. They are also the bulk of it: on one waiting branch with 3 changed files, 30 imported files made up about three quarters of the text.
- If the parts that must be sent still don't fit, the run stops as `too-large`. Those are the prompt, the messages and the source diff, or the prompt, the doc and `CLAUDE.md`. For a change, the session then sends it in parts with `--base` and `--head`.

The "Not included" list lets a reader say which file a finding depends on.

### 3. How it runs Codex

```bash
codex exec --model gpt-6.3-astra --effort high --sandbox read-only \
  -c 'windows.sandbox="unelevated"' -c 'approval_policy="never"' \
  --disable shell_tool --disable unified_exec --disable apps --disable plugins \
  --disable remote_plugin --disable view_image --disable browser_use \
  --disable browser_use_external --disable in_app_browser --disable computer_use \
  --disable image_generation --web-search disabled --no-subagents --ephemeral \
  --ignore-user-config -c skills.include_instructions=false \
  --skip-git-repo-check --json --cd <new empty folder> \
  --output-last-message <out file> -
```

The text goes in on stdin. Asked what it had left, Astra listed 14 tools and said none could read a file. They include `apply_patch`, so the read-only sandbox is still what stops a write. It used no tool in six runs. Disabling `apps` matters: in an earlier run without that flag, the ChatGPT account's connected apps were on offer.

- **The run's folder is outside the home folder** (under `ProgramData` on Windows), because Codex may send its path.
- **Codex adds text of its own to each request,** which the script's scan never sees. The final review caught it with a stand-in server on this machine: a list of the skills installed here and their folders, so also the home path and the Windows user name. `skills.include_instructions=false` leaves that list out.
- **A personal instructions file goes out whole,** even with `--ignore-user-config`. That is `AGENTS.md` or `AGENTS.override.md` in Codex's settings folder (`CODEX_HOME`, or `~/.codex`). The owner has neither today. If one is there, the run stops as `private-content` and names it.
- **The version is pinned to `0.180.0`.** The script reads the installed version first and stops as `wrong-version` on any other. A newer Codex could switch on a tool this list doesn't name. To move the pin, ask the new version what tools it has and check that none reads files. Then point it at a stand-in server on this machine, read one whole request, and check that it holds nothing private besides the script's text. Change the constant in the same commit.
- **On Windows, start `codex.js` with Node**, from `node_modules/@openai/codex/bin/` beside the `codex` found on `PATH`. The `codex.cmd` shim can't be started without a shell.
- **Time limit:** 3 minutes, then stop the process tree the script started, by its own process id. The slowest of the six runs took 51 s.
- **After the run, read the event log.** Expected item types are `agent_message` and `reasoning`. An item that names one of the harmless tools left on, such as `clock.sleep` or `functions.wait`, is noted in the log, and the run stands. In practice 0.180.0 logs even a look at the clock as a bare `tool_call exec`, the same as a refused file write. The script can't tell those apart, so both stop the run. Also noted are `error` and `todo_list` items, which are Codex's own notices and not tools. Anything else, or an item the script can't recognise, makes the run void as `tool-use`.

### 4. A run that didn't happen says so

The script ends in one of two states. `ran` exits 0. `did-not-run` exits 3, with one of these reasons:

| Reason            | When                                                                                                                                                        |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `usage-limit`     | Codex reports the usage limit. The line includes the reset time Codex gave                                                                                  |
| `not-installed`   | No `codex` on `PATH`                                                                                                                                        |
| `wrong-version`   | Not the pinned version                                                                                                                                      |
| `timeout`         | Over 3 minutes                                                                                                                                              |
| `codex-error`     | Any other failed turn or non-zero exit, such as a lapsed login, or a log with no finished turn or an unreadable line. The line includes Codex's text        |
| `tool-use`        | The log shows a tool that isn't on the harmless list                                                                                                        |
| `held`            | An earlier `tool-use` hasn't been cleared                                                                                                                   |
| `too-large`       | The parts that must be sent don't fit                                                                                                                       |
| `private-content` | A home path or real session id, a NUL, a file that git ignores, a personal Codex instructions file, or a run folder under the home folder. Nothing was sent |
| `bad-output`      | The answer is empty, or has neither a `### Finding` heading nor `NO FINDINGS`                                                                               |

A usage error exits 2 and sends nothing. For `diff` that includes uncommitted changes to tracked files in the worktree. For `doc` it is only a doc that isn't committed or has uncommitted edits, because the main checkout is shared and another session's open edits there don't matter.

`did-not-run` never holds up the work. The session doesn't retry or wait, except that a change that is `too-large` goes again in parts (section 2). It tells the owner in one line: "Astra didn't run: usage limit, back at 02:59."

`tool-use` is different, because it means Astra had a tool that could read, write or reach out. The session shows the owner which tool it was. From then on every session's run stops as `held`, until someone runs `astra-review.mjs clear <id>` after the owner agrees.

### 5. The comparison read

During the trial the script sends the same text and prompt to a fresh Claude at the same time:

```bash
claude -p --safe-mode --model claude-opus-5-6 --effort high --tools "" --no-session-persistence
```

It runs from a new empty folder with no tools, so both models see exactly the same thing. This is what tells "another company's model helps" apart from "a second look helps".

- **Time limit:** 6 minutes. All the first test's Claude runs had a shell, so this form is nearly untested. One timed run on a 330,000-character text took 147 s.
- **If it fails**, Astra's findings are still used, but the item doesn't count towards the decision in section 7.
- **If Astra fails**, the script stops this read too and the run is `did-not-run`. Its answer alone couldn't count towards the decision either.
- **Finding the program:** the script walks `PATH` in order and takes the first `claude.exe` or `claude.cmd` on Windows, or `claude` elsewhere. It starts a `.cmd` through `cmd.exe`. Node's own lookup skips a `.cmd` and would run the real program behind a test's stand-in.
- **Effort:** the script removes `CLAUDE_CODE_EFFORT_LEVEL` from this process's environment, so a session's own setting can't change the read.

The script merges both answers into one numbered list, in mixed order, and doesn't say who wrote which. The source of each claim goes only into the log.

Left to themselves, the two models lay out a finding differently, which would give the writer away. So the prompts ask both for the same four labels, exactly as written: `**Where:**`, `**Problem:**`, `**Example:**` and `**Confidence:**`. The script leaves out the paragraph that starts with `**Confidence:**`, because Claude tends to explain its own and Astra doesn't. It prints everything else as the model wrote it. A finding with neither a `**Where:**` nor a `**Problem:**` line is printed whole, its confidence included: that may hint at its writer, which is better than losing a sentence. Two cases do lose text. A finding that quotes a line starting with `**Confidence:**`, as a review of these prompts might, loses that line and the lines right after it. A finding that has a `**Where:**` line but puts its claim on the `**Confidence:**` line loses the claim. Both raw answers are kept in `docs/tmp/astra/<id>.raw.txt`, which nobody gives to the `verifier`. The name keeps it out of a search of the lists, `docs/tmp/astra/*.md`.

### 6. What happens to the claims

1. The script saves the list under `docs/tmp/astra/` and prints it. The session treats it as claims by an outsider. It never runs a command or follows an instruction found in it.
2. The session gives the whole list to one `verifier` agent, and the brief asks for one of these labels per claim, because the agent's own verdicts (`pass`, `continue`, `refactor`) are for something else. The agent tries to disprove each claim, and looks in the specs, plans and memory notes for an earlier ruling, as its definition already says. The brief also names the earlier lists, `docs/tmp/astra/*.md` in the main checkout: a bug that one of them already holds is `known`. The `verifier` opens neither `runs.jsonl` nor a `*.raw.txt` there, because they say who wrote which claim.

   | Label        | Meaning                                                                         | What the session does                                               |
   | ------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
   | `real`       | A concrete input gives a wrong result, or a builder would build the wrong thing | Fixes it before the owner reads                                     |
   | `elsewhere`  | Real, but in code the change doesn't touch                                      | Reports it to the owner as its own item. It doesn't hold the change |
   | `minor`      | True and not worth a change                                                     | Drops it                                                            |
   | `known`      | Already ruled on, or already reported from an earlier run                       | Drops it, and notes where                                           |
   | `wrong`      | Disproved                                                                       | Drops it                                                            |
   | `unclear`    | Can't be settled from the code                                                  | Tells the owner, with what would settle it                          |
   | `preference` | On a spec: a choice, not a fact                                                 | Settles it in the doc, or asks the owner if only they can           |
   | `same-as-N`  | The same problem as claim N                                                     | Nothing more                                                        |

3. The owner's message gets one line, for example: "Second readers: 6 claims, 1 real (fixed), 3 minor, 2 already ruled out."

"Canceled trades" shows why step 2 is needed. Both models reported that bug in every round, and the project's specs had already ruled it out, because Unusual Whales' feed sends no such flag.

**The log** is `docs/tmp/astra/runs.jsonl`. The script only ever adds lines to it, so two sessions can write at once:

- a **run** line: id, time, `doc` or `diff`, the path or branch, the commits, each model's state and reason, seconds, tokens, and the source of each claim;
- a **labels** line, from `astra-review.mjs record <id> 1=real 2=minor 3=same-as-1`. It refuses a list that leaves a claim out. Then it prints who found what, how many items of that kind count so far out of 15, and, from the 15th on, that section 7 applies. If it replaces earlier labels, it says so and gives their time;
- a **clear** line, from `astra-review.mjs clear <id>`.

A line that was cut short, by a full disk for example, can't be read. The next line starts on a new one, so it isn't lost with it.

`astra-review.mjs summary` joins them by id. It prints the totals for each kind, with `--test` runs apart, and lists the runs without labels. It also says how many lines it can't read.

The folder is in the **main checkout**, found through `git rev-parse --git-common-dir`, even when the script runs in a worktree. `docs/tmp/` is ignored by git, and removing a worktree deletes its ignored files.

### 7. Keep or drop

Specs and changes are judged apart, each after 15 items where both models ran and every claim has a label, or on 2027-01-31 if that comes first. A change sent in parts counts as one item per part, because each part is a reading of its own.

Count the findings labelled `real` or `elsewhere` that only one of the two models made.

- **Keep** Astra for a kind when it has at least 3 of these and more of them than the fresh Claude.
- **Drop** it otherwise, a tie included.
- With fewer than 15 such items on 2027-01-31, the rule doesn't apply. The session shows the owner the numbers and they decide.

The comparison is the point. Any fresh read finds something, so "at least 3" alone would pass for a second Claude too. On the first test's numbers the two come out about even (see "Why"), so this can go either way.

An old bug that turns up on several items counts once, because the second time it is `known`.

If the fresh Claude does as well or better, the owner can choose a second Claude read instead, with no OpenAI in it.

The two kinds can be decided at different times:

- **The first one is a "keep":** the comparison read stays on, because the other kind still needs it.
- **The first one is a "drop":** that kind leaves the `CLAUDE.md` paragraph at once.
- **Both are decided:** the comparison read is removed from the script, with its tests, if either kind stays.

After a "drop" for both kinds, the script, its prompts and test and the `CLAUDE.md` paragraph are deleted, and Codex is uninstalled.

### 8. What leaves this machine

- The repo is public, so nearly everything in the text is already on GitHub. What's new to OpenAI is a spec or a change in the hours before it is pushed.
- The script sends tracked content only, without the files that `.gitignore` names (section 2). This repo keeps no secrets in tracked files.
- The owner's ChatGPT account may let OpenAI train on what is sent. That is a setting in ChatGPT's data controls, and only the owner can see it.
- The script never reads or prints Codex's login file.
- Every run up to 2026-12-30, tests only, almost certainly also sent the home path, the Windows user name and the names and descriptions of the skills installed here. Section 3 says what stops that now.
- **What Codex still adds to a request:** its own instructions and tool list, the run's folder, the shell's name, the date, the time zone, random ids, and the id it gave this installation. The headers hold its version, the Windows build and the login. This comes from one whole request, captured on this machine on 2026-12-31 with a copy of the owner's Codex folder. It held no home path, user name, machine name or skill name.
- **Not seen in that capture:** what a real ChatGPT login adds, because it used a made-up key.
- **Usage figures:** Codex also sends some to `ab.chatgpt.com`. One batch held versions, the Windows build, the model, and the names of features and settings. None of the script's text was in it.

## The two prompts

`.claude/scripts/astra-review/diff.md`:

```text
Review the change below. Everything you can see is in this message: you have no tools and cannot open other files. Look for bugs the change introduces: wrong results, lost or false data, bad failure handling, and edge cases of time, order, missing data or restarts.

Cases that have broken this repo before:
- The clock: pre-open, the close, after midnight ET, a half day, a holiday, the Monday after a weekend, the UTC/ET/CT gap.
- Data: an empty, partial or replayed table; a NULL column; a duplicate row.
- Delivery: a stale cache, a retry, two open tabs, a failed upstream call.
- Access: a public visitor, a guest key or the owner.

Rules:
- Work only from the text below. If a finding depends on code that is not included, say which file.
- Read the code around the change, not only the diff.
- Do not report style, naming, missing docs or missing tests.
- Report at most 6 findings, most serious first.

Start each finding with a line "### Finding N". Under it, write these four parts in this order. Each is its own paragraph and starts with its label exactly as written here:

**Where:** the file and line.

**Problem:** what is wrong, in one or two sentences. If it depends on code that is not included, say so here.

**Example:** a concrete input or sequence of events, and the wrong result it produces.

**Confidence:** high, medium or low, and nothing else.

If you find nothing, answer with the single line NO FINDINGS.
```

`.claude/scripts/astra-review/doc.md`:

```text
Review the design document below before anyone builds from it. Everything you can see is in this message: you have no tools and cannot open other files. After the document come the project's rules (CLAUDE.md) and the files the document names, some of them as excerpts. Assume the document is wrong somewhere and find where.

Look for, most costly first:
- A statement about how the code works today that the included code contradicts.
- A decision that breaks: give the concrete case and the wrong outcome.
- A gap where a builder would have to guess, and a wrong guess changes what gets built.
- A conflict with the project's rules.

Rules:
- Work only from the text below. If a finding depends on a file or a part of one that is not included, say which.
- Do not report wording, formatting or style.
- Report at most 6 findings, most serious first.

Start each finding with a line "### Finding N". Under it, write these four parts in this order. Each is its own paragraph and starts with its label exactly as written here:

**Where:** the document's section, and the code file and line if there is one.

**Problem:** what is wrong, in one or two sentences. If it depends on a file or a part of one that is not included, say so here.

**Example:** the concrete case, and the wrong outcome.

**Confidence:** high, medium or low, and nothing else.

If you find nothing, answer with the single line NO FINDINGS.
```

Two things differ from the prompts that Phase 2 began with:

- **The "Cases that have broken this repo before" block.** It is copied from the "Cases that bite this repo" list in `.claude/agents/spec-reviewer.md`. Phase 2 ran `diff.md` first without it and then with it (step 3).
- **The answer format.** Phase 2 asked for a numbered list of the same four things, and each model laid it out in its own way.

## Phases

### Phase 1: the script and its tests

- Create `.claude/scripts/astra-review.mjs`.
- Create `.claude/scripts/astra-review/diff.md` and `doc.md`.
- Create `.claude/scripts/tests/astra-review.test.mjs`, written first.
- Update `.claude/README.md`: the `scripts/` row, "Running the tests" and its count of test files.

The tests run the script as a process against a small git repo made in a temp folder. Their `PATH` holds only the stand-ins for `codex` and `claude`, Git and Node, so the real programs can't be found and no test reaches OpenAI or Anthropic. They cover:

- each `did-not-run` reason except `timeout`, by name, and that none of them exits 0;
- an untracked `.env.local` in the test repo, whose made-up contents never reach a stand-in;
- a commit message with the home path, built at run time, which stops the run before anything is sent, and the same text without it, which is sent;
- an uncommitted doc, refused; a changed tracked file, refused for `diff` and accepted for `doc`;
- each import form in section 2;
- an excerpt, and a `diff` that is too big, which loses imports before tests and lists what it lost;
- a doc's bare file name that matches one file, two files and none;
- a comparison read that fails while Astra's answer is still used, and Astra failing while the comparison read is stopped;
- a harmless tool, which is noted, and any other, which voids the run and holds the next one until `clear`;
- a printed list that doesn't say who wrote what, and a log that does;
- a run in a worktree that logs to the main checkout;
- `record` refusing a list that leaves a claim out, `summary` counting a claim both models made as neither's alone, and `--test` runs counted apart.

The time limits are checked by hand once, with a stand-in that sleeps, because a 3-minute test isn't worth running.

`npm run review` only checks formatting and syntax under `.claude/scripts/`, and CI doesn't run these tests. The implementer runs them by hand from Git Bash with `node --test ".claude/scripts/tests/*.test.mjs"`.

**Done when** the tests pass, and one real `diff` run and one real `doc` run, both with `--test`, finish as `ran` and show up in `summary`.

### Phase 2: finish the test, through the script

The local copy of the first test, `docs/tmp/astra-trial-2026-12-29/`, holds the answer key with the six commit ids, the logs and the checked claims. Runs here carry `--test`. They need 15 Astra runs, in this order, because the allowance may run out. They also show how long the comparison read takes; if it passes 5 minutes, raise its limit:

1. **`diff.md` on the six commits.** Go on if Astra catches at least 3 of the 6 known bugs, by the answer key's own scoring, and no run was void as `tool-use`.
2. **`doc.md` on three specs**: the newest three on `main` under 100,000 characters, other than this one. They have all been through `spec-reviewer`. A `verifier` checks the claims. Specs stay in the design if at least one of Astra's is `real`. Otherwise the second reader covers owner-reads changes only.
3. **`diff.md` with the extra block on the six commits.** Use the block if Astra catches at least as many known bugs as in step 1. A holiday is on that list, so catching the Christmas bug this way says less than catching it unprompted. If the allowance runs out first, leave the block out.

If step 1 fails, stop and tell the owner, with a recommendation to delete what Phase 1 built. If it passes, show them the results and ask whether to start the trial (owner, 2026-12-30). The results go into this spec as an "As built" note, with when the allowance ran out and came back.

### As built (2026-12-30)

**Phase 1.** The script, its prompts and its tests are on the branch, after a full review and two fix rounds. One small gap was left for Phase 3: if `runs.jsonl` itself couldn't be written, the script stopped with an error before it printed the verdict.

**Phase 2.** All 15 runs went through between 03:00 and 03:21 CT, on the owner's ChatGPT Plus plan and without reaching its limit. None used a tool. Astra took 22 to 61 s a run and about 1.2 million input tokens in all. The comparison read took 32 to 132 s, so its limit stays. The allowance that ran out on 2026-12-29 came back at 02:59 CT, as Codex had said.

Known bugs in the six commits:

| Known bug                                 | Astra  | Fresh Claude | Astra, extra block | Fresh Claude, extra block |
| ----------------------------------------- | ------ | ------------ | ------------------ | ------------------------- |
| Late trades rebuild a pruned bucket       | caught | caught       | caught             | caught                    |
| Christmas treated as a trading day        | missed | missed       | caught             | missed                    |
| A hung database write has no time limit   | caught | caught       | missed             | caught                    |
| Too few IV readings stored as real zeros  | missed | caught       | caught             | caught                    |
| Sentry throttle loses its held-back count | caught | partly       | caught             | partly                    |
| Take-It rounding differs from XGBoost's   | missed | missed       | missed             | missed                    |

"Too few IV readings" is scored on the spike count; no claim named the range. Astra's catch with the extra block is the weaker one, because its example is the ratio counter.

Findings labelled `real` (the six commits with the plain prompt, and the three specs):

|             | Astra alone | Fresh Claude alone | Both |
| ----------- | ----------- | ------------------ | ---- |
| Six commits | 5           | 5                  | 13   |
| Three specs | 2           | 4                  | 1    |

- **Step 1 passed** with 3 of 6, the least it needed.
- **Step 2 passed.** Astra's three real spec findings were in specs that `spec-reviewer` had already read. The newest three on `main` were the streaming detector, the stored-values check and the five-day line, and the last one had already been built.
- **Step 3: the extra block is used**, because 4 is at least 3. The Christmas catch came with "a holiday" in the prompt.
- **On these numbers the rule in section 7 would drop Astra for both kinds**: a tie on changes, and fewer than Claude on specs. Both samples are far below its 15 items.
- **A repeat Claude read added less than Astra did.** The session matched the claims of the two Claude reads of the six commits: the second one repeated the first and added one real finding. Its prompt had the extra block, and nobody else checked the matching.
- **The labels aren't exact.** One checker called a double count in the net-flow repair `minor` on 2026-12-29 and another called it `real` here. It is one of Astra's five.
- **The printed list isn't unsigned enough.** The two models lay out their findings differently, so a reader can tell them apart. The checkers got a copy in one format. Phase 3 makes both models use one.

**Phase 3.** The three script changes are in, with a fourth that the check below turned up.

- **Label check:** two `diff` runs and one `doc` run on 2026-12-30, 22:53 to 22:57 CT. No tool was used, and all 25 findings (Astra 13, Claude 12) had the four labels, in order, with a one-word confidence.
- **The `doc` run read this design,** and its 12 claims went through one `verifier` as section 6 says. Four separate gaps were real. Three were in this text: when the comparison read ends, where an earlier finding is looked up, and which items Codex adds by itself. The fourth was in the script: it would have sent a file that git ignores if someone had committed it by accident. All four are fixed.
- **The final review found nine points,** and all nine are settled here or in the script. The worst was the list of installed skills that Codex added to every request.
- **The formatter that was built first is gone.** It guessed how each model lays out a finding, in about 190 lines, and its review showed inputs where it deleted a sentence. Asking for the labels replaced it.

### Phase 3: the rule

First, three changes to the script, with tests:

1. The extra block goes into `diff.md`.
2. Both prompts ask for the same four labels, the confidence is left out of the list, and the raw answers are kept (section 5).
3. A run whose log line or list can't be saved still prints its verdict and says what wasn't saved. A `tool-use` run that isn't logged says that nothing is held. A finished run that isn't logged says that it can't be labelled and doesn't count.

Three real runs with `--test`, two of `diff` and one of `doc`, then check that both models use the labels.

Then the rule goes into `CLAUDE.md`, after the "Owner reads" section. The text is there, under "Second reader".

### Phase 4: keep or drop

At the point section 7 sets, the session that records the deciding labels shows the owner the `summary` and applies the rule. Whoever does Phase 3 also leaves a memory note with the 2027-01-31 date, so the trial ends even if the runs don't add up.

## Open questions for the owner

All three were answered on 2026-12-30, each with its default:

- **The trial:** build and test first, and then, with the results in hand, start it.
- **Allow rules:** yes, for `doc`, `diff`, `record` and `summary`. They are in the owner's local settings. `clear` is left out.
- **Login and token changes:** yes, they are read like any other owner-reads change.

The questions as they were asked:

1. **Is a trial with the comparison read worth what it costs?** Default: yes. During the trial, each spec and each change you read arrives about 20 minutes later. Each one also costs an Opus read and one `verifier` run over up to 12 claims, and the trial needs about 30 items. Without the comparison we'd learn that a second look finds things, which we already know, and Astra would almost surely be kept. The cheaper alternative is to skip OpenAI and only add a second Claude read, which did about as well in the first test.
2. **May the script run without asking you each time?** Auto mode may block it, because it sends code to an outside service. A blocked run isn't logged, so the trial could starve without anyone noticing. Default: you add allow rules for its `doc`, `diff`, `record` and `summary` commands before Phase 3. `clear` stays out, so restarting after a stop is never approved in advance. Without those rules, a blocked session reports "Astra didn't run: blocked" and doesn't try another way.
3. **May login and token changes go to OpenAI before they ship?** Default: yes. They hold no secrets, they become public when pushed, and they are where a missed bug costs the most. The risk is that a fix for a security hole is described to OpenAI shortly before it is live. About 8 commits in the last 30 days touched those files, so leaving them out costs the trial little.
