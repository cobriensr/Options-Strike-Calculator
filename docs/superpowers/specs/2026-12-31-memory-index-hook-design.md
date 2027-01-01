# Memory index hook: flag long project lines in `MEMORY.md`

Date: 2026-12-31. Status: built and live since 2027-01-01 00:25 CT (`bd67ae940`).

**As built:**

- The live check passed in a session that was already open. The Edit was flagged at 172 characters and the `sed -i` at 180, each naming only the new line. Both reads and the shortening Edit were quiet, and the index ended byte for byte as it began.
- A line with several links goes by the title of its first project link in the message, and two or more long lines get a plural wording.
- `main` gained a test file meanwhile, so the README's count of files that import `node:test` went from 40 to 41, not from 39 to 40.

## Goal

When a session's tool call leaves a project line in the memory index longer than 150 characters, tell that session at once, so it moves the status into the topic file.

## Why

`MEMORY.md` is the index of Claude's memory folder for this repo (`~/.claude/projects/<project>/memory/`). Every session loads it, so its size is paid for in every session. The target is 17,510 bytes.

- On 2026-12-31 it was trimmed to 17,322 bytes at about 16:10 CT and was back at 19,454 by 22:49, nearly all of it project status that several sessions had added to their own lines.
- The owner then asked for a rule: a project line is a pointer, at most 150 characters after the dash, and status goes in the topic file. The rule sits at the top of `MEMORY.md`, with its reasons in the memory note `memory-index-pointers-only`.
- Within half an hour of the trim, a session that had loaded the old index lengthened a shortened line past the limit. Open sessions don't see the new rule. They do pick up a changed `.claude/settings.json` (proven live, memory note `claude-hooks-contract`), so a hook reaches them.

## Owner decisions

1. The owner asked for the rule, and then for "the hook that flags long MEMORY.md lines" (2026-12-31). So it flags: it doesn't block, and it doesn't edit the file.
2. Lines that hold the owner's rules are left out (asked and answered 2026-12-31, "Leave my rules out"). A line that links both a project note and a feedback note is left out too.

## What it does

One new file, `.claude/hooks/memory-index-check.mjs`, a PostToolUse hook in Node with builtins only.

1. Read stdin. If the raw text doesn't contain `MEMORY.md`, exit 0. This is the fast path.
2. Parse the JSON and find the index file:
   - `Edit` or `Write`: `tool_input.file_path`, with `\` turned into `/`, when it ends in `/memory/MEMORY.md`. Open that path, not the raw one, so the backslash tests pass on Linux too. Otherwise exit 0.
   - `Bash`: the folder is the part of `transcript_path` up to and including `/projects/<project>`, then `/memory/MEMORY.md`. A subagent's call carries its parent session's path (memory note `claude-hooks-contract`, which `claim-gate.mjs` relies on); a path to the subagent's own transcript, deeper in the same folder, gives the same result.
3. Read the file, split it on `\r?\n`, and collect its long project lines. The index is CRLF or LF depending on who wrote it last.
   - A project line starts with `- `, links to at least one `project_*.md`, and links to no `feedback_*.md`.
   - Its text is what follows the first `—` that comes right after one of its links (a closing `**` may sit between), trimmed. A line with none is measured from the end of its first link. So a dash inside a link's title, or late in the status text, doesn't move the start.
   - Long means more than 150 characters, counted as code points.
4. Compare them with the long lines seen last time (the snapshot, below). The ones not in the snapshot are new.
5. Save the current long lines as the snapshot. If the save fails, go on: the hook then works from the old snapshot, or stays quiet if there is none, until a save works again.
6. If there are new ones, print `hookSpecificOutput.additionalContext`, naming each line's slug and length.

The message:

> MEMORY.md: 1 project line is now over 150 characters after the dash: gate-tiers (182). If it is your project's, move the status into its topic file and rewrite the line as a short pointer: what's open, what waits on the owner, or a warning. Replace the text, don't add to it. If another session owns it, leave it.

It always exits 0. Bad JSON or a missing index file ends it with no output, because a broken reminder must never disturb a tool call.

### The snapshot

A JSON array of the long lines, without their line endings, in `<os.tmpdir()>/claude-memory-index/<key>.json`. The key is the first 12 hex of the sha1 of the index path with `\` turned into `/` and then lower-cased. An Edit sends the path with either slash and Bash's is built from `transcript_path`, so without that step one index would get two snapshots.

- **Why it's needed:** a Bash call doesn't say what it changed. `sed -i 's/old/new/' MEMORY.md` needn't name the line, and `grep x MEMORY.md` changes nothing. Comparing with the last state answers both: a read finds nothing new, and a write finds exactly the lines that became long or changed while long.
- **No snapshot, or one that can't be read or isn't a JSON array:** save a fresh one and say nothing. Overwriting a damaged file matters: otherwise it would silence the hook for good.
- **What that means for old lines:** lines that were already long are not flagged until someone changes them, which matches the rule ("shortened the next time its project's status changes").
- **A flagged line that stays as it is** isn't flagged again. One that changes and is still long is.
- **Writes** go to a temporary file in the same folder, with a name unique to the process, and then a rename, so a reader never sees half a file and two writers never share one. Two sessions at once can each flag the same line or, rarely, one misses it. Both are harmless, so there is no lock.

### Wiring

Three entries under `PostToolUse` in `.claude/settings.json`, each with `timeout` 30:

| Matcher | `if`                           |
| ------- | ------------------------------ |
| `Edit`  | `Edit(//**/memory/MEMORY.md)`  |
| `Write` | `Write(//**/memory/MEMORY.md)` |
| `Bash`  | `Bash(*MEMORY.md*)`            |

Edit and Write need an entry each, because an `if` holds one rule and the hooks guide uses two handlers to cover both tools.

Measured over the week to 2026-12-31 23:15 CT, from the session and subagent transcripts (records with a timestamp, each call once):

- 117 `Edit` calls changed `MEMORY.md`, and no `Write` or PowerShell call did.
- 419 of 43,905 Bash calls named `MEMORY.md`, and about 228 of those look like writes to it. So a hook on Edit alone would miss about two in three writes.
- No Bash write named it only as a redirect target. Claude Code drops redirects before it matches a Bash `if` (probe of 2026-10-26, in the header of `env-shell-guard.sh`), so `>> MEMORY.md` is the one form the filter misses.
- The docs say a Bash `if` runs the hook anyway for a command with `$(...)`, backticks or `$VAR`. By the same count, up to 14,800 calls a week could start the hook (4,600 in main sessions, 10,200 in subagents), which is why step 1 comes first. Starting Node and leaving at step 1 took 105 to 166 ms, so the cost is at most 26 to 41 minutes of waiting a week, spread over all sessions and subagents.

## Known limits

- **The first call with no snapshot** saves every long line it finds, including one it has just caused. That is one possible miss at install, or after the temp folder is cleared. The next change to that line flags it.
- **Two sessions at once:** if another session's call names the index while a long-running write is still going, that session gets the flag and the writer doesn't. At most 4 of 261 Bash writes in the week overlapped that way.
- **A script that writes the index without naming it in the command** isn't seen at that call. The next call that names the file flags the line, perhaps to another session. The message says to leave a line that isn't yours.
- **A Bash call that writes the index and then fails** isn't seen either: PostToolUse runs only after a call succeeds. The next call that names the file flags the line.
- **A session started inside a worktree** has its transcript under another `projects` folder, which holds no index, so its Bash writes aren't checked. Two sessions that week started that way, and neither ran a Bash command that named the index.
- **PowerShell** isn't wired: no session wrote the index with it that week.
- **Topic indexes** (`index_*.md`) aren't checked. They load only when opened.
- **The file's total size** isn't checked. Lines inside the limit can still add up to more than the target.

## Files

- `.claude/hooks/memory-index-check.mjs`: new.
- `.claude/hooks/tests/memory-index-check.test.mjs`: new, `node:test`.
- `.claude/settings.json`: the three entries.
- `.claude/README.md`: add the test to the combined `node --test` command, and correct its counts of test files that import `node:test` (39 and 6 become 40 and 7). Add a line to "What opening this repo in Claude Code does", which people read before they trust the hooks: after an Edit or Write of a `memory/MEMORY.md`, or a Bash command that names `MEMORY.md`, `memory-index-check.mjs` reads the index and keeps a copy of its long project lines in the temp folder.
- `.github/workflows/ci.yml`: no change to the filter, which already covers `.claude/hooks/**` and `.claude/settings.json`. Its comments say "five test files read the hook wiring" and "the twelve files run in about 2.5 min": they become six and thirteen.

One phase, one commit.

## Tests

Each test runs the hook as a child process with a made-up payload, a scratch memory folder and its own temp folder (`TEMP`, `TMP` and `TMPDIR` set for the child), so none reads or writes the real index or the real snapshot.

- Edit that makes a project line long: flagged, with the slug and length.
- A line of exactly 150 characters is quiet, and 151 is flagged. Non-ASCII characters count as one each.
- The same two lengths in a CRLF file give the same answers.
- A long feedback line is never flagged, and neither is a long line that links both a project and a feedback note.
- A line with several links is measured from the dash after the last of them. A line with no dash after a link is measured from its first link: one test with no dash at all, and one with a dash only late in a long text, which is flagged. A dash inside a link's title is ignored.
- First run with a long line already there: quiet, and the snapshot is saved.
- An Edit that is flagged, then a Bash read: the read is quiet, with the Edit's path given in backslashes and in forward slashes.
- Turning the file from CRLF to LF, with nothing else changed: quiet.
- Bash that reads the file: quiet. Bash that writes it: flagged, found through `transcript_path`, for both a session's path and a subagent's nested one.
- The same long line on a second call: quiet. Changed but still long: flagged again.
- Windows paths with backslashes.
- Another file called `MEMORY.md` outside a `memory` folder: quiet.
- Failure modes, each exit 0 with no output: empty stdin, bad JSON, no index file, a snapshot folder that can't be written.
- A corrupt snapshot: quiet on that call and replaced, and the next new long line is flagged.
- The wiring: `settings.json` holds the three entries with those matchers and filters.

## Live check

After the push and the fast-forward of the main folder, in a session that was already open. It uses a temporary project line for this work, so no other session's line is touched:

1. Run `grep` on the index. It saves the first snapshot and says nothing.
2. With Edit, add a line for this work with 151 or more characters after the dash, and see the reminder.
3. Shorten it with Edit, and see none.
4. Make it long again with `sed -i`, and see the reminder.
5. Run `grep` on the index, and see none.
6. Remove the line.
