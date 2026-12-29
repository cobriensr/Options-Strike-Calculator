# Agent watch hook: no background agent runs unwatched

Status: built and live 2026-12-02 23:20 CT, after two adversarial reviews and a code review
(continue), then three fix rounds, the review loop's limit (teammate and killed-agent texts, the
`.git` guard, two ask verbs; the mid-rebase read; a final review's regression and edge cases, all
below). 95 tests; 37 of 38 mutants killed (the survivor changes only how long a wait lasts).
Owner asked for it the same evening ("lets do that too please").

Live check, 2026-12-02 23:24–23:38 CT, owner at the keyboard: the reminder fired on an Agent
dispatch and on a SendMessage resume, each with a command that ran as printed; the Stop gate blocked
an unwatched turn end ("block 1 of 2") and passed once the watcher was armed; the fixture's `rm -f`
prompt gave `PENDING 4 min` with the command cut at `rm`, then `PushNotification` (terminal only:
mobile needs Remote Control) and the banner; a Stop payload taken while the fixture sat on the
prompt listed it `"status":"running"`; the owner answered and the watcher printed `resumed`; a
normally finished agent's watcher printed DONE from `meta.json`.

## Goal

Make it impossible for a session to leave a background subagent running with no watcher. Then a
subagent parked on a permission prompt, or stalled after ending its turn, is caught within minutes
and put to the owner loudly, instead of being found when the owner asks "status".

## Why a hook

The rule has lived in memory (`watch-background-processes`) since 2026-10-25 and was broken four
times: 10-29 (about 2 h lost), 11-04 (53 min), 11-19 (6.9 h overnight) and 12-02 (62 min). On
12-02 the py-deps implementer ran `rm -rf` on its own scratch venv at 20:25 CT. `rm -rf` is an
ask rule, and `.claude/agents/implementer.md:85` forbids it anyway. It sat on the prompt until
21:27, and the main session had armed no watcher. A memory note is text Claude reads; a hook runs
whether Claude remembers or not.

The owner chose a forceful, obvious approval request over having agents refuse risky commands on
their own (2026-12-02). What Claude does once a watcher reports a waiting prompt (a
`PushNotification`, then a `⚠ APPROVAL NEEDED` banner leading the reply) is a behavior rule in
memory; the hook's reminder text repeats it.

## Facts the design rests on

Probed live on 2026-12-02 (Claude Code 2.1.335) with a temporary hook,
`.claude/hooks/probe-payload.mjs`, or read from the binary, transcripts and repo as named:

- **Stop** carries `background_tasks`. A running Monitor:
  `{"id":"b77777777","type":"monitor","status":"running","description":"…","command":"…"}`, the
  `command` capped at 1000 characters with a `… [+N chars]` marker. A running subagent:
  `{"id":"abbbbbbbbbbbbbbbb","type":"subagent","status":"running",…,"agent_type":"spec-reviewer"}`
  (22:32 probe). Task statuses in the binary: `pending | running | completed | failed | killed |
  paused`. Not yet captured: the status of a subagent sitting on a permission prompt (the live check
  does). The payload also has `session_id`, `transcript_path`, `stop_hook_active` and
  `last_assistant_message`, and no dispatch prompt.
- **`stop_hook_active`** is true after any Stop hook blocked. `spec-review-stop.sh` blocks often,
  typically just before Claude dispatches the spec-reviewer.
- **PostToolUse on Agent**, background dispatch: `tool_response` has `isAsync: true`,
  `status: "async_launched"`, `agentId` and `description`. A foreground result also carries
  `agentId`, with `status: "completed"`. A named agent's response is `status: "teammate_spawned"`,
  maybe with no `isAsync`. The Skill tool can launch a background agent (`status: "forked"`) with no
  PostToolUse on Agent.
- **SendMessage** that resumes a finished agent returns `resumedAgentId` (or `revivedAgentId`); the
  resumed transcript gets a `user` entry with string content, then new assistant entries ~8 s later.
- **PostToolUse on Monitor** carries `tool_input.command` and `tool_response.taskId`.
- **A subagent's files**: transcript at `<transcript_path minus .jsonl>/subagents/agent-<id>.jsonl`,
  written before PostToolUse fires; next to it `agent-<id>.meta.json`, which has `"finished": true`
  on a finished agent and no such key on a running one. It never gets the key on a teammate (0 of
  470 `in_process_teammate` metas) or on a killed agent (code review). The `tasks/<id>.output` file
  the Agent result names is a 0-byte placeholder.
- **An agent that ends its turn is not always finished.** One waiting on a backgrounded command
  ends with `stop_reason: "end_turn"` and no `tool_use`, and a background-task notice wakes it later
  (an 11-25 implementer did this seven times, gaps up to 32.6 min; a general-purpose agent on
  11-18). The repo's own agents are told not to (0 of 273 transcripts since 11-26), but built-in
  and plugin agents aren't. The harness also re-prompts an agent that ended without a hand-back
  within about 20 ms.
- **A subagent's foreground command moves to the background at 180 s** (binary:
  `subagentCapMs` 180000). It is the premise of the 4-minute PENDING threshold: before it (v2.1.330,
  11-27/28) foreground polls ran 8.5–9.1 min. MCP calls in background agents stay in the
  foreground, so a slow one can still read as PENDING.
- **`$CLAUDE_PROJECT_DIR` is set in hooks, not in Claude's Bash tool**, and the Monitor tool runs in
  the same shell. A command a hook hands Claude must carry literal absolute paths.
- **`.claude/state/` is closed to Claude's tools** (`spec-review-guard.sh`, and Edit is denied
  there); hooks write there freely, so a log there is one Claude can't forge.
- **Subagent hook payloads** carry a top-level `agent_id`.
- An agent's transcript `cwd` stays the main folder when it works in a worktree; its commands start
  `cd /f/dev/strike-calculator/.worktrees/<name> &&`.
- **Output channels.** PostToolUse speaks through `hookSpecificOutput.additionalContext`; Stop
  through `{"decision":"block","reason":…}` to Claude. A Stop `systemMessage` was not reliably seen
  by the owner (`spec-review-stop.sh:51-55`), so owner warnings go out at the next prompt as a
  UserPromptSubmit `systemMessage`, as `spec-review-waive.sh` does.
- **A Monitor's exit sends its own notification**, and one that printed nothing reads as "ended
  without producing output". A watcher's final line costs no extra wake-up.
- A child process from a hook once took 20.6 s to start under load (`_spec-review-lib.sh`) against
  a 30 s timeout, and a timeout fails open.

## Design

### 1. The watcher, `.claude/scripts/watch-agent.mjs`

Moved from `docs/tmp/watch-agent.mjs` (scratch). Run as a Monitor:

```
node "<abs>/.claude/scripts/watch-agent.mjs" "<abs transcript>" --root "<abs project dir>" [--pending 4] [--quiet 10]
```

The transcript, which holds the agent id, comes first, inside the 1000-character `command` cap.
Every 30 s it reads the transcript from a byte offset (keeping a partial last line) and prints one
line per event, times in CT:

- `PENDING <n> min, no result (likely a permission prompt): <tool> <command>`: a `tool_use` in an
  `assistant` entry whose `tool_result` hasn't come after `--pending` minutes. The command text, up
  to 300 characters, starts at its first verb from the owner's ask rules when it has one (`rm`,
  `sudo`, `chmod`, `sed -i`, `git restore|checkout|reset|clean|push|branch -D|branch --delete
  --force|commit --amend|rebase -i|rebase --interactive`), so the part needing approval is shown.
  Once per call. A call queued behind an earlier call from the same message counts from that call's
  result.
- `resumed: <tool> got its result`, for a call reported PENDING.
- `QUIET <n> min`: no transcript entries for `--quiet` minutes with nothing pending. Once per quiet
  spell. This is also the alarm for an agent that ended its turn and never woke.
- `commit: <sha> <subject>`: every new commit on the worktree's first-parent line, oldest first.
- `HEAD moved: <old> -> <new>`: once, when HEAD stops descending from the last commit seen (a
  rebase, `--amend`). The new HEAD becomes the baseline.
- `HELD: <marker> under way in <worktree> for N min; commits are not reported until it ends`: once
  per spell, when a rebase or bisect marker has held commit reads back for `--quiet` minutes (a
  rebase left stopped at a conflict, a bisect never reset).
- `a newer watcher took over for this agent; this one stops`, then exit 0: each watcher writes a
  token to `<os.tmpdir()>/claude-watch-agent/<agentId>.owner` at start, and one that finds a newer
  token stops, so a quick resume doesn't leave two watchers doubling every line. A missing or
  unreadable owner file never stops one.
- `DONE: the agent finished`, then exit 0.

**Only `assistant` and `user` entries count.** `api-request-blob` entries replay old `tool_use`
blocks; counted, they read as pending.

**Done** is read from `agent-<id>.meta.json`, not from the transcript: `"finished": true`, with the
file's mtime at or after the transcript's last entry (a resumed agent writes entries after the old
meta). The watcher checks on two ticks in a row before printing DONE, to pass the harness's
re-prompt. An `end_turn` without that is not done: the agent may be waiting on a background
command, and QUIET covers it if it never wakes. A teammate or a killed or failed agent never gets
`finished`, so it never prints DONE: the reminder, the block reason and the release warning all say
to re-arm until DONE or until the agent's task notice says completed, failed or killed (after a
resume: a notice that arrives after the reminder), and for a teammate to re-arm only while it has
work and stop when it is shut down. All three also say that after a failed or killed notice the
Monitor is stopped and a later PENDING line is stale, with no push; the release warning says to arm
the watcher only if the agent is still running.

**The worktree** is found by the watcher, since neither the Stop payload nor most dispatch prompts
carry it. It searches the dispatch prompt (the transcript's first `user` entry) and every Bash or
PowerShell command for `[\\/]\.worktrees[\\/]([A-Za-z0-9._-]+)`; the last name seen wins. The path is
`<--root>/.worktrees/<name>`. Until it finds one, no commits are reported.

**Commit baseline.** Commits are read only while `<worktree>/.git` exists (a linked worktree has a
`.git` file): a folder left behind by a failed `worktree remove` would otherwise make `git -C` walk
up to the main repo and report main's commits. The first HEAD read in a worktree becomes the
baseline silently; a worktree that doesn't exist yet is retried each tick.

**Operations under way.** A rebase replays commits one by one, so a tick landing mid-rebase saw an
intermediate HEAD, reported `HEAD moved` to it, and on the next tick reported the last replayed
commit as new (caught by a timing-dependent test failure, 2026-12-02). Each tick now reads HEAD and
the operation markers in one call (`git rev-parse HEAD --git-path rebase-merge --git-path
rebase-apply …`, so a linked worktree's markers under the main repo's `.git/worktrees/<name>` are
found) and discards the read while `rebase-merge`, `rebase-apply` or `BISECT_LOG` exists. Only
those rewrite or walk back history; a cherry-pick, revert or merge only adds commits on HEAD's
first-parent line, so reading HEAD mid-way gives real commits. (Round 2 also held on
`CHERRY_PICK_HEAD`, `REVERT_HEAD`, `MERGE_HEAD` and `sequencer`; a cherry-pick resolved with a
plain `git commit` leaves `sequencer/` behind, which stopped commit reporting for good. Round 3
dropped them.) A marker held for `--quiet` minutes prints the `HELD` line. Two separate calls were
not enough: each took about 60 ms on this machine, as long as a two-commit rebase, and
`rebase --apply` detaches HEAD about 50 ms before its marker appears. So a new HEAD, the first
baseline included, is reported or saved only after a second read at least 1 s later finds it
unchanged (`performance.now()`, not the wall clock): one tick in production, which delays a
`commit:` line by one tick (30 s). DONE waits while a HEAD is settling, so the last commit prints
first. A failed HEAD read while `.git` exists keeps the pending HEAD and holds DONE for at most 3
ticks; only a missing `.git` clears it. New commits are `git log --first-parent --reverse
--format="%h %s" <last>..HEAD`, so commits merged in from `origin/main` aren't listed; sent only
when `git merge-base --is-ancestor <last> HEAD` holds, else the `HEAD moved` line. The last HEAD
reported is kept in `<os.tmpdir()>/claude-watch-agent/<agentId>.json`, and a re-armed watcher
starts from it, so commits made between an expiry and the re-arm are still reported. Every git
call is wrapped: a failure is skipped, never fatal.

On start it catches up silently and reports only what is still open.

### 2. The dispatch reminder, PostToolUse on `Agent` and `SendMessage`

`.claude/hooks/agent-watch-remind.mjs`. It fires after an `Agent` call whose `tool_response` has an
`agentId` and a `status` other than `completed` (`async_launched`, `teammate_spawned`, …), or a
`SendMessage` whose response has `resumedAgentId` or `revivedAgentId`. It prints
`additionalContext` with the Monitor call to make next, every path literal and absolute:

- the watcher path and `--root` from `CLAUDE_PROJECT_DIR`, slashes normalized to `/`;
- the transcript path from `transcript_path` and the agent id;
- `timeout_ms: 1800000`, and a description naming the agent (`tool_input.description` for Agent,
  the id for SendMessage).

Its text: arm this before any reply text; re-arm on every expiry until DONE; on PENDING call
`PushNotification` first, then lead the reply with `⚠ APPROVAL NEEDED`, the command from the
PENDING line, the agent, how long it has waited and what approving or denying does.

No output for an error, a response with no agent id, a foreground result, or a call made by a
subagent (top-level `agent_id`). A Skill-launched agent gets no reminder; the Stop gate catches it.

### 3. The Stop gate and the release warning

`.claude/hooks/agent-watch.sh`, one bash script for both events (by `hook_event_name`), using
bash builtins only and the `_spec-review-lib.sh` helpers (`srl_read_input` reads stdin with
`read -r -N`, `srl_field`, `srl_now`, the log append), so no child process starts, even under load.

**Stop.** A subagent is **live** when its `background_tasks` entry has `"type":"subagent"` and a
`status` other than `completed`, `failed` or `killed`. It is **watched** when an entry with
`"type":"monitor"` and `"status":"running"` has a `command` containing both `watch-agent.mjs` and
the agent id. A Monitor on the 0-byte output file doesn't count. The script splits the raw
`background_tasks` text on `{"id":"` into one chunk per task and tests each chunk with globs.

Blocks are counted in `.claude/state/agent-watch.tsv` (tab-separated: epoch, event, session, agent
id), not by `stop_hook_active`:

- No live unwatched agent: exit 0, no output. The fast exit: the payload holds no `"type":"subagent"`
  at all.
- A live unwatched agent with fewer than 2 `block` lines for this session and agent in the last
  10 minutes: append `block`, and print `{"decision":"block","reason":…}` naming each such agent (id
  and description) with its Monitor call, built as in section 2 from `transcript_path`, the id and
  `CLAUDE_PROJECT_DIR`. The worktree isn't needed: the watcher finds it. An expired Monitor drops out
  of the running list, so this forces the re-arm.
- At 2 blocks in that window: let the turn end, and append one `release` line for the window (none
  if the window already has one). The count is per window, so after 10 quiet minutes the gate
  blocks again: a 3-hour agent whose re-arms keep being missed is still caught every time.
- A log write that fails: don't block (stderr gets a line); without its block lines the gate would
  block every turn and never release.

**UserPromptSubmit.** For each `release` line of this session with no `announced` line after it for
the same agent, print the owner warning (`systemMessage`: agent `<id>` ran unwatched, the gate let
the turn end after two blocks; plus `additionalContext` telling Claude to arm the watcher now), then
append `announced`. The fast exit: the log holds no `release` line of this session (once one
exists, the per-line pairing runs at each prompt and prints nothing for an announced release).

Teammates (`"type":"teammate"`) are out of scope: their task id isn't an agent id.

Always exit 0. A crash or unparsable payload prints nothing on stdout.

### 4. Settings and the probe

`.claude/settings.json`, backed up first and checked to parse after (a broken file silently drops
every hook, the env guards included):

- PostToolUse `Agent`: `agent-watch-remind.mjs` next to `spec-review-record.sh`. A new PostToolUse
  `SendMessage` entry, the same script.
- Stop: `agent-watch.sh` after `spec-review-stop.sh`. UserPromptSubmit: `agent-watch.sh`.
- All `timeout` 30 (seconds).
- Register only after the unit tests pass: hooks hot-reload, so a broken handler would reach every
  running session at once.
- Remove the probe's entries after the live check, and delete `.claude/hooks/probe-payload.mjs` and
  `docs/tmp/watch-agent.mjs`.

The probe writes to `<scratchpad>/probes/` and keeps only payloads of the session id in its
`SESSION` constant: set it to the live-check session's id first. Three older probe files stay in
`.claude/state/` (`probe-*.json`); Claude's tools can't remove them (an owner step, or they stay).

## Phases

One phase. Five files written, plus the scratch deletions above (owner question):

| File | Change |
|---|---|
| `.claude/scripts/watch-agent.mjs` | new: the watcher (section 1) |
| `.claude/hooks/agent-watch-remind.mjs` | new: the dispatch reminder (section 2) |
| `.claude/hooks/agent-watch.sh` | new: the Stop gate and the release warning (section 3) |
| `.claude/hooks/tests/agent-watch.test.mjs` | new, run the way the other `.claude/hooks/tests/*.test.mjs` are |
| `.claude/settings.json` | the handlers; the probe entries removed after the live check |

`.claude/` is gitignored; these files are versioned in the local config-history repo
(`project_claude_hooks_contract` memory). Only this spec goes in the public repo. The work happens in
the main folder's `.claude/` (a worktree has no `.claude/` hooks).

## Tests

On recorded payloads (the probe files) with synthetic variants, and small synthetic transcripts,
meta files and git repos:

- **Watcher:**
  - PENDING after the threshold, once per call, the command cut at an ask-rule verb and capped at
    300 characters; `resumed`; QUIET once per spell, including after an `end_turn` with no
    `finished` meta.
  - DONE only from `finished: true` with a fresh mtime, after two ticks; an older meta than the last
    entry (a resume) is not done.
  - Every first-parent commit in order; a merge from main lists only the merge commit; a worktree
    created after start gives a silent baseline; a rebase gives one `HEAD moved`; a removed worktree
    doesn't stop the watcher; a re-arm reports the commit made in between.
  - The worktree found from a backslash path in the prompt and from a later
    `cd /f/…/.worktrees/x &&`,
    the later one winning.
  - `api-request-blob` replays raise no PENDING; a partial last line is completed on the next read.
- **Reminder:** the printed command holds no `$` and only absolute paths (backslashes normalized);
  `async_launched` and `teammate_spawned` get one, `completed`, an error, no id and a subagent's
  dispatch don't; SendMessage with `resumedAgentId` gets one for that id, without it none.
- **Stop gate:**
  - No subagent in the payload: nothing, and the fast exit taken (xtrace or timing, as spec-review's
    tests do).
  - A watched agent: nothing. Unwatched: a block naming it with its Monitor call, and a `block` line.
    A monitor on the agent's output file, or one not `running`, doesn't count. A `pending` or `paused`
    subagent counts as live.
  - Two agents, one watched: only the other named.
  - The third unwatched turn end within 10 minutes: no block, one `release`; the next prompt warns
    once, then `announced`; a later prompt says nothing. After 10 minutes the gate blocks again.
  - `stop_hook_active` true from spec-review's block: this gate still blocks.
  - A log it can't write: no block. A malformed payload: nothing on stdout, exit 0.
- **Live check after install** (`project_claude_hooks_contract`: only a live probe proves a hook).
  It needs the owner at the keyboard to answer one prompt:
  1. Set the probe's `SESSION` to this session. Dispatch a probe agent that runs about 6 minutes in
     `until` loops of under 180 s each (a leading `sleep` is blocked in the Bash tool), and partway
     through runs one plain `rm -f` on a scratch file, a real ask rule.
  2. Confirm the reminder arrives with a command that runs as given.
  3. End a turn without arming: confirm the block. Arm the watcher: confirm the next turn end passes
     while the agent runs.
  4. When the `rm -f` prompt appears, confirm `PENDING` within 5 minutes, then the push and the
     banner. The probe captures a Stop payload while the agent sits on the prompt: confirm its
     status is one the gate counts as live.
  5. The owner denies the prompt; confirm `resumed`, then DONE when the agent finishes, and that
     `meta.json` behaved as section 1 assumes.

## Thresholds

- PENDING after 4 min, resting on the 180 s subagent foreground cap. If a harness update raises the
  cap, raise this past it. A call queued behind an earlier call from the same message counts from
  that call's result.
- QUIET after 10 min. Poll every 30 s. DONE after two consecutive ticks.
- A new HEAD is reported after it holds for a second read at least 1 s later (one tick).
- Monitor `timeout_ms` 1800000, the harness cap; the Stop gate forces the re-arm.
- Two blocks per agent per 10-minute window, then a release and one owner warning at the next prompt.
- PENDING command text: up to 300 characters.

## Data dependencies

None: no tables, env vars or external APIs. Local state: `.claude/state/agent-watch.tsv` (hook
written) and `<os.tmpdir()>/claude-watch-agent/<agentId>.json` and `<agentId>.owner` (watcher
written).

## Limits

- **Teammates** get the reminder; the gate doesn't cover them.
- **Skill-launched agents** get no reminder; the gate catches them at the turn end.
- **Sessions started inside `.worktrees/`** load no project hooks, so they get neither.
- **In-turn stalls**: the gate acts only at turn ends; the reminder at dispatch covers a long turn.
- **A slow MCP call** in a background agent can read as PENDING (MCP calls stay in the foreground).
- **A queued call** can read as PENDING: a call the harness doesn't treat as concurrency-safe waits
  for its earlier siblings. Its clock starts at their results, so this is left only while a call
  ahead is itself unanswered after `--pending`, and both then print. Among calls the harness ran
  together, a later one's alarm can come late by up to an earlier one's run time.
- **Sessions on builds older than the 180 s cap** (one was still on v2.1.323 on 12-02) keep long
  foreground commands such as a gate in the foreground for 8–9 min, so they get a false PENDING;
  hooks hot-reload into them. Restart them.
- **Teammates and killed agents** never print DONE (no `finished` in their meta); the texts say
  when to stop re-arming.
- **Phone pushes** need Remote Control connected; without it `PushNotification` reaches the
  terminal only.
- **At a watcher takeover** the new watcher catches up on what is open, so one PENDING line can
  print twice at that moment.
- **Any backward-then-forward HEAD move** outside a rebase or bisect (a `reset --hard` back and
  forward again) can re-list commits already reported.

## Owner question (default picked)

1. **Do the scratch deletions count toward the 5-files-per-phase rule?** They remove only
   `probe-payload.mjs`, `docs/tmp/watch-agent.mjs` and settings entries this work added. Default: no.

(The first review's question about a `DONE` line is settled by fact: a Monitor's exit sends its own
notification, so the line costs nothing and a silent exit would read as a failure.)
