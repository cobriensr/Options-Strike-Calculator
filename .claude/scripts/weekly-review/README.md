# Weekly review miners

Phase 8 of
`docs/superpowers/specs/weekly-improvement-loop-2026-11-04.md`: signals 1 to 5, rule
efficacy (6) and skill use (7), the proposals file, the `/weekly-review` skill (`.claude/skills/weekly-review/`, not
published: the repo tracks no skills except periscope's, so `tests/skill.test.mjs` skips without it),
the SessionStart reminder (`reminder.mjs`) and the backup freshness check (`lib/backup.mjs`, not a signal: see "Backups").

```bash
node .claude/scripts/weekly-review/run.mjs [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--out <dir>] [--repo <checkout>] [--no-ci] [--no-backup]
cd .claude/scripts/weekly-review && node --test        # about 7 s on a quiet machine (2026-12-23)
```

In a worktree, one backup test fails because it needs `ml/.venv`, and `skill.test.mjs` skips without the unpublished skill.
`.claude/README.md` has the test commands for the rest of `.claude/`.

Default window: the 7 days ending now, compared with the 7 before. `--since` / `--until` are CT
calendar days (midnight to midnight, so a window across a daylight-saving change still ends at
midnight). Output: `docs/tmp/weekly-review/<CT date>/report.md`, `signals.json` and `proposals.md`
(gitignored: they quote session text). About 21 s of review (measured on 2026-11-07: 14 to 15 s before the Skill
use signal, 21 s with it, which reads 5 weeks of transcripts a second time; the whole `run.mjs --no-ci` took 21 to 23 s). On
2026-11-06 the CI fetch added about 7 s (23 s in all when the review alone was 16 s). The CI history is `gh run list --created ">=<previous window's start>" --limit 1000` (a
GitHub search date; checked against `gh run list --help`, which documents `--created date`, and by running
it: all 662 runs of a fortnight in about 15 s). GitHub cuts a date search at 1,000 runs whatever `--limit` says
(`--limit 2000` returned exactly 1,000 of 1,987 on 2026-11-06), so 1,000 is the limit: a list that long counts as
cut. It is skipped with a note if gh is missing, slow (60 s budget)
or failing; `--no-ci` skips it. If gh stops at its limit before reaching the previous window, the flaky section
says how far back it got. The backup check adds about a minute on top (measured 53 to 58 s, 2026-11-12 and 2026-11-13) and has a 3-minute budget; `--no-backup` skips it.
With both on, the whole run is about two minutes and at worst about 5 (60 s + 180 s + the review), inside the skill's
8-minute timeout.

`--repo <checkout>` is the checkout whose git history dates the CLAUDE.md rules, whose CLAUDE.md a
proposal reads, and which a `git stash` is compared with; it defaults to the main checkout this folder
lives in. It does not have to hold a complete `.claude/` (a worktree holds only the tracked part of it: no skills except
periscope's, and no local state): the
agent definitions and hooks a proposal reads, and the skill list the Skill use section counts against, always
come from the main checkout, so `--repo <worktree>` gives the same proposals and the same skill list. A hidden `--claude-root <folder>` overrides that folder, for tests.

**`signals.json`** is the record the report's figures can be checked against: the same counts and
lists as `report.md`, in a form a script can read (trimmed lists, masked). The review rounds used it for
that. Nothing in the tool reads it: proposals are built in memory from the signal results, and the skill
reads `proposals.md`.

**Exit codes.** 0 is a finished run. 3 is a run that finished but is not a quiet week: a signal or a proposer
failed, or no session in the window was read (an empty or missing transcripts folder, or records mostly of
types the reader does not know, which is what a change in the transcript format would look like), or the backup
check failed. All three
files are written for 3, with the cause in each. 1 and 2 are a run that did not finish.

Standard library only. Reads `~/.claude/projects/F--dev-strike-calculator` and its
`--worktrees-*` siblings, never writes there, and refuses an `--out` inside it. The Skill use signal also lists
`.claude/skills` in the main checkout (see `--claude-root`), read-only. The backup check starts one child process, the
backup script's read-only `status`, which opens the database and R2 itself (see "Backups").

## Adding a signal

One module and one line. Write `signals/<name>.mjs`, export a `signal` object from it, and add it
to the array in `lib/registry.mjs`. Nothing else changes (not `review.mjs`, `report.mjs`, `run.mjs`).

```js
export const signal = {
  name: 'example',                // key in results and signals.json
  title: 'Example',               // section heading
  // May be async. ctx = { now, ci, results, root, projectName, repoDir, claudeDir, memo }: results of
  // earlier signals (same window), the transcripts folder and project, the checkout (or null), the
  // folder that holds the .claude/ to read (the main checkout; repoDir when none was named; null with
  // neither: `repoDir` can be a worktree, whose .claude/ has no skills but periscope's), and a Map shared by this signal's two
  // window computations.
  run: (runs, window, ctx) => ({ count, ... }),
  render: (current, previous, review) => markdown,  // heading is added for you
  slim: (result) => jsonSafeCopy,                   // long lists trimmed for signals.json
  note: (result) => '3 to read',                    // optional: shown in brackets after the count on the console line
};
```

A run is one transcript. It has `events` (use / result / assistant / user; a queued command the owner
typed mid-turn is a user event) and `texts` (assistant text), all with capped text, and each tool
call has `raw`, its input as JSON capped at 2000 characters, so a matcher needs no reader change.
(Hook attachments and reminders are no longer kept: nothing read them.)

A signal that throws, or returns no numeric `count`, does not stop the run: its section says it
failed (error text masked), `signals.json` records `{ failed, error }` with no count, all three files are
still written (`proposals.md` lists the signal as skipped), and `run.mjs` exits 3. A signal that reads the result of one that failed fails too.
`render` and `slim` are signal code as well and are protected the same way (the error says which
stage failed): a `slim` that throws, returns no object or returns something that cannot be serialised
fails that window; a `render` that throws or returns no text fails both windows.

## Proposals

`proposals.md` is the third file. Each proposal is a concrete change as diff text (an edit to an agent
definition, a memory file or CLAUDE.md, or a stub for a new hook or script) with its evidence: counts
and transcript references. **Nothing is applied.** The tool reads the signals' results, the checkout and
the memory folder, writes nothing but the three files, and `tests/untouched.test.mjs` runs the whole CLI
over a stand-in checkout and memory folder and compares every file before and after. The owner approves,
edits or rejects each one in a `/weekly-review` session; an approved one is applied afterwards through the
normal review loop. The session saves the owner's decisions (approved, edited, rejected; the list only, no
session quotes) as `decisions.md` beside `proposals.md`: the one file the walk-through writes, and where an
apply session starts. It begins with the `Generated` time of the `proposals.md` it came from and names each
proposal by its title, so a run repeated the same day cannot be mismatched with it by number. The tool itself
never writes it.

Approval figures in a proposal or note lead with wall-clock time (overlapping waits counted once) and the
part of it inside market hours, and split out the waits over 6 hours as the owner away. Summed agent time is
not printed: runs waiting at the same moment each count, and for the heredoc waits two overnight waits
released together were 75% of that sum.

A signal adds proposals with an optional `propose(current, previous, review, ctx)` on its registry entry
(documented in `lib/registry.mjs`); `lib/proposals.mjs` runs them after the signals, and `lib/proposal.mjs`
checks each one. Two signals that reach the same change (stalls and repeats both find heredoc commands) give
one proposal that credits both. The rules, all conservative on purpose:

| Signal | Proposes | Does not |
|---|---|---|
| Rule efficacy | A hook or script stub for a known case that recurred (any verdict, any floor) and for a confident `replace`. A rewording request for a confident `reword`, and for an inconclusive row whose interval excludes `keep`, saying it is inconclusive. | Anything for a `keep`, an inconclusive row that could still be a `keep`, "not enough data", "no baseline", no date, or a prose (text) hit alone. |
| Stalls | A standing line for `.claude/agents/implementer.md` when 3 or more approval waits share a family (a heredoc command, an ask-rule command) or 3 or more runs were left asleep after backgrounding a command, **and the file does not already say it**. | A second copy of a line the file has (it notes the line number and that the waits still happened, and for the ask-rule line how many started in the market hours it forbids, and how many more were issued earlier and had not finished by the open), anything for a stall with nothing running and no reply. |
| Repeats | The same Write-tool line for heredoc patterns that write a file (cat, python or node first, a heredoc last, no `git`). | A script for any other repeated sequence: what varies between the calls is not in a transcript. The three most repeated are listed. |
| Corrections | A memory stub quoting the worst ones, from 3 headline corrections in the window. | The rule itself: wording matches are leads. "Try again" and undo are never proposed from. |
| Flaky | A memory ledger entry for tests with 2 or more flips. | Anything from CI re-attempts alone. |
| Model use | Nothing, by design: a model choice is a judgement the stall counts do not settle. | |
| Skill use | Nothing, by design: the section is a list for the owner to read. A skill that fires only on a rare prompt looks the same as a dead one. | Say any skill is dead, or propose removing or merging one. |

A rewording request has a marker where the new wording goes: the tool does not write rule text. Its diff
shows the rule's real line when the rule can be found (`source.find` for a memory rule, the anchor for a
CLAUDE.md rule), otherwise the data file's one-line statement of the rule and a note that it was not found.
Two rules have an authored stub in `stubs/` (`pipe-exit-guard.mjs`, a hook that reuses the report's own
matcher; `ct-to-utc.mjs`, a Central-to-UTC converter); each has a test, and a `remedy` in
`signals/rule-matchers.mjs` points at it. A rule with no stub gets a skeleton hook (a rule about a shell or
Agent call) or a rewording request (a rule about prose, which no hook can see). A past case a proposal
names is a `remedy.incidents` entry with its transcript reference, so it is cited and not just asserted;
`alsoIn` points at another file that bears on the rule (the agent definition already carries the pipe rule),
found by searching for a pattern, never by a fixed line number, and adds a line to the evidence.

A failed signal is skipped, never proposed from, and `proposals.md` lists it. A `propose` that throws or
returns the wrong shape is recorded as failed, its proposals are dropped, and the run exits 3 like a failed
signal. A masked file name: a memory file whose name the masker would rewrite (40 unbroken characters or
more) is printed by its frontmatter `name` (`source.name`), and `checkRules` fails without one.

## Reminder

`reminder.mjs` prints one line when the newest `docs/tmp/weekly-review/<date>/report.md` is over 7 days old
or there is none, and nothing otherwise. It prints only where the weekly-review skill exists, that is, in a
checkout that holds `.claude/skills/weekly-review/SKILL.md` as a file: the line offers `/weekly-review`, and
the skill is not published, so a fresh clone and a git worktree get no line. "Newest" is by the report file's
modification time across every folder named for a real date (`2026-11-05`; not `2026-99-99` or
`2026-11-05-rerun`) that holds a `report.md` that is a file, so a re-run into an older folder counts, and the
line names that report's folder. It always exits 0, reads a folder listing, each report's date and whether the
skill file exists, and nothing else (no transcripts, built-in modules only). Node's own start-up is
nearly all of its time: 90 ms when the machine is quiet, 0.6 s to 3 s while it is loaded (measured here on
2026-11-06, where bare `node -e 0` showed the same spread), so the hook timeout below is 10 s.
SessionStart stdout reaches the model, so the line asks it to mention the review once and not to start it.
It is registered in `.claude/settings.json` under `hooks.SessionStart`, as:

```json
{ "matcher": "startup", "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/.claude/scripts/weekly-review/reminder.mjs\"", "timeout": 10 }] }
```

`async` is left off: this hook's whole job is its output. Hidden flags for tests: `--dir <folder>`,
`--now <ISO>`. The reminder line has not yet reached a model in a live session (the report is fresh until
the first stale week); the memory contract says SessionStart stdout does, so check it the first time it fires.

## Masking

Everything written is derived from session text, so every output file goes through one writer,
`lib/writer.mjs`: text is masked with `redact`, anything else is treated as a JSON value, masked with
`maskDeep` (keys too; two keys that mask alike are both kept, `<token>` and `<token>#2`) and then
stringified. Nothing else under `lib/`, `signals/` or `run.mjs` may write a file (a test scans for
it), so a new output file, such as a proposals file, is masked by construction. `excerpt` also masks
before it cuts, and `repeatPattern` and test ids are masked at source.

Values under a secret-named key (`"token"`, `'password'`, `"credentials": {...}`, `"apiKeys": [...]`)
are masked by `maskKeyedValues`, a single forward scan with no backtracking: scalars are masked,
objects and arrays are masked scalar by scalar with inner keys left readable, brackets inside quoted
strings do not end a span, and a span cut off before its closing bracket is masked to the end of the
text or to the next blank line, whichever comes first. The blank line is the limit because the writer
runs the masker over a whole Markdown file: an excerpt cut inside a masked span (the report turns its
quotes into apostrophes) once took every heading after it with it. A masked span is still a fixed point.
The old JSON-key regex, and its skip of object values, are gone.

Two cuts happen before the masker sees a text, and each is handled where it happens. A rule matcher's
evidence is a slice of the raw command; a slice can land inside a secret and leave half of it, whose
shape the masker no longer sees, so the tally keeps the matcher's slice only when the whole text it was
cut from has nothing to mask, and otherwise a masked excerpt of the whole text. The reader's own caps
(commands, raw tool input, messages) drop the unbroken run of token characters at the cut for the same
reason. A transcript file name of 40 or more characters (a named agent's) is spared by the opaque-token
rule when `.jsonl` follows, since the report's references need it.

`tests/secret-shapes.mjs` holds the probe table (all fake values); `tests/leak.test.mjs` seeds fake
secrets (including secret-shaped keys) into a transcript and checks they appear nowhere in any of the
three files, and that `report.md` is a fixed point of the masker (the JSON file is checked as a value, as
below). Check a finished JSON file as a
value, `maskDeep(JSON.parse(text))` deep-equals it, never with `residualMasks` over the JSON text:
a key named `tokens` holding a count looks like a secret key there. `residualMasks(text)` is for
Markdown and plain strings (should be empty).

### What masking does not catch

Masking is defence in depth, not a proof. The report is local and gitignored (`docs/tmp/`), and it
only copies text that is already in the transcripts, so a miss exposes nothing that was not already
on this machine; it matters once a report is pasted somewhere.

It works by shape and by name, so a secret with neither is not caught: a bare UUID (session and agent
ids are UUIDs and the report's references need them), a random-looking word with nothing around it,
a short password in prose. Known gaps, listed and not fixed:

- fully double-encoded JSON (`\\\"api_key\\\"`: backslash-escaped twice, as in a JSON string inside a JSON string);
- objects with unquoted keys (`{token: {value: x}}`), though inner keys inside a masked span stay readable;
- YAML lists and block mappings under a secret-named key (`token:` on one line, `- value` below);
- a key with a newline between its closing quote and its colon;
- a value after a blank line inside an object or array under a secret-named key, because an unclosed span ends at the blank line (a multi-line JSON block with a blank line inside; none has been seen in the transcripts);
- a secret with no shape of its own, when more than 300 characters come before the pipe or `--stdin` (the echo rules look no further);
- mixed quoting inside one key, such as an escaped opening quote with a plain closing one (`{\"api_key": "X"}`), which can leak. A key and value in different but well-formed forms (`{\"api_key\": "X"}`) are masked.

Quoted JSON is handled in both forms: plain quotes and the escaped quotes JSON takes inside a shell
string (`curl -d "{\"api_key\": \"X\"}"`).

It also errs the other way: a harmless word after `key:` or `token=` is masked. A bare `-p X` is
deliberately not a rule (`mkdir -p`, `ssh -p 22`, `tsc -p`, `docker -p`), only `sshpass -p X` and the
attached forms `-pPASSWORD`. The `echo | ... --stdin` and `echo | gh secret set` rules look at most 300
characters either side of the pipe (so they stay linear); a longer echoed secret is caught by the shape
rules instead, if it has a shape.

## Memory

The reader streams a file at a time but keeps what the signals and matchers need for the whole
window, each text field capped. Measured on 2026-11-06 with a forced gc, loading 14 days (642 runs)
held 382 MB live, up from 288 MB before assistant text, hook attachments and raw tool input were kept
(+33%; the reviewer measured 257 to 341 MB on an earlier, smaller load). The attachments were then
removed, since nothing read them; the same measure on 680 runs gives 379 MB, about 6% less per run, so
most of the weight is the events and the raw input. It grows with the number of events, not with their size.

## Layout

| Path | What |
|---|---|
| `lib/transcripts.mjs` | Streaming reader. Skips and counts malformed lines, unknown record types, unknown content block types, files that vanish mid-run. Drops history copied between files. `wideReadOf` turns a wide read's counters into the figures rule efficacy and skill use print. |
| `lib/registry.mjs` | The signal list. |
| `lib/review.mjs`, `lib/report.mjs`, `lib/output.mjs`, `lib/format.mjs`, `run.mjs` | Orchestration (with per-signal failure capture), Markdown and JSON content, publish (files plus exit code), helpers, CLI. |
| `lib/proposals.mjs`, `lib/proposal.mjs`, `lib/remedies.mjs`, `lib/diff.mjs` | Run each signal's `propose`, check and merge the proposals, render `proposals.md`; the implementer-definition lines two signals share; diff text. |
| `stubs/` | The hook and script a proposal shows as new files. Not run by the tool; tested. |
| `reminder.mjs` | The SessionStart reminder. |
| `lib/writer.mjs` | The one writer: masks text and JSON, and writes the files. |
| `lib/time.mjs` | CT windows, DST-safe; market-hours minutes. |
| `lib/shapes.mjs` | `commandShape` (why a command prompts) and `repeatPattern` (normalised command). The ask-rule list mirrors `permissions.ask` in `~/.claude/settings.json`. |
| `lib/redact.mjs` | Masking. |
| `lib/ci.mjs`, `lib/paths.mjs` | `gh run list` with a 60 s budget; the `--out` guard. |
| `lib/backup.mjs` | The backup freshness check: runs `status`, reads and judges what it prints, renders the Backups section and the exit-3 sentence. |
| `signals/*.mjs` | stalls, corrections, repeats, flaky, model-use, rule-efficacy, skill-use. |
| `signals/rule-matchers.mjs` | The rule-efficacy data file: the rules, their matchers and the thresholds. |
| `lib/rule-dates.mjs`, `lib/rule-tally.mjs`, `lib/matchers.mjs` | A rule's date; the hourly tally of matcher hits and exposure; matcher helpers. |
| `tests/` | `node --test` suites on synthetic transcripts (no real session text). |

## Stalls: how a wait is told apart

A stall is more than 10 minutes inside one run, measured tool call to tool result (call gap) or
between two records with no call outstanding (idle gap).

- Owner decision on the result (`permissionDecision.source` = `user_*`): **waiting on approval**.
- No decision recorded: results from 2+ runs landing within 2 minutes of each other (a cluster
  spans at most 5 minutes) are the owner answering a prompt queue, for tools that can prompt
  (shell, edits, MCP, web) and unless a rule auto-approved the call. An ask-rule command with no
  decision is approval too.
- Auto-approved or backgrounded by the harness: **long command**.
- Turn ended on a backgrounded command and a person or peer had to nudge the run: **backgrounded**.
- Nothing outstanding and no reply: **no call**. Tool call with no result while the run moved on: **never answered**.
- Not counted: `AskUserQuestion`, foreground `Agent` waits, sessions idle or open over 12 h.
- A call with no result and nothing after it is **open**: it may still be running, waiting on a
  prompt, or its session may have ended. A transcript cannot say which, so it is listed apart and never counted.

The report leads with approval waits in market-hours minutes and wall-clock hours (overlapping waits
counted once), splits out waits over 6 h as the owner being away, and keeps summed agent time as a
detail. They are upper bounds: nothing in a transcript separates a command's runtime from the prompt
wait, so the report prints the runtime of auto-approved shell calls (p99 and max) beside them.

## Rule efficacy: how a rule is judged

Signal 6. `signals/rule-matchers.mjs` is the data file: one entry per rule (its source, its
matcher, the kind of call its rate is taken over, how weak a proxy the matcher is) plus the
thresholds. Adding a rule is an edit there and a positive and a negative sample in
`tests/rule-matchers.test.mjs`, which fails for a rule without them.

- **Date.** A date set in the data file (for a memory file that holds several rules, whose own
  date is the latest edit to any of them), else the memory file's `modified` frontmatter, else for
  a CLAUDE.md rule the last commit touching its lines (`git log -L`), else the file's modification
  time. The mtime is a fallback and is labelled FALLBACK in the table. A `git log -L` that fails
  says so in the date note, apart from an anchor git cannot find. A file that cannot be read gives
  that one rule no date, with the reason. No source, no date, no verdict. The memory folder
  (`<root>/<project>/memory`) is only read. **A date set in the data file does not move by itself.**
  If the rule it belongs to is rewritten, or a hook is added for it, move the `date` (and say why) in
  `signals/rule-matchers.mjs`, or the "since" window keeps counting from the old wording.
- **Proposals look at this window only.** The table's "since" count is everything since the rule's day,
  and only goes up. A proposal is made only for a rule whose behaviour happened in the review's own window
  (`recurredInWindow`, shown beside the count in the evidence), so a rule that was fixed, or just did not
  come up this week, is not proposed again for ever. An enforcement whose file already exists is a note
  ("already in place, N hits this window"), not a proposal. A rejected proposal is dealt with by the skill,
  which reads the newest earlier `decisions.md`.
- **Windows.** The 14 days before the rule's day against everything from the day after to the end
  of the review window. The rule's own day is in neither. The previous review window is judged as
  of its own end, so the table can show last week's verdict beside this week's.
- **Rates.** Per 100 calls of the kind the rule watches, or per session, never raw counts: per
  shell command (Bash, PowerShell, Monitor) for a shell rule, per Agent call (Agent, Task) for an
  Agent rule, per tool call of any kind where the rule watches any call, per session for a rule
  about assistant text. Each row names the unit.
- **Floors.** At least 5 target events across both windows (the spec), and in each window at least
  5 days with activity and 100 calls of the watched kind (3 sessions for a per-session rate).
  Below that it reads "not enough data", with the counts and the reason. The 5-event floor is the
  spec's own; the day and exposure floors were picked during the build and are listed in the spec.
  With no event before the rule the row reads "no baseline" with the count since:
  there is nothing to compare with, so there is no verdict.
- **Verdict.** The values were picked during the build and are listed in the spec (the table itself,
  keep, reword, replace with a hook or script, is the spec's). They are the conservative choices,
  named in `THRESHOLDS`: since rate at most 0.5 of the
  before rate is keep; at or above 1.0 times it is replace; between is reword. Each row prints the
  ratio and its 95% interval (`ln(x) +/- 1.96 * sqrt(1/since + 1/before)` on the event counts) and
  gets a verdict only when the whole interval sits in one band. Otherwise it is **inconclusive**
  and names the bands it spans ("reword or replace"). Only a confident reword or replace is
  counted as a change asked for; inconclusive rows have their own number in the section and in
  `signals.json`, with a count of the rules that have a confident verdict (keep, reword or replace)
  that leads the section: "0 of 9 rules have a confident verdict" is not "all clear". Events
  cluster inside sessions, so the true interval is wider than printed. With no event since the
  rule, the upper end is the exact one-sided bound `0.025^(-1/before) - 1` (scaled by the two
  exposures), so a rule that fully worked reads keep from 10 events before.
- **Known cases.** The two the spec names (a pipe hiding a git or gate exit code in an `&&` chain,
  a UTC time with the wrong offset) are flagged on any recurrence, floor or not, whatever the
  verdict. The UTC case counts a wait on `date -u +%H%M` against a fixed HHMM, with the Central
  time named in the call's description, whose implied offset (5 or 6 hours) does not fit the day
  it ran (shell commands are read by this gate reader only). Prose that names the wrong offset is
  a **possible** hit only: tagged `text:` beside the gate hits, never a recurrence, a rate or a
  floor. Not read, and not chased: epoch waits, sleep arithmetic, PowerShell clocks, a threshold
  held in a variable.
- **A stash is judged by where it ran.** The reader keeps each call's `cwd`; the effective
  directory is the cwd moved by each `cd`, `pushd` or `Set-Location` before the stash and by
  `git -C` (global flags like `--no-pager` are skipped). Only a stash in the shared checkout
  (`--repo`, default the main checkout) counts; a worktree under `.worktrees/` or another
  repository is not a hit. `git stash create`, `list` and `show` are not stashes. A stash whose
  directory cannot be worked out (no cwd, a variable or substitution in a `cd` or `-C`, a `cd`
  inside a subshell) is neither a violation nor clean: it is a **possible** hit, counted apart on
  the row ("could not be placed") and listed in the report.
- **Possible hits.** A matcher may return a hit that cannot be counted as the behaviour. It stays
  out of every rate and floor, is shown on the row and in "Possible hits, not counted", and is
  never dropped.
- **This tool's own work is not counted.** An event whose command or text names `weekly-review` is
  skipped as a hit, per event (a main session has real events too). It still counts as activity.
- **Wide read.** "14 days before" a rule dated three weeks ago reaches back five weeks, past the
  14 days the review loads. The signal streams the older transcripts itself (`scanRuns`), once for
  both windows, into an hourly tally. Nothing about a run is kept; the only state that grows with
  the amount read is the dedupe map of one short key per tool call and message. That is a second
  read of the recent 14 days (about 10 to 25 s more in all). Transcripts older than the machine
  keeps are simply absent: the report prints the earliest event found, and the day and exposure
  floors catch a thin window. Files the wide read could not open and lines it could not parse reach back
  past the 14 days the Reading notes cover, so the section prints their counts itself.
- **A matcher that throws fails the section.** One bad input must not stop the scan, so the throw is
  caught and counted and the scan goes on. But the events that input would have counted are missing, and a
  rule that stopped matching reads as a rule that worked (a confident "keep"). So when any rule has a
  matcher error the signal throws at the end, naming the rule and the count: no verdict, no proposal, exit 3.
- **Where a matcher can hide a match.** Commands are cut at 2000 characters, assistant text at 1000,
  a call's description at 200, and an Agent or Write call's input at 2000 as JSON. Each rule's entry
  says how weak its proxy is; the report prints that beside the verdicts.
- **Dates are last edits.** A rule is often older than its last edit, so its "before" window can
  already hold some of the rule's effect. That makes a good rule look less effective, never more.

## Skill use: which skills were loaded

Signal 7, `signals/skill-use.mjs`. A section for the owner to read, not a verdict: it proposes nothing, because
a skill that only fires on a rare prompt (`periscope` needs a pasted chart) looks the same as a dead one, and a
skill added inside the 4 weeks has had less time to be loaded. Removing or merging a skill is a separate step.

- **The list.** The folders in `<claudeDir>/.claude/skills` that hold a `SKILL.md`; the folder name is the skill
  name (all 52 matched their frontmatter `name` on 2026-11-07, so no frontmatter is parsed). It is read from
  `ctx.claudeDir`, never from `repoDir`, which can be a worktree whose `.claude/` has no skills but periscope's. A missing or empty folder
  throws: a failed section and exit 3, never "0 of 0". With no checkout at all (`claudeDir` and `repoDir` both null,
  which only a library caller can do) the section says there is no skill list and the signal does not fail.
- **A load** is a `Skill` tool call whose `input.skill` names a listed skill, in any run, subagents included, or a
  typed slash command: a user message that starts with `<command-name>/name</command-name>`, after at most one
  `<command-message>...</command-message>` block (the two shapes the harness writes). The match is anchored: a tag
  quoted further into a pasted message is not a load. Nothing else counts. No agent definition preloads skills
  (checked 2026-11-07), and reading a `SKILL.md` is not a load. A call copied into a forked or resumed session's
  file counts once (the reader drops history it has already seen).
- **The 4 weeks** are 28 days of plain milliseconds (`LOOKBACK_DAYS`), `end - 28 days <= ts < end`, for each window
  in turn, so the report shows this week's count against the previous window's. The previous window ends where the
  current one starts, so one read from `current.start - 28 days` to now covers both (`scanRuns` and `ctx.memo`, as
  in rule efficacy). A window that needs older transcripts than that read throws instead of counting short. The
  14 days the review loads are too short for this signal.
- **The lead line** has the form `**N of M project skills were not loaded in the 4 weeks to DATE** (last window P).
  Sessions on X days, the first on DATE.` N and P are the counts for this window and the previous one. X is the number
  of CT dates with a tool call in the 4 weeks, and the second DATE is the first of those dates, so both come from the
  same set (a message with no tool call is neither a session day nor the first one). Dates are CT. The day count is
  there because the transcripts have gaps (a hole from 10-06 to 10-22 was there on 2026-11-07), so a "4 weeks" can
  hold only about 15 days of sessions, and the first date shows where they begin. It has no "of 28" denominator:
  4 weeks ending now touch 29 CT dates, the two at the edges in part, and both count. With no tool call in the 4 weeks
  the second sentence reads "No sessions in the 4 weeks."
- **The result** is `count` (listed skills never loaded), `listed`, `loaded` (per skill: name, loads, loads in the
  review window itself, distinct sessions, last load as a CT date, most loads first), `never`, `otherLoads`,
  `activeDays`, `historyFrom` (per window: the first CT date with a tool call inside that window's 4 weeks, not the
  first of the 35-day read, which starts a week earlier) and the wide read's unreadable and malformed counts
  (`wideReadOf` in `lib/transcripts.mjs`, shared with rule efficacy; the section calls them "reading the
  transcripts" skipped files and lines). `signals.json` holds `loaded` as
  a list of objects and never an object keyed by skill name: the masker rewrites values under secret-looking
  keys, and `secrets-management` is a skill name.
- **Only names from the skills folder are printed.** A name a transcript gave that is not listed (a plugin's skill,
  a built-in slash command such as `/context`, an old skill since deleted) is dropped when the tally is made and
  counted in `otherLoads`, so session text cannot reach the output through this section. Because only the name
  tells them apart, `otherLoads` mixes plugin skills with built-in commands: 134 loads on 2026-11-07, 23 of them
  typed commands (none of them a listed skill).
- **Cost, measured on 2026-11-07.** The second read of 35 days of transcripts added about 6.5 s (the review alone
  14 to 15 s, then 21 s). No run is kept, only a small entry per load (name, time, session), per CT date with a
  tool call (its first and last time) and per UTC hour (the CT date of that hour): about a thousand entries in all
  for 5 weeks.
- **Checked against a separate count.** A separate read-only script (its own parser, the `f--dev-strike-calculator`
  folder and its `--worktrees-*` siblings, the same instant) got the same loads for all 52 skills, the same 134
  other loads and the same 12 never loaded. An earlier hand count that read only the main folder, over all time,
  differs by design: this signal also reads the worktree sibling and stops at 28 days.

## Backups: is every day in strike_exposures a file in R2

`lib/backup.mjs`. Owner decision 2026-11-12: most of that table's rows exist nowhere else, and the export runs
by hand (later as a nightly step), so the review is the backstop that notices if exports quietly stop. It is not a
signal: a signal has a window and a count, and this is one fact about now. It is fetched in `run.mjs` like the CI
history and handed to `runReview` as `backup`; it sits in the report after the numbered sections, as `## Backups`.

- **What it runs.** `ml/.venv/Scripts/python.exe -E -s -X utf8 scripts/strike_exposures_backup.py status` from the main
  checkout (`ml/.venv/bin/python` off Windows). `status` is read-only: it lists the table's days and R2's files side by
  side. The script loads `.env.local` and connects itself. This tool never reads an env file or an environment value and
  never prints one; it runs no other command of the script (export, verify, restore). Budget 3 minutes (a run with
  these flags took 53 s on 2026-11-13; one on 2026-11-12 took 58 s through a different hand launcher, the same `status`
  command); `spawnSync`, and it never throws. The flags: `-E` and `-s` keep `PYTHON*` variables and the user
  site out, `-X utf8` makes the output UTF-8 whatever the console code page. **Not `-I`**: it implies `-P`, which drops
  the script's own folder from `sys.path`, so the script's `from _cli_paths import ...` fails with `ModuleNotFoundError`
  before it reaches the database (found by running the command by hand, then reproduced against a stub).
- **What it reads.** Five lines: `database days: N (first to last)`, `exported days: N`, `missing: N (dates)`,
  `stale: N (dates)`, `high-water id: N`; the `counting:` line is shown and not required. The dates come from
  `format_dates` in `scripts/_cli_paths.py`, which does **not** compress ranges: up to 6 dates are listed, and past 6
  only the first 3 and the last 3 around an ellipsis. So the count is the number to trust, and a long list names six
  dates and says it shows only the ends. The two shapes do not overlap, so a plain list of 7 or more dates, or an
  ellipsis list with a count of 6 or fewer, is a shape the script never prints and fails the same way. The ellipsis is
  accepted as **U+2026 only**, and only where `format_dates` puts it: three dates, the ellipsis, three dates. Without
  `-X utf8` a Windows pipe writes it as the code-page byte 0x85
  (U+FFFD once read as UTF-8; measured with the venv's Python 3.14 on this machine), so any other mark, U+FFFD, U+0085
  and `...` included, means the encoding was lost, and a leading, trailing or off-centre ellipsis is a shape the script
  does not print; either way the check fails with "cannot read" instead of guessing.
- **The rules.**
  - Missing 0 and stale 0: **ok**, one line. So is an empty table with no files in R2 (`database days: 0` and
    `exported days: 0`).
  - The only missing day is the newest database day: **pending**. Still ok, because tonight's export covers it; the
    section says so and names the day. Only one day gets this: the newest and one more missing is a failure.
  - Any other missing day, or any stale day: **failed**. The dates are named (in the report, in `proposals.md`, on
    stderr) and the run exits 3. A stale day fails even when it is the newest one.
  - `database days: 0` while `exported days` is more than 0: **failed** ("the table is empty but R2 holds N backup
    files"). An emptied table, or `.env.local` pointing at the wrong database, lists no days and so reports nothing
    missing; it must not read as ok.
  - `status` exits non-zero, times out, cannot be started, or prints output this file cannot read (a line missing or
    repeated, a count that does not match its list, a date outside the table's days, a list shape the script does not print,
    such as a range): **failed**, with the reason, and no figure is taken from the run. A failure is never read as ok.
    The reason keeps one stderr line. Plain stderr: the last `FAILED ...` line (the script retries the connection
    first and prints `[retry] ... retrying in Ns` lines, so the first line would read as "still retrying" when it gave
    up), or the first line when there is none. A Python traceback: its last line. A missing module
    (`ModuleNotFoundError`, `ImportError`) is kept whole; any other exception is reduced to its class
    (`psycopg2.OperationalError`), because a driver message can carry the database host; a last line that is not
    exception-shaped (a capitalised class name after a dotted package path), such as `db.example.com:5432` or the
    rest of a multi-line message, is replaced by a fixed phrase.
  - **Not run** on a weekday from 13:00 to 23:00 UTC: neither ok nor failed, no exit 3. The process is not started and the report says "Backup check not run: weekdays 13:00–23:00 UTC are kept clear of production reads. Re-run the review after 23:00 UTC or on a weekend." The script's own usage note says to run it outside that
    window, and the owner's rule is no database reads during the 22:20-22:50 UTC rollup. It is judged on `--now`, or
    on the real clock read when the check starts (not the one captured at startup: the CI fetch can take up to a
    minute). The gate looks at that one moment, not at the check's run of up to 3 minutes. Holidays are not
    modelled. A review run in that window therefore says nothing about the backups.
- **Why exit 3 and not a signal failure.** A failed check is "not a quiet week" in the sense above, so the run exits 3
  and all three files are written. The sentence `The backup check failed: ... Do not read this as a quiet week.` opens
  `report.md` and `proposals.md` (`review.backupProblem`, built like `review.readProblem`) and is printed on stderr. It
  is not in `signals.json`'s `failures`, which lists signals: the check is `signals.json`'s `backup` (verdict, reason, the
  figures). The console summary has a `backups ok | pending | FAILED | not requested | not run (market hours)` line.
- **`--no-backup`** skips it, like `--no-ci`. The report then says "Backup check was not requested", so a skipped check
  is never read as a clean one, and the run exits 0. A caller of `runReview` that passes no `backup` gets the same.
- **Tests.** `tests/backup.test.mjs` never starts `scripts/strike_exposures_backup.py`. Most tests run a node script
  that prints canned text, exits with a code or hangs. One runs the real venv interpreter with `statusCommand()`'s exact
  arguments against a **stub** `scripts/strike_exposures_backup.py` in a temp repo (a byte-for-byte copy of the pure
  `_cli_paths.py` beside it, no link to the real tree), which is what shows the flags import the helper and write
  U+2026; it fails, not skips, if the venv is missing. A test that spawns `run.mjs` must pass `--no-backup` or the
  hidden `--backup-stub <node script>`. A scan of the test files fails if one that it finds does not. It finds an
  array literal that starts with the constant holding the path of `run.mjs` (wherever the literal is written), and the
  inline array literal that is the second argument of `spawnSync`, `spawn`, `execFileSync`, `execFile` or `fork`, when
  the array or the first argument (the program, or for `fork` the module path) names `run.mjs`. The first argument can be
  anything: a name, a call such as `nodeBin()`, or an expression with commas in it, and `run.mjs` need not be the
  array's first element. Spread arrays are followed. **It does not follow an args array held in a variable**:
  `const args = [...]` that does not start with the path constant, then `fork(path, args)`, is not seen. Keep the array
  inline in the call, or start it with the constant. Fixture tests cover each shape for all five calls, and the gap.
  The "judged when the check starts" rule is tested with a fake `Date.now` loaded by `node --import` (first reading
  12:59:45, later ones 13:00:30), so no wall clock is involved.
- **Not covered.** A pending day is never aged: if both the table's ingestion and the export stopped, the newest
  day stays "pending" for as long as nothing moves. The ingestion has its own alerts; the next day that lands makes
  two missing days and fails.
