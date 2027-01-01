# Ask the owner in a prompt, not in text

**Goal:** a session that ends its turn with a question for the owner in plain text is sent back once to ask it with the `AskUserQuestion` prompt.

**Status:** approved by the owner on 2026-12-31 ("Yes, build the check"). Not built.

## Why

A question in text scrolls away when a dozen sessions are open. A prompt stays on screen until it is answered. The owner has asked for this since 2026-12-21. The rule is in memory, and sessions still break it, most recently on 2026-12-31 at 22:46 CT: "Questions in text get lost, but the prompt stays up until I answer it".

**How often it happens.** The rule below was replayed over this project's session transcripts for the 4 days to 2026-12-31 22:55 CT. Of 2,477 turns that ended with a message, it would have sent back 146 (6%): 103 with a question mark and 43 that only say something waits for the owner. They hold 129 different sentences. By my reading about 17 weren't for the owner, such as "Would a simpler approach do?". So the rule is wrong about 1 time in 8.

## Approaches

1. **A Stop hook that looks for a question in the last message. Picked.** It is quick, free and the same every time. A wrong hit costs the session one extra step.
2. **A Stop hook that asks a small model whether the message holds a question for the owner.** More exact, but it runs at the end of each turn in every session, costs usage, and adds seconds to each one.
3. **Only the rule in memory and `CLAUDE.md`.** That is what has failed since 12-21.

## Design

| File                                           | Change                                                                                                                      |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `.claude/hooks/question-prompt.sh`             | New. A quick test in bash, so that most turns never start Node                                                              |
| `.claude/hooks/question-prompt.mjs`            | New. Finds the question and blocks. Exports `findAsk`                                                                       |
| `.claude/hooks/tests/question-prompt.test.mjs` | New. Its tests, with `node:test`                                                                                            |
| `.claude/settings.json`                        | One more `Stop` entry, timeout 30                                                                                           |
| `.claude/README.md`                            | The end-of-turn line under "What opening this repo in Claude Code does", and the counts and commands in "Running the tests" |

`CLAUDE.md` stays as it is: a hook that enforces a rule needs no line there.

**The quick test.** `question-prompt.sh` reads the payload and exits unless it holds a `?`, `wait`, `on hold for`, `need your` or `needs your`, in any case. Otherwise it hands the payload to the `.mjs` on stdin, as `pipe-exit-guard.sh` does.

**What counts as a question** (`findAsk`). Only the payload's `last_assistant_message` is read. These parts are taken out first: fenced and inline code, quoted lines (`>`), text in double quotes, table rows, headings (`#`) and URLs. What is left is split into sentences, and one counts when, in any case:

- it ends in `?`, with any closing `*`, `_` or `)` after it; or
- it says that something waits for the owner: `wait`, `waits` or `waiting` with `on` or `for`, or `on hold for`, and then `you` or `your`; or
- it says `need your` or `needs your` and then `yes`, `no`, `go`, `OK`, `answer`, `approval`, `decision`, `read`, `reply`, `choice` or `pick`.

The last two don't count when nothing waits or the need is only a possibility: "nothing is waiting on you", "no prompt is waiting for you", "it doesn't need your yes", "anything that needs your decision", "unless something needs your decision", "no findings need your decision". A bare "no" in the sentence is not enough to let it go: "still waiting for your yes or no" is a real one.

The reason quotes the last question mark sentence, or else the last sentence of the other two kinds. The prototype that gave the numbers above is the starting point for `findAsk`.

**What doesn't count.** Two kinds of message, by a phrase anywhere in them:

- `APPROVAL NEEDED`: the banner for a subagent's permission prompt. That prompt is already on the owner's screen, and another one can't answer it.
- `waive review`: a request to skip a doc's review. `spec-review-waive.sh` takes the waiver only from a typed prompt, and `spec-review-stop.sh` lets such a turn end once per doc.

**The block.** The hook prints `{"decision":"block","reason":…}`. The reason quotes the sentence and says:

> Your message asks the owner for something in text: "…". They miss questions in text. Ask it with AskUserQuestion now, in plain words that make sense on their own, with your recommendation first. If there is work you can finish in this turn without the answer, do that first. A running agent or build is no reason to leave the question in text. If it isn't a question for the owner, end your turn again as it is.

When `session_crons` holds a one-time wake (`recurring` is `false`), one more sentence follows, with each such wake's schedule:

> You have a wake scheduled (…), and an open prompt would hold it up. If it is due before the owner is likely to answer, leave the question in text for now, and open the prompt right after the wake has run.

A due wake is the only exception the owner has accepted. A recurring one doesn't count: it fires again.

**One block per turn end, and never a loop.** Each block adds a line to `.claude/state/question-prompt.tsv`: the time and the session id. The hook doesn't block a session again within 2 minutes of its last block. So a session that was sent back and ends its turn again is let go.

- A question that is still in text at a later turn end is blocked again. That is meant: until it is in a prompt, the owner can miss it.
- It doesn't use the payload's `stop_hook_active`, because another Stop hook sets that too. A question in the message after such a block would slip by.
- The file is the hook's only memory. If it can't read or write it, it doesn't block, and it says so on stderr. A worktree has no `state` folder, so a session that was started in one isn't checked.
- Claude Code itself ends a turn after 8 blocks in a row.

**It fails open.** A crash, a timeout or a payload it can't read lets the turn end. It always exits 0.

**Where it runs.** In the main session only: a subagent's end is another event (`SubagentStop`). A headless run (`claude -p`) has nobody to answer and no `AskUserQuestion` tool, so the hook does nothing when `CLAUDE_CODE_SESSION_ATTENDED` is `0`. In a probe on 2026-12-31 (Claude Code 2.1.358) a headless run's Stop hook had `0`, and an open VS Code session has `1`. The variable isn't in the docs. If it goes away, a headless run that ends with a question takes one extra step. `CLAUDE_CODE_ENTRYPOINT` is no use here: a headless run started from a session inherits `claude-vscode`.

**What changes for the owner.** An open prompt holds its session until it is answered. A finished background agent waits for its review, a wake the session scheduled for itself doesn't fire, and the session can't send its push notification when a subagent is stuck on a permission prompt.

**What it misses:** a request in other words, such as "that's your call" or "on your go". In the 4 days about 150 messages held such a phrase, and nearly all of them only mentioned a decision already made or still to come.

## Phases

1. **Build it:** the five files in one commit. The tests cover:
   - a question at the end, in the middle, in a list and in bold: blocked, with the question in the reason;
   - a `?` only in a code block, inline code, a quoted line, a quoted phrase, a table row, a heading or a URL: not blocked;
   - blocked: "still waiting for your yes or no", "**Waiting on you, no rush**", "The push waits for your go", "Migration 12 is still on hold for your go", "it needs your yes first";
   - not blocked: each of the six examples above of nothing waiting or a possible need;
   - a message with `APPROVAL NEEDED`, and one with `waive review`: not blocked;
   - a one-time wake in `session_crons`: its schedule is in the reason. A recurring one, or none: no wake sentence;
   - a second stop within 2 minutes: let go. One after 2 minutes, and one of another session: blocked;
   - `stop_hook_active` true with no recent block of its own: blocked;
   - a missing state folder, a state file it can't write, a payload that isn't JSON and one with no message: not blocked, exit 0;
   - a message of 300 KB, with and without a question: the right answer within 5 seconds;
   - a headless run: not blocked;
   - the entry in `settings.json`.

   Then replay the built `findAsk` over the same 4 days. It should give the numbers above, within 5 turns.

2. **Check it live,** once it is on `main` and the main checkout has it. Hooks load again when `settings.json` changes, so this session can test it: end a turn with a made-up question and see the block arrive.
3. **Measure it,** from the follow-up list, after 4 days of sessions, because how sessions react can't be seen sooner. From the transcripts, leaving out the first try of a turn that was sent back:
   - turns that still end with a hit: at most 30 of about 2,500 (146 before, and about 17 of those would stay);
   - blocks for something that wasn't for the owner: under a quarter. Each block is in the transcript with its reason, and so with the sentence. If there are more, tighten the rule.

**To undo:** take the entry out of `settings.json`.

## Questions for the owner

None.
