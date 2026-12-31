# Follow-up list: dated checks that outlive their session

**Goal:** a session whose only remaining work is a check on a later day can be closed, because the check is written down where the next session is told about it.

**Status:** the owner approved the list, the session-start reminder and the `CLAUDE.md` line in conversation on 2026-12-31, and later that day chose to be reminded on prompts as well as at session start. The other details are defaults chosen by the author.

## Why

Sessions book later checks with `CronCreate`. Those jobs run only while their session is open, and they can't fire while a question to the owner is open. Resuming a session from the command line restores a job whose time hasn't passed, but at least one was lost in a restart. So sessions are kept open for days to protect one check.

## Design

### The list

- A folder, `docs/tmp/follow-ups/`, in the **main checkout**. `docs/tmp/` is gitignored, and this repo is public, so the list never leaves the machine.
- One file per check, named `<YYYY-MM-DD>-<slug>.md`. The date is the first Central-time day the check can run. One file each means two sessions never edit the same file.
- The file holds, in this order:
  - `# <title>`
  - `Window: <CT times, or "any time">`. Write the widest window in which the check still works. Most checks can read stored data after the close, so a market-hours window is only for something that can't be seen later.
  - `If missed: <what to do on a later day>`, such as "same window, next trading day" or "the data is gone, close it".
  - `Blocker: <why it can't run today>`
  - `## Steps`: exact commands and paths. The reader has none of the first session's context. The steps run from the main checkout and name a commit that is on `main`, because `scripts/prune-merged-worktrees.mjs` removes a merged worktree and its branch after a day. If a worktree is needed, lock it with `git worktree lock` and say so.
  - `## Pass`: what a good result looks like, in numbers.
  - `## If it fails`: what to do, and any go the owner already gave, quoted with its date and limits.
- **Handing a check over** is three steps: write the file, cancel the session's own `CronCreate` job for it, and point any memory note about it at the file. Otherwise the check runs twice.
- Its state is its folder:
  - **Waiting:** `docs/tmp/follow-ups/`.
  - **Running:** `docs/tmp/follow-ups/running/`. A session claims a check with `node .claude/scripts/follow-ups.mjs claim <file>` before the first step.
  - **Done:** `docs/tmp/follow-ups/done/`, moved with `mv -n` after a `## Result` section is added. Nothing is deleted or overwritten.
- **Putting one back.** When a claimed check turns out to be too early, or needs another look, add a note of what already ran and move it back under its new date.
- **A stuck one** (claimed, never finished) may have died halfway. Read the file, work out which steps ran, and ask the owner before running any step that writes.

### The claim

`claim` creates `running/` if it's missing, refuses if a file of that name is already there, renames the file into it, then adds a `Claimed: <CT date and time>` line under the title. The rename is what makes a check run once: a second session's claim fails because the source is gone. It exits 1 with a plain reason when it can't claim, and changes nothing.

### The reminder

`.claude/scripts/follow-ups.mjs remind`, run by two hooks in `.claude/settings.json`:

- **`SessionStart`**, matcher `startup|resume|clear|fork`, 10 s timeout: `remind --event start`. It prints whenever there is something to say. `compact` is left out, because it happens mid-conversation.
- **`UserPromptSubmit`**, 5 s timeout: `remind --event prompt`. It prints at most once every 3 hours across all sessions. Why: in December 2026 the owner prompted after the close on all 23 weekdays, but started or resumed a session on only 17 of 31 days.

The 3-hour limit is the modification time of an empty file, `docs/tmp/follow-ups/.reminded`, which both events refresh when they print. Automated events also count as prompts, so one can use up a reminder nobody reads; 3 hours bounds that. Two tabs prompting in the same second may both print, which is harmless. If the file can't be written, the reminder still prints.

Like `.claude/scripts/weekly-review/reminder.mjs`, `remind` uses Node built-ins only and always exits 0. It writes nothing but `.reminded`.

The script finds the main checkout from its own location without starting `git`, since it runs on every prompt. When `.git` is a folder, that checkout is the main one. When it's a file, the script follows its `gitdir:` line (absolute or relative) to the main checkout, so a session in a worktree sees the same list. `--dir` and `--now` override the folder and the clock, for tests and for a look by hand.

It prints, to stdout, only the parts that apply:

1. **Due:** each waiting file whose date is today or earlier in Central time, oldest first: file name and its `Window:` text. When the date has passed, also `overdue since <date>` and its `If missed:` text. At most 10, then `and N more`.
2. **Stuck:** each file in `running/` whose `Claimed:` line is over 24 hours old, because the session that claimed it may have died. A file there with no readable `Claimed:` line is listed as `claim time unknown`. The file's modification time is not used: a rename doesn't change it, so a check written days ago would look stuck the moment it was claimed.
3. **Misnamed:** each other `.md` file in the folder whose name doesn't start with a real date, since it would never come due.

When it prints anything, it opens with one line that tells the model to mention the list once, near the start, to offer to run what is due, and not to start it unasked. It closes with the folder's path, the exact `claim` command, and an instruction to compare the window with the time now before claiming: outside the window, follow `If missed:` and don't run it.

| Case                                                                     | Output                                                                                                                |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| No folder, or nothing due, stuck or misnamed                             | nothing                                                                                                               |
| The folder exists but can't be read, or the main checkout can't be found | one line saying the list couldn't be read, under the same 3-hour limit on prompts where the limit file can be written |
| A due file can't be read, or has no `Window:` line                       | it is still listed, with `window not given`                                                                           |

### The rules in `CLAUDE.md`

Both go at the top of "Development Workflow (Get It Right)", because they cover all work and not only planned changes:

- **Run it now; every wait names its blocker (owner rule, 2026-12-31).** Run a job, test, check or push as soon as it can go. A step that waits for a later day, or for N sessions, says what makes it impossible today: market data that doesn't exist yet, a push or run window, an owner decision, or a sample size the owner agreed to. "Let it settle" isn't one. N is the smallest number that answers the question.
- **A check due on a later day goes in the follow-up list, not in an open session.** If an alert could cover it, propose the alert. Otherwise write the file and hand it over (`.claude/README.md`, "Follow-up list"), then tell the owner the session can close. Why: a scheduled wake runs only while its session is open.

The owner approved the first bullet in conversation. The second is new, and is called out when this ships.

`spec-reviewer` already checks a doc against `CLAUDE.md`, so it needs no change.

## Limits

- Nothing runs by itself. A check waits until the owner starts a session or sends a prompt, so anything urgent needs a Sentry alert instead. A check that only works in a short market-hours window can be missed.
- Claude Desktop's scheduled tasks could run a check unattended. The owner was offered that on 2026-12-31 and didn't choose it.
- The list is on one machine and isn't backed up.

## Build: one phase, five files

- Create `.claude/scripts/follow-ups.mjs` (`remind` and `claim`) and `.claude/scripts/tests/follow-ups.test.mjs` (`node:test`, written first).
- Modify `.claude/settings.json`: a second `SessionStart` entry and one more `UserPromptSubmit` command. The existing entries are unchanged.
- Modify `.claude/README.md`: a "Follow-up list" section (file format, handing over, claiming, putting back, a stuck one), the `scripts/` row, the session-start and every-prompt bullets, the list of scripts with their own tests, and the test-file counts.
- Modify `CLAUDE.md`: the two bullets above.

Tests, all in temp folders with made-up files:

- **Remind:** every row of the table; a date of today, yesterday (with and without `If missed:`) and tomorrow; 23:30 CT is still that day though UTC has moved on; the 10-file cap; an impossible date such as `2027-02-30`; exit code 0 throughout.
- **Stuck:** a `Claimed:` line 23 h and 25 h old; a file written days ago and claimed just now is not stuck; no `Claimed:` line.
- **Limit:** a second prompt within 3 hours prints nothing; one after 3 hours prints; a session start always prints; nothing due writes no `.reminded`.
- **Main checkout:** a `.git` folder, a `.git` file with an absolute path, one with a relative path, and one that is malformed.
- **Claim:** creates `running/`; a second claim of the same file exits 1 and changes nothing; a name already in `running/` is refused and both files survive; a name with a path in it is refused.

Acceptance: those tests pass, every hook test in `.claude/README.md` passes (needed after a `settings.json` change), `npm run review` passes, and both hook commands, run by hand with one made-up due file in a temp `--dir`, print that file. A prompt with nothing due costs under 150 ms, measured over 10 runs.

## Out of scope

- Running checks unattended.
- Moving the checks that open sessions already hold. Each session writes its own, since it has the context.
