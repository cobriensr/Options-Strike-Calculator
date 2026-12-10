# Claim gate (2026-12-10)

## Goal

An `implementer` can't edit code until it has checked, against the code, the claims its task rests on.

## Why

Most of the past agent mistakes behind `2026-11-28-agent-error-guards-design.md` were one mistake: saying what code does without opening it. An old rule in the owner's global instructions ("Verify Against Source, Not Reports") did not stop it. Targeted rules landed on 2026-12-10: the citation bullets in `CLAUDE.md`, and "Claims in the brief" in `implementer.md`. They look promising (8 of the next 9 implementer reports covered the brief's claims), but a report can't show that the check came before the edit.

The owner asked on 2026-12-10 for something enforced, and picked the implementer as the checker over a separate `verifier` run on every task. In the three weeks before, there were 333 implementer runs, about 16 a day. A verifier run takes a median of 5.5 minutes and about a third of an implementer's output.

The implementer didn't write the brief, so it isn't checking its own beliefs. The check costs little because it already reads first: a median of 21 tool calls before the first edit.

## Design

### 1. The claims list

A claim is something about current code or data that the task would go wrong without. It comes in two kinds:

- **Stated**, in the brief or a file the brief points to: what a function writes, who calls it, that nothing else uses something, what value a constant has.
- **Assumed.** When the task changes or removes something, the assumption is that nothing else depends on the old behavior. Example: "refuse saves that lack X" assumes no other caller saves without X.

Before its first edit, the implementer writes the list to a file whose name ends in `claims.md`: beside the report when the brief names one (`task-3-claims.md`), else in the scratchpad. One bullet a claim:

```text
- true: `detectChainFires` defaults `priorLastFireMs` to null | api/_lib/lottery-finder.ts
- false: both detectors cool down for 5 minutes; Silent Boom's is 60 | api/_lib/silent-boom.ts
- true: nothing else calls `detectSilentBoomFires` | ran: detectSilentBoomFires, over api/ scripts/ src/
- unverified: 220 snapshots are misdated | needs a production query
```

| Verdict         | After the last `\|`                                                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `true`, `false` | the evidence: one or more file paths, separated by commas, or `ran: <text>, over <folders>` for a search. A claim that nothing else does something needs the second form |
| `unverified`    | why it couldn't be checked                                                                                                                                               |
| `none`          | nothing. It is the only bullet: `- none: <why the task rests on no claim>`                                                                                               |

What the implementer does next:

- **A false claim:** follow the code. If the task no longer makes sense, stop and report instead.
- **An unverified claim:** carry on, and list it in the report. It is for a claim the implementer has no means to check, such as one about production data. The main session settles it before it pushes the work.

### 2. The hook

`.claude/hooks/claim-gate.mjs`, a PreToolUse hook on `Edit` and `Write`. It acts only on an implementer's call: `agent_type` is `implementer`, or the agent's `.meta.json` has `implementer` as its `spawnedAgentType` or `agentType`. (A dispatch with a `name` can put the name in `agent_type`, and the harness has recorded the real type in either field.)

It reads the agent's own transcript: `subagents/agent-<agent_id>.jsonl` and `.meta.json`, in the session folder (`transcript_path` without `.jsonl`). The harness writes both. Only `assistant` and `user` rows count, because other rows repeat the same calls.

**A `Write` to a file whose name ends in `claims.md`** is checked, and denied when any of these fails:

1. It has at least one bullet, and every bullet has a verdict from the table and the part after `|` that the table asks for. Lines that aren't bullets are ignored.
2. Every file a `true` or `false` bullet names was opened in this run: a `Read` of it, a `Grep` whose `path` is it, or a `Bash` or `PowerShell` command that holds its file name.
3. Every `ran:` text is at least 4 characters long, and is part of a `Grep` pattern or of a `Bash` or `PowerShell` command in this run.
4. `none` stands alone.

Only a call that succeeded counts. The evidence starts after the last `| ran:` if the bullet has one, else after the last `|`, so a search with a pipe in it still reads whole. The `ran:` text stops at `, over `. Backticks, a `:142` line number and anything after a space (`x.ts detectChainFires`) are dropped from a file path. A path matches when one ends with the other, at a folder boundary, whatever the slashes or letter case. As built, the form is looser still, after a review found honest lists denied over it: `cleanPath` and `ranTexts` in `claim-gate.mjs` say what is stripped.

**Any other `Edit` or `Write`** is allowed when one of these holds, else denied:

1. The run has a successful `Write` of a `claims.md` file. (An invalid one was denied, so a successful one was valid.)
2. The file is under the temp folder, `.superpowers/` or `docs/tmp/`. Progress logs and reports go there.

There is no state file: the transcript is the record, so nothing can go stale.

**The deny message** says which bullet failed and why, or that no list exists yet, then shows the format with one example. It prints `hookSpecificOutput` with `permissionDecision: "deny"`, as `readonly-agent-guard.mjs` does.

**It fails open.** An unparsable payload, a transcript that's missing or can't be read, or any error lets the call through. Why: a failing hook once blocked every shell in every session. When a subagent's `.meta.json` or transcript isn't where it should be, the hook also prints a `systemMessage` that says the claim gate is off. Why: the harness owns those files, and hooks here have failed silently for months before.

### 3. The reviewer checks the list

A hook can't tell whether the list is complete, or whether `none` or `unverified` is honest. The implementer copies the list into its report, and `.claude/agents/code-reviewer.md` gets one rule: check for yourself any claim the change relies on that the list leaves out or calls `unverified`. If it's wrong, that is an `important` issue. If you can't check it, say so in the report. If it's right, say nothing: a missing bullet is not an issue.

### 4. The written rules shrink to match

- `CLAUDE.md`, "Execution Mode": the bullets that start "Cite what you read" and "Back a "nothing else does X" claim" become one: a claim about current code names the file and symbol you read, or the search you ran and its folders. A second bullet names the hook, and says to settle every claim an implementer calls `unverified` before you push its work.
- `.claude/agents/implementer.md`, "Claims in the brief": replaced by section 1 above, in the implementer's words. "Report" gains the claims list.
- `.claude/skills/agents-md/SKILL.md`, section 1: the hook joins the PreToolUse row.

## What it doesn't cover

- **What the main session says in chat.** `CLAUDE.md` now has a written rule for that: the `verifier` checks a bug before it is reported.
- **Edits made through the shell.** By a rough count, 4 of 333 past runs made their first change that way. `implementer.md` forbids heredoc edits.
- **Fix rounds.** Most reach the same implementer by `SendMessage`, about 11 a day, and its first list still counts. The owner chose on 2026-12-10 not to ask for a new one.
- **Other agents that can edit code**, such as `general-purpose` and `build-error-resolver`. `CLAUDE.md` sends implementation work to `implementer`.
- **A session started inside a `.worktrees/` folder.** It loads no project hooks at all.
- **Opening a file isn't understanding it.** The hook proves the implementer touched the file, not that it read the right part, or the right copy when two checkouts hold the same path.

## Phases

### 1. The hook (M)

Local-only files in `.claude/` of the main checkout, committed to the local history.

- `.claude/hooks/claim-gate.mjs` (new)
- `.claude/hooks/tests/claim-gate.test.mjs` (new), run with `node --test`, in the style of `readonly-agent-guard.test.mjs`: the real hook, a JSON payload on stdin, a temp tree of fixture transcripts in the shape of real rows

| Case                                                                                                                                                         | Result                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------- |
| no `agent_type`; a `code-reviewer`; a named agent whose `.meta.json` says `code-reviewer`                                                                    | allowed                           |
| an implementer's edit with no list; the same for a named one, with its type in `spawnedAgentType` or in `agentType`                                          | denied                            |
| an edit with no list, under the temp folder, `.superpowers/` or `docs/tmp/`                                                                                  | allowed                           |
| an edit after a successful list; after a denied one only                                                                                                     | allowed, denied                   |
| a list with every form in order; `none` alone                                                                                                                | allowed                           |
| an empty list; an unknown verdict; a missing part after `\|`; `none` beside a claim                                                                          | denied                            |
| a `true` bullet whose file was read; was the `path` of a search; was named in a command; was never opened                                                    | allowed, allowed, allowed, denied |
| a path with backslashes or another drive-letter case; a bare file name against a full `Read` path; a path in backticks, with `:142`, or followed by a symbol | allowed                           |
| a file whose only `Read` failed                                                                                                                              | denied                            |
| two files, one never opened                                                                                                                                  | denied, naming that file          |
| `ran:` text that was searched for; one with a pipe in it; one that wasn't searched for; one of 3 characters                                                  | allowed, allowed, denied, denied  |
| a call that only a row other than `assistant` or `user` holds                                                                                                | doesn't count                     |
| an unparsable payload                                                                                                                                        | allowed                           |
| an implementer with a missing or unparsable transcript                                                                                                       | allowed, with the `systemMessage` |

### 2. Turn it on (S)

- `.claude/settings.json`: register it under PreToolUse, matcher `Edit|Write`, command `node`, timeout 30, `"onFailure": "continue"`
- `.claude/agents/implementer.md`, `.claude/agents/code-reviewer.md`, `.claude/skills/agents-md/SKILL.md`
- `CLAUDE.md` (main repo)

Acceptance, with real dispatches: an unnamed and a named implementer, each told to write a list that names a file it hasn't opened, are denied, see the message, open the file, write the list again and then edit. If the hook can't see the named one, extend `readonly-agent-guard.mjs`'s no-name rule to `implementer`.

**As built (2026-12-10):** live. Both dispatches passed, so the no-name rule stays as it is.

## Data dependencies

None.

## Open questions

1. **Implementers already running when it turns on.** Hooks reload at once, so another session's implementer is denied at its next edit and has to write its list then. Default: accept that. The message says what to do.

## Thresholds and constants

- The hook's timeout is 30 s, like the other guards.
- A `ran:` text is at least 4 characters, so it can't match almost any command.
