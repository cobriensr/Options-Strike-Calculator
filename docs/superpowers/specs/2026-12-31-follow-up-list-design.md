# Follow-up list: dated checks that outlive their session

**Goal:** a session whose only remaining work is a check on a later day can be closed, because the check is written down where the next session is told about it.

**Status:** the owner approved the list, the session-start reminder and the `CLAUDE.md` line in conversation on 2026-12-31, and later that day chose to be reminded on prompts as well as at session start. The other details are defaults chosen by the author.

## Why

Sessions book later checks with `CronCreate`. Those jobs run only while their session is open, and they can't fire while a question to the owner is open. Resuming a session from the command line restores a job whose time hasn't passed, but at least one was lost in a restart. So sessions are kept open for days to protect one check.

## Design

### The list

- A folder, `docs/tmp/follow-ups/`, in the **main checkout**. `docs/tmp/` is gitignored, and this repo is public, so the list never leaves the machine.
- One file per check, named `<YYYY-MM-DD>-<slug>.md`. The date is the first Central-time day the check can run. One file each means two sessions never edit the same file. If the name is taken, use another slug.
- The file holds, in this order:
  - `# <title>`
  - `Window: <CT times, or "any time">`. Write the widest window in which the check still works. Most checks can read stored data after the close, so a market-hours window is only for something that can't be seen later.
  - `If missed: <what to do once that day's window has closed>`, such as "run it anyway", "same window, next trading day" or "the data is gone, close it".
  - `Blocker: <why it can't run today>`
  - `## Steps`: exact commands and paths. The reader has none of the first session's context. The steps run from the main checkout and name a commit that is on `main`, because `scripts/prune-merged-worktrees.mjs` can remove a merged, idle worktree and its branch after a day. If a worktree is needed, lock it with `git worktree lock` and say so.
  - `## Pass`: what a good result looks like, in numbers.
  - `## If it fails`: what to do, and any go the owner already gave, quoted with its date and limits.
- **Handing a check over** is three steps: write the file, cancel the session's own `CronCreate` job for it, and point any memory note about it at the file. Otherwise the check runs twice.
- Its state is its folder: waiting in `docs/tmp/follow-ups/`, claimed in `running/`, finished in `done/`.

### Moving a check

Every move goes through `node .claude/scripts/follow-ups.mjs`, never a hand-typed `mv`: in Git Bash, `mv -n x.md done` with no `done` folder turns the check into a file called `done`, and the next one then silently stays put.

- **`claim <file>`**, before the first step: waiting to `running/`, then adds `Claimed: <CT date and time>` under the title.
- **`finish <file>`**, after adding a `## Result` section: `running/` to `done/`. It refuses a file with no `## Result`.
- **`release <file> <YYYY-MM-DD>`**, when a claimed check turns out to be too early or needs another look: `running/` back to waiting under the new date, with its `Claimed:` line removed. Add a note of what already ran first.

Each one creates the folder it needs and refuses if the target name exists. One move runs at a time: the script first creates `.moving` in the list folder, which only one process can do, and deletes it when the move ends. That is what makes a check run once, because on Windows two renames or two deletes of one file can both succeed. A second session's claim is refused while the first runs, and finds no source afterwards. The file moves by a hard link under the new name and then the removal of the old one, so a move can't replace a file that is there. When a move is refused, the command changes nothing, gives a plain reason and exits 1. If the move works but writing `Claimed:` fails, it says so and exits 1; the file stays in `running/` and is listed as `claim time unknown`. A move stopped partway leaves `.moving` behind, perhaps with the check in both folders, and every move is then refused until someone has looked and deleted it.

**A stuck check** (claimed, never finished) may have died halfway. Read the file, work out which steps ran, and ask the owner before running any step that writes. To take it over, `release` it to today and `claim` it again, so only one session can.

### The reminder

`.claude/scripts/follow-ups.mjs remind`, run by two hooks in `.claude/settings.json`:

- **`SessionStart`**, matcher `startup|resume|clear|fork`, 10 s timeout: `remind --event start`. It prints whenever there is something to say. `compact` is left out, because it happens mid-conversation.
- **`UserPromptSubmit`**, 5 s timeout: `remind --event prompt`. It prints at most once every 3 hours across all sessions. Why: in December 2026 the owner prompted after the close on all 23 weekdays, but started or resumed a session on only 17 of 31 days.

The 3-hour limit is the modification time of an empty file, `docs/tmp/follow-ups/.reminded`, which both events refresh when they print. Automated events also count as prompts, so one can use up a reminder nobody reads; 3 hours bounds that. Two tabs prompting in the same second may both print, which is harmless. If the file can't be written, the reminder still prints. A time in the future counts as expired. A run with `--now` reads the file but never refreshes it, so a look ahead can't silence real reminders.

Like `.claude/scripts/weekly-review/reminder.mjs`, `remind` uses Node built-ins only and always exits 0. It writes nothing but `.reminded`.

The script finds the main checkout from its own location without starting `git`, since it runs on every prompt. When `.git` is a folder, that checkout is the main one. When it's a file, the script follows its `gitdir:` line (absolute or relative) to the main checkout, so a session in a worktree sees the same list. `--dir` and `--now` override the folder and the clock, for tests and for a look by hand.

It prints, to stdout, only the parts that apply:

1. **Due:** each waiting file whose date is today or earlier in Central time, oldest first: file name and its `Window:` text. When the date has passed, also `overdue since <date>` and its `If missed:` text. At most 10, then `and N more`.
2. **Stuck:** each file in `running/` whose `Claimed:` line is over 24 hours old, because the session that claimed it may have died. A file there with no readable `Claimed:` line is listed as `claim time unknown`. The file's modification time is not used: a rename doesn't change it, so a check written days ago would look stuck the moment it was claimed.
3. **Misnamed:** each other `.md` file in the folder whose name doesn't start with a real date, since it would never come due.

When it prints anything, it opens with one line that tells the model to mention the list once, near the start, to offer to run what is due, and not to start it unasked. It closes with the folder's path, the exact `claim` command, and what to do before claiming:

- **Due today, window not open yet:** leave it waiting and tell the owner when it opens.
- **Due today, window open:** offer to run it.
- **Window closed, or the date has passed:** follow `If missed:`, even when the time of day falls inside the window.

| Case                                                                     | Output                                                                                                                |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| No folder, or nothing due, stuck or misnamed                             | nothing                                                                                                               |
| The folder exists but can't be read, or the main checkout can't be found | one line saying the list couldn't be read, under the same 3-hour limit on prompts where the limit file can be written |
| A due file can't be read, or has no `Window:` line                       | it is still listed, with `window not given`                                                                           |

### The rules in `CLAUDE.md`

Both go at the top of "Development Workflow (Get It Right)", because they cover all work and not only planned changes:

- **Run it now; every wait names its blocker (owner rule, 2026-12-31).** Run a job, test, check or push as soon as it can go. A step that waits for a later day, or for N sessions, says what makes it impossible today: market data that doesn't exist yet, a push or run window, an owner decision, or a sample size the owner agreed to. "Let it settle" isn't one. N is the smallest number that answers the question.
- **A check due on a later day goes in the follow-up list, not in an open session.** Write the file and hand it over (`.claude/README.md`, "Follow-up list"), then tell the owner the session can close. If an alert could cover it, propose that too; the file stays until the alert is live. Why: a scheduled wake runs only while its session is open.

The owner approved the first bullet in conversation. The second is new, and is called out when this ships.

`spec-reviewer` already checks a doc against `CLAUDE.md`, so it needs no change.

## Limits

- Nothing runs by itself. A check waits until the owner starts a session or sends a prompt, so anything urgent needs a Sentry alert instead. A check that only works in a short market-hours window can be missed.
- Claude Desktop's scheduled tasks could run a check unattended. The owner was offered that on 2026-12-31 and didn't choose it.
- The list is on one machine and isn't backed up.

## Build: one phase, five files

- Create `.claude/scripts/follow-ups.mjs` (`remind`, `claim`, `finish` and `release`) and `.claude/scripts/tests/follow-ups.test.mjs` (`node:test`, written first).
- Modify `.claude/settings.json`: a second `SessionStart` entry and one more `UserPromptSubmit` command. The existing entries are unchanged.
- Modify `.claude/README.md`: a "Follow-up list" section (file format, handing over, the three moves, a stuck one), the `scripts/` row, the session-start and every-prompt bullets, the list of scripts with their own tests, and the test-file counts.
- Modify `CLAUDE.md`: the two bullets above.

Tests, all in temp folders with made-up files:

- **Remind:** every row of the table; a date of today, yesterday (with and without `If missed:`) and tomorrow; 23:30 CT is still that day though UTC has moved on; the 10-file cap; an impossible date such as `2027-02-30`; exit code 0 throughout.
- **Stuck:** a `Claimed:` line 23 h and 25 h old; a file written days ago and claimed just now is not stuck; no `Claimed:` line.
- **Limit:** a second prompt within 3 hours prints nothing; one after 3 hours prints; a `.reminded` dated in the future doesn't silence it; a session start always prints; nothing due writes no `.reminded`; `--now` never changes it.
- **Main checkout:** a `.git` folder, a `.git` file with an absolute path, one with a relative path, and one that is malformed.
- **Moves:** each creates its folder; a second claim of the same file exits 1 and changes nothing; a taken name is refused in all three and both files survive; `finish` without a `## Result` is refused; `release` removes the `Claimed:` line and refuses an impossible date; a released check can be claimed again and isn't stuck; a file name with a path in it is refused.
- **Closing text:** names all three window cases.

Acceptance: those tests pass, every hook test in `.claude/README.md` passes (needed after a `settings.json` change), `npm run review` passes, and both hook commands, run by hand with one made-up due file in a temp `--dir`, print that file. A prompt with nothing due costs under 150 ms, measured over 10 runs.

## Out of scope

- Running checks unattended.
- Moving the checks that open sessions already hold. Each session writes its own, since it has the context.
