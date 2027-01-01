# Ask the owner in a prompt, not in text

**Goal:** a session that ends its turn with a question for the owner in plain text is sent back to ask it with the `AskUserQuestion` prompt.

**Status:** approved by the owner on 2026-12-31 ("Yes, build the check"). Live since 2027-01-01 00:53 CT (`bcc5121a1`). Phase 2 passed at 00:54: a made-up question at the end of a turn was sent back with the reason below. Phase 3, the measurement, is in the follow-up list for 2027-01-03.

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
| `.claude/hooks/question-prompt.mjs`            | New. Finds the questions and blocks. Exports `findAsks`                                                                     |
| `.claude/hooks/tests/question-prompt.test.mjs` | New. Its tests, with `node:test`                                                                                            |
| `.claude/settings.json`                        | One more `Stop` entry, timeout 30                                                                                           |
| `.claude/README.md`                            | The end-of-turn line under "What opening this repo in Claude Code does", and the counts and commands in "Running the tests" |

`CLAUDE.md` stays as it is: a hook that enforces a rule needs no line there.

**The quick test.** `question-prompt.sh` reads the payload and exits unless it holds a `?`, `wait`, `on hold for`, `need your` or `needs your`, in any case. Otherwise it hands the payload to the `.mjs` on stdin, as `pipe-exit-guard.sh` does.

**What counts as a question** (`findAsks`). Only the payload's `last_assistant_message` is read. These parts are taken out first: fenced and inline code, quoted lines (`>`), text in double quotes, table rows, headings (`#`) and URLs. What is left is split into sentences, and one counts when, in any case:

- it ends in `?` (also `??` or `?!`), with any closing `*`, `_` or `)` after it. A `?` right after a link counts as the sentence's own, so `Read https://example.com/is-it-done? for the details.` is a hit: that is the price of catching `Should I merge https://example.com/pull/1?`. A lone `(?)` doesn't count; or
- it says that something waits for the owner: `wait`, `waits` or `waiting` with `on` or `for`, or `on hold for`, and then `you` or `your`; or
- it says `need your` or `needs your` and then `yes`, `no`, `go`, `OK`, `answer`, `approval`, `decision`, `read`, `reply`, `choice` or `pick`.

The last two don't count when nothing waits or the need is only a possibility: "nothing is waiting on you", "it doesn't need your yes", "anything that needs your decision", "if it needs your decision, I will ask". That is judged one clause at a time, so "nothing is waiting on you for the build, but the migration needs your approval" still counts.

Use this code as it is. Replayed on 2027-01-01, after the code reviews had changed it, it gives exactly the numbers above. About 40 odd messages of 300 KB took it half a second each at most. It returns each sentence as it was written, code and links included, so that "delete `old.sql`?" and "delete `live.sql`?" aren't taken for the same question.

````js
const WAITS = /\b(?:wait(?:s|ing)? (?:on|for)|on hold for) your?\b/i;
const NEEDS =
  /\bneeds? your (?:yes|no|go|ok|okay|answers?|approval|decisions?|read|reply|choice|pick)\b/i;
// Nothing waits, or the need is only a possibility. Tested on one clause.
const NOT_NOW =
  /^\W*(?:if|once|when|until)\b|\b(?:nothing|nobody|none|neither)\b|\bno (?:\w+ ){1,2}(?:(?:is|are) )?(?:wait|need)|(?:n['’]t|\bnot|\bwithout) (?:\w+ )?(?:wait|need)|\b(?:something|anything|whatever|any|findings?|ones?|points?|questions?) (?:that )?needs? your\b|\b(?:was|were) waiting\b/i;
// Both somewhere in the message: what asks_for in spec-review-stop.sh takes for a waiver request.
const WAIVER = [/waive review/i, /(?:specs|plans)[\\/]+\w/i];

/** The sentences of `message` that ask the owner for something, in order. */
export function findAsks(message) {
  if (message.includes('APPROVAL NEEDED')) return [];
  if (WAIVER.every((part) => part.test(message))) return [];
  // Code, quoted text and links can't ask. Each is a number between two NULs until the end.
  const taken = [];
  const take = (text) => `\0${taken.push(text) - 1}\0`;
  const putBack = (text) =>
    text.replace(/\0(\d+)\0/g, (_mark, n) => putBack(taken[n]));
  return message
    .replaceAll('\0', '')
    .replace(/```[\s\S]*?(?:```|$)/g, take)
    .replace(/`[^`\n]*`/g, take)
    .replace(/^[ \t]*(?:>|\||#+ ).*$/gm, '')
    .replace(/"[^"\n]{0,400}"|“[^”\n]{0,400}”/g, take)
    .replace(/https?:\/\/\S*[^\s?!.,;:)*_]/g, take)
    .split(/\n+|(?<=[.!?:][*_)]{0,9})\s+/)
    .map((sentence) => sentence.trim())
    .filter(
      (sentence) =>
        /[^\s?!(]!*\?[?!]*[*_)]*$/.test(sentence) ||
        sentence
          .split(/[,;:]\s|\s(?:but|and|so|because)\s/i)
          .some(
            (part) =>
              (WAITS.test(part) || NEEDS.test(part)) && !NOT_NOW.test(part),
          ),
    )
    .map((sentence) => putBack(sentence));
}
````

**What doesn't count.** Two kinds of message are let go whole, so another question in one slips by:

- One that holds `APPROVAL NEEDED`, the banner for a subagent's permission prompt. That prompt is already on the owner's screen, and another one can't answer it. In the 4 days 49 messages had the banner, and every question in them was about the approval itself.
- One that asks for a review waiver: it holds `waive review`, in any case, and names something under `specs/` or `plans/` anywhere, with either slash. That is the test `asks_for` in `spec-review-stop.sh` makes, except that `asks_for` looks for one doc's name. `spec-review-waive.sh` takes the waiver only from a typed prompt. `spec-review-stop.sh` lets such a turn end only once per doc, and it runs beside this hook: a block here would use that up, and the next stop would demand the review that the owner was asked to skip. The words without a path don't count.

**The block.** The hook prints `{"decision":"block","reason":…}`. The reason quotes each sentence found, up to 5, and says:

> Your message asks the owner for something in text: "…", "…". They miss questions in text. Ask each one with AskUserQuestion now, in plain words that make sense on their own, with your recommendation first. If there is work you can finish in this turn without the answer, do that first. A running agent or build is no reason to leave a question in text. If a sentence isn't a question for the owner, or they have already answered it or put it off in a prompt, don't ask it again: leave it as it is and end your turn.

When `session_crons` holds a one-time wake (`recurring` is `false`), one more sentence follows, with each such wake's schedule:

> You have a wake scheduled (…), and an open prompt would hold it up. If it is due before the owner is likely to answer, leave the question in text for now, and open the prompt right after the wake has run.

A due wake is the only exception the owner has accepted. A recurring one doesn't count: it fires again.

**A sentence is sent back once per turn, and never in a loop.** The payload's `prompt_id` names the turn. In a probe on 2026-12-31 (Claude Code 2.1.358) it stayed the same through a chain of blocks, and every new turn has its own, one started by a notification included. Each block adds a line to `.claude/state/question-prompt.tsv`: the time, the session id, the `prompt_id` and a hash of each sentence it quoted (a sixth one is new at the next stop). The line break goes before each line, not after it, so that a line cut off by a crash or an edit can't swallow the next one. At the next stop with the same session id and `prompt_id`:

- When every sentence found was already sent back, the turn ends. So a session can keep a sentence that wasn't for the owner, however long it worked in between.
- A new sentence is blocked, and the reason quotes only the new ones.
- After 2 blocks the turn ends, whatever the message holds.

A payload without a `prompt_id` is never blocked, because the hook couldn't tell a retry from a new turn.

- A question that is still in text at the end of a later turn is blocked again. That is meant: until it is in a prompt, the owner can miss it.
- The hook doesn't use the payload's `stop_hook_active`, because another Stop hook sets that too. A question in the message after such a block would slip by.
- The file is the hook's only memory. A missing file counts as empty, and the first block creates it. If the file can't be read or written for another reason, the hook doesn't block, and it says so on stderr. It never creates the `state` folder. A worktree has none, so a session that was started in one isn't checked.
- Claude Code's own limit of 8 blocks in a row is no backstop: by its docs, the count starts again at each tool call. The limit of 2 is what holds.

**It fails open.** A crash, a timeout or a payload it can't read lets the turn end. It always exits 0.

**Where it runs.** In the main session only: a subagent's end is another event (`SubagentStop`). A headless run (`claude -p`) has nobody to answer and no `AskUserQuestion` tool, so the hook does nothing when `CLAUDE_CODE_SESSION_ATTENDED` is `0`. In a probe on 2026-12-31 (Claude Code 2.1.358) a headless run's Stop hook had `0`, and an open VS Code session has `1`. The variable isn't in the docs. If it goes away, a headless run that ends with a question takes one extra step. `CLAUDE_CODE_ENTRYPOINT` is no use here: a headless run started from a session inherits `claude-vscode`.

**What changes for the owner.** An open prompt holds its session until it is answered. A finished background agent waits for its review, a wake the session scheduled for itself doesn't fire, and the session can't send its push notification when a subagent is stuck on a permission prompt.

**What it misses:** a request in other words, such as "that's your call" or "on your go". In the 4 days about 150 messages held such a phrase, and nearly all of them only mentioned a decision already made or still to come.

## Phases

1. **Build it:** the five files in one commit. The tests cover:
   - a question at the end, in the middle, in a list and in bold: blocked, with the question in the reason;
   - a `?` only in a code block, inline code, a quoted line, a quoted phrase, a table row, a heading, the middle of a URL or a lone `(?)`: not blocked;
   - blocked: "still waiting for your yes or no", "**Waiting on you, no rush**", "The push waits for your go", "Migration 12 is still on hold for your go", "it needs your yes first";
   - blocked, because only one clause is excluded: "Nothing is waiting on you for the build, but the migration needs your approval.", "The tests don't need a rerun, and the push needs your yes.", "The migration is still waiting for you, and nothing about it has changed.", "I left it, because that needs your approval and it is late.";
   - not blocked: "Nothing is waiting on you.", "No prompt is waiting for you.", "It doesn't need your yes.", "I will bring you anything that needs your decision.", "I will write then, unless something needs your decision.", "No findings need your decision so far.", "If it needs your decision, I will ask.", "Once it needs your approval, I will open a prompt.";
   - blocked: "Should the floor be 50%?", "Should I keep the [draft]?", "Should I merge https://example.com/pull/1?", "Is it the café?", "Push it now?!", "Lint, types, etc.?", and a question before a CRLF line end;
   - a message with `APPROVAL NEEDED`: not blocked;
   - "Should we skip the review? It is a one-line change. If so, type `waive review specs/a.md`." and "To skip the review, type `waive review specs/a.md`. Separately, should I push it tonight?": not blocked. The same with the words and the path in two code spans, and with a path in backslashes: not blocked. "You don't need to waive review. Should I push the approved changes now?": blocked;
   - two questions in one message: both are in the reason, as they were written. So is one with a code fence inside it, and one that holds `⟦0⟧` itself;
   - a log whose last line was cut off: the next block is found again at the stop after it;
   - "Should I delete `old.sql`?", and then "Should I delete `live.sql`?" under the same `prompt_id`: both blocked;
   - six questions in one message: five in the reason, and the sixth blocked at the next stop;
   - a one-time wake in `session_crons`: its schedule is in the reason. A recurring one, or none: no wake sentence;
   - the same sentence again under the same `prompt_id`, an hour after the block: let go. A new sentence under that `prompt_id`: blocked, with only the new one in the reason. A third stop under it with yet another sentence: let go;
   - the same sentence under a new `prompt_id`, and under another session id: blocked;
   - `stop_hook_active` true with no earlier block of its own: blocked;
   - no state file yet: blocked, and the file is there afterwards;
   - a missing state folder, a state file it can't write, a payload that isn't JSON, one with no message and one with no `prompt_id`: not blocked, exit 0;
   - a message of 300 KB, with and without a question, of blank lines, and of `*` beside a letter outside Latin-1: the right answer within 5 seconds;
   - a headless run: not blocked;
   - the entry in `settings.json`.

   Then replay the built `findAsks` over the same 4 days. It should give the numbers above, within 5 turns.

2. **Check it live,** once it is on `main` and the main checkout has it. Hooks load again when `settings.json` changes, so this session can test it: end a turn with a made-up question and see the block arrive.
3. **Measure it,** from the follow-up list, once 1,000 turns have ended with a message (about 2 days), because how sessions react can't be seen sooner. Count from the transcripts, leaving out the first try of a turn that was sent back:
   - turns that still end with a hit: at most 1.2%. It was 5.9%, and about 0.7% would stay, because those aren't for the owner;
   - blocks for something that wasn't for the owner: under a quarter. Each block is in the transcript with its reason, and so with the sentences. If there are more, tighten the rule.

**To undo:** take the entry out of `settings.json`.

## Questions for the owner

None.
