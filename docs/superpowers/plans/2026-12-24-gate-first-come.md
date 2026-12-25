# Gate first-come order Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a review gate finishes, the gate that has waited longest takes the lock next, and every waiting gate's log says its place in line.

**Architecture:** The holder in `scripts/_lib/gate-lock.mjs` reads one ticket per waiter connection, ranks the tickets by when each waiter first queued, and writes each ranked waiter its place. On release, the first-place waiter listens at once. Every other waiter holds back for `HANDOVER_GRACE_MS`, connecting but never listening. No state passes between holders: each new holder rebuilds the line from the tickets of the waiters that reconnect to it.

**Tech Stack:** Node builtins (`node:net`), Vitest with real pipes and a fake clock.

**Spec:** `docs/superpowers/specs/2026-12-23-gate-first-come-design.md` (option 1, owner-approved 2026-12-23). Its Design numbers are cited below as "Design N".

## Global Constraints

- `gate-lock.mjs` uses Node builtins only: `.githooks/pre-commit` loads `review-gate.mjs` in worktrees with no `node_modules`.
- Only a successful `listen` makes a holder. `acquireGateLock` never resolves without one, and every new failure path is today's race, never a deadlock (Design 7).
- **Constants:**
  - `HANDOVER_GRACE_MS` = 5 000.
  - The protocol version is the holder line's `"queue": 1`.
  - Unchanged: `WAIT_CAP_MS` 120 min, `HOLD_CAP_MS` 75 min, `FALLBACK_MS` 15 s, `RETRY_MS` 250 ms, `PROGRESS_MS` 60 s, `HANDSHAKE_MS` 2 s, `MAX_LINE_LENGTH` 4 096.
- **Wire lines,** one JSON object per line, each ending in `\n`:
  - holder → waiter, first line: `{"pid":<int>,"worktree":<string>,"startedAt":<ms>,"queue":1}`. Key order matters: `pid` stays first, because a test's write spy matches the `{"pid"` prefix.
  - waiter → holder, at most one line, and only to a holder whose line has `queue`: `{"queuedAt":<ms>,"pid":<int>}`.
  - holder → ranked waiter: `{"place":<k>,"of":<n>}`.
- **Log text:**
  - Waiting line: `review-gate: waiting for the gate <holder>; place k of n in line`. The suffix appears only while a place is known.
  - Give-up message: today's message with ` (place k of n in line)` directly after the holder description, only while a place is known.
  - Holder warning: `review-gate: gate lock <shown pipe>: ignored a waiting gate's ticket (<reason>)`. The reason is `not JSON`, `longer than 4096 characters` or `wrong fields`.
- **The ticket:**
  - No age window: any finite `queuedAt` and integer `pid` is valid (Design 3).
  - Order: oldest `queuedAt` first; a tie goes by the order the tickets arrived.
  - `queuedAt` is `Date.now()` when `acquireGateLock` is called. It never changes for that call.
- Nothing a waiter sends can throw in the holder. A throw there would crash the holder and free the lock under its chain.
- `release()` destroys its sockets in today's order (Design 7).
- **Tests:**
  - Real pipes, `uniquePipe()`, and the fake clock as `gate-lock.test.mjs` sets it up (`setTimeout`, `clearTimeout`, `setInterval`, `clearInterval`, `Date`).
  - No new child processes: a raw socket stands in for a gate that dies.
  - Test data is made up.
- **Gates:**
  - `scripts/_lib/gate-lock*` is in the `global` area (`GATE_LIB_PREFIXES` in `gate-plan.mjs`), so every `npm run review` on this branch runs the full plan (about 16–22 min).
  - One gate at a time per session (CLAUDE.md, CPU load).
  - Review tier: Full.

## Review Focus

The spec's test list leaves these five cases open. Each line gets a test in the task named.

1. **A release while waiters are ranked.** Destroying ranked sockets closes them, and each close re-ranks the line. The holder must write no place to a closing socket and must not throw (Task 1).
2. **A ticket split across two writes, and a holder line and a place line in one chunk.** Each end must read whole lines, however the bytes arrive (Task 1 for the ticket, Task 2 for the waiter).
3. **A bad place line** from a holder: not JSON, `place` 0, or `place` above `of`. The waiter ignores it, keeps its last place, and never shows a place it was not validly told (Task 2).
4. **A holder with `queue` that names itself and hangs up, again and again.** The waiter must not spin. The existing anti-spin pause (`lastRetried`) also applies on the hold-back path (Task 2).
5. **The gate summary with the new suffix.** `summarizeReviewLog` still settles a gate whose last waiting line ends `; place 2 of 3 in line`, and its `waited …` note keeps the suffix (Task 2).

---

### Task 1: The holder keeps the line

**Files:**

- Modify: `scripts/_lib/gate-lock.mjs` (`hold()` and the module constants)
- Test: `scripts/_lib/gate-lock.test.mjs`, `scripts/_lib/review-gate.cli.test.mjs`. The CLI file's `'holds the lock for the whole chain, as the worktree it runs in'` pins the holder line with `toEqual`.

**Interfaces:**

- **Produces:**
  - `export const QUEUE_VERSION = 1;`, written as the holder line's `queue` field.
  - `export const MAX_LINE_LENGTH = 4_096;` (today unexported; same value).
  - In the test file, a helper `rawWaiter(pipeName)`. It returns:
    - `{ socket, lines, reach(count), send(text) }`;
    - `lines` is every complete line received, `JSON.parse`d;
    - `reach(count)` resolves once `lines.length >= count`, through `soon`;
    - `send(text)` writes `text` as given;
    - `cleanups` destroys it.
  - Task 2 uses `rawWaiter` as the stand-in for a gate that dies.
- **Consumes:** nothing new.

**The holder's line of waiters (Design 3), in `hold()`:**

- **The line:** an array of `{ socket, queuedAt, seq }`.
  - `seq` is a per-holder counter taken when the ticket is accepted.
  - As built, `sent` was dropped in Task 1's fix round 1: every join or leave moves `of`, so a "skip if unchanged" check could never skip a write.
- **Reading a connection:** buffer `utf8` data until the first `\n`.
  - Past `MAX_LINE_LENGTH` with no `\n`: warn `longer than 4096 characters` and stop reading.
  - After the first line, valid or not, ignore any further data on that connection.
- **Checking a ticket:**
  - `JSON.parse` failing gives `not JSON`.
  - Anything but an object whose `queuedAt` passes `Number.isFinite` and whose `pid` passes `Number.isInteger` gives `wrong fields`. That includes `null`, arrays and JSON's `1e400`.
  - A valid ticket goes in after every entry whose `queuedAt` is less than or equal to its own. That keeps arrival order on a tie.
- **When a ranked connection closes,** take it out of the line.
- **After every change to the line,** write `{"place":i+1,"of":length}` to every entry.
  - Skip a socket that is not `writable` (as built: it is destroyed, or its peer has hung up).
  - Write nothing once `release()` has begun: set a flag before the destroy loop.
  - A write error goes to the socket's existing `error` handler, which logs and drops it.

- [ ] **Step 1: Update the existing test, and write the failing holder-side tests**
  - `'is taken at once on a free name, and a client reads who holds it'`: the holder line `toEqual({ pid: process.pid, worktree: 'wt-A', startedAt: T0, queue: 1 })`.
  - In `review-gate.cli.test.mjs`, `'holds the lock for the whole chain, as the worktree it runs in'`: its `toEqual` gains `queue: QUEUE_VERSION`, imported from `gate-lock.mjs`.
  - `'ranks waiting gates oldest first and tells each its place'`:
    - Raw A sends `{"queuedAt":T0+2*MINUTE,"pid":11}`. Then A has `lines[1]` `{place:1,of:1}`.
    - Raw B sends `{"queuedAt":T0+MINUTE,"pid":12}`. Then B's place line is `{place:1,of:2}`, and A gets `{place:2,of:2}`.
  - `'moves the line up when a ranked waiter goes'`: three raw tickets at T0+1, +2 and +3 min. Destroy the first. The second's last line is `{place:1,of:2}`, the third's is `{place:2,of:2}`.
  - `'ranks a tie in the order the tickets came'`: two raw tickets with the same `queuedAt`, sent one after the other, give `{place:1,of:2}` and `{place:2,of:2}` in send order.
  - `'never ranks a connection that sends no ticket'`:
    - A raw client reads the holder line and stays silent. Then raw B sends a ticket and gets `{place:1,of:1}`.
    - Closing the silent client sends B no new line (B's `lines` length is unchanged after two `turn()`s).
  - `it.each` `'ignores a bad ticket with one warning and keeps holding: %s'`:
    - Cases: `'not json\n'` → `not JSON`; `'x'.repeat(MAX_LINE_LENGTH + 1)` → `longer than 4096 characters`; `'{"queuedAt":"soon","pid":1}\n'`, `'{"queuedAt":1,"pid":1.5}\n'`, `'null\n'`, `'[1]\n'` → `wrong fields`.
    - Assert `console.warn` was called exactly once with a string containing `ignored a waiting gate's ticket (<reason>)`.
    - Assert a later valid raw ticket gets `{place:1,of:1}`, and `readHolderLine` still answers.
  - `'reads one ticket per connection'`: a raw client sends two valid tickets in one write. A second raw waiter's ticket then gets `{place:2,of:2}`, not 3.
  - `'reads a ticket that arrives in two writes'` (Review Focus 2): send `'{"queuedAt":'`, `turn()`, then the rest. It is ranked `{place:1,of:1}`.
  - `'logs and drops a failed place write, and keeps serving'`:
    - Spy `net.Socket.prototype.write` as `'survives a waiter that dies mid-handshake'` does, but fail the first write that starts with `{"place"` with an `EPIPE` destroy.
    - Assert a warning containing `EPIPE`.
    - Assert a next raw waiter is still ranked.
  - `'writes no place to the waiters it is closing at release'` (Review Focus 1):
    - Two ranked raw waiters, with `write` spied (pass-through).
    - `release(holder)`.
    - Assert no `{"place"` write after `release` was called, and the release resolves.
- [ ] **Step 2: Run them and see them fail**
  - Run: `npm run test:scripts -- scripts/_lib/gate-lock.test.mjs`
  - Expected: the new tests and the updated holder-line test FAIL. Every other test passes.
- [ ] **Step 3: Implement the line in `hold(server, pipeName, holder)`** as described above.
  - Add `QUEUE_VERSION` to the holder line after `startedAt`.
  - Export `MAX_LINE_LENGTH`.
  - Update the file header and `hold()`'s doc comment to say the holder keeps a line, and cite the spec.
- [ ] **Step 4: Run both test files.**
  - Run: `npm run test:scripts -- scripts/_lib/gate-lock.test.mjs scripts/_lib/review-gate.cli.test.mjs`
  - Expected: PASS, all tests.
- [ ] **Step 5: Gate and commit.**
  - Run `npm run review` from PowerShell at `F:\` (expect `plan full`).
  - Commit `scripts/_lib/gate-lock.mjs`, `scripts/_lib/gate-lock.test.mjs` and `scripts/_lib/review-gate.cli.test.mjs` as `feat(gate): Let the gate lock's holder rank waiting gates by when they queued`.

### Task 2: The waiter takes its turn

**Files:**

- Modify: `scripts/_lib/gate-lock.mjs` (`acquireGateLock`, `parseHolder`, `GateWait`)
- Test: `scripts/_lib/gate-lock.test.mjs`, `scripts/_lib/review-gate.cli.test.mjs`, `scripts/_lib/review-summary.test.mjs`

**Interfaces:**

- **Consumes:**
  - Task 1's `QUEUE_VERSION` and `MAX_LINE_LENGTH`.
  - The wire lines in Global Constraints.
  - The `rawWaiter` test helper.
- **Produces:**
  - `export const HANDOVER_GRACE_MS = 5_000;`
  - `GateWait` gains `place: { k: number, n: number } | null`.
  - `GateHolder` keeps its three fields, so `onWait`'s `holder` is unchanged: report `queue` beside it, not inside it. For example, `parseHolder` returns `{ holder, queue: boolean } | null`.

**The waiter's state (Design 2, 4, 5, 6, 9),** event by event, because the code paths cross.

- **Per connection,** keep the holder that connection's line named (`lineHolder`, null until it arrives) and whether that line had `queue`. Do not set the shared `known` from the line until the line is shown: `announce`'s dedupe, and `lastRetried` in `gone`, compare against `known`.
- **A connection's first waiting line prints when it says something new:** a holder or a place that differs from the last line printed. `announce` dedupes on holder and place together, never on holder alone, so a held line that brings a new place always prints. A reconnect at an unchanged holder and place prints nothing, and its progress lines keep their minute. (As built, Task 2: the earlier wording, "always prints", would print four lines a second for a holder that names itself and hangs up, and break the existing 'does not spin on a holder that names itself and hangs up, again and again'.)
- **`acquireGateLock` is called:** `queuedAt = Date.now()`, kept for this call.
- **A holder line arrives in time** (before `HANDSHAKE_MS`):
  - Set `lineHolder`, `handshaken` and `phase` idle, as today, and clear the go-ahead.
  - With `queue`: write the ticket and hold this connection's first waiting line.
  - Without `queue`: announce at once, with no suffix.
- **A holder line arrives late** (after `HANDSHAKE_MS` printed the unknown-holder line):
  - Announce the holder at once, as today's late path does.
  - With `queue`: also write the ticket. The place, when it comes, prints a further line.
- **A place line arrives** (`k` and `n` integers, `1 ≤ k ≤ n`):
  - Before this connection's first waiting line: set the place, clear the handshake timer, and announce `lineHolder`.
  - After it: if `{k, n}` differs from the current place, set it, print, and restart the `PROGRESS_MS` interval.
  - Any other line after the holder line is ignored.
- **`HANDSHAKE_MS` runs out with no place:** announce `lineHolder` if its line arrived, otherwise "held by an unknown holder". Today's `finish(null)` always said unknown.
- **The connection closes after its holder was known:**
  - Drop the place, and hold the progress lines: nothing prints until the next connection's first line. (As built, final-review fix wave `5184db846`: the interval is held, not cleared. A line that falls due during the hold prints at a reconnect to the same holder, and a new holder's line drops it, so a holder that names itself and hangs up again and again still gets a line a minute.)
  - Go-ahead if the place was `k === 1`, the holder line had no `queue`, or no line came. Otherwise hold back: start `HANDOVER_GRACE_MS` from now.
  - Then today's `lastRetried` pause decides between `retrySoon()` and at once.
- **`tryListen` runs during a hold-back** (any caller): connect instead of listening. The fallback tick lands here too, so it never listens during a hold-back.
- **A refused connect:** `retrySoon()` as today, so the next attempt comes `RETRY_MS` later. During a hold-back that attempt connects. With the go-ahead it listens, so a failed first `listen` is retried as a `listen`.
  - During a hold-back a refusal is expected (nobody holds the name yet), so it does not count toward `REFUSALS_BEFORE_ANNOUNCING`. Otherwise it would print the holder that just left.
  - A connection that opens starts the count again. With the go-ahead, the line that `REFUSALS_BEFORE_ANNOUNCING` refusals print names an unknown holder, never the one that left. (As built, Task 2 and its fix round 1: places drop at every close, so a count carried across handovers, or `announce(known)`, would print the departed holder.)
- **A connection opens during a hold-back:** end the hold-back (clear its timer), and wait on that connection as usual.
  - If that connection reaches the departing holder and closes with no line, the waiter gets the go-ahead and races. That is today's race, the accepted fallback (spec Design 5).
- **The grace runs out with no connection opened:** end the hold-back, and `tryListen` if idle. The waiters left race, as today.
- **The wait cap fires:** today's message with ` (place k of n in line)` after the holder, if a place is known.

- `printWait` appends `; place ${k} of ${n} in line` while a place is known, and passes `place` in the `GateWait`.
- `teardown` clears the hold-back timer.
- The `data` handler reads every line, not only the first. Each line is bounded by `MAX_LINE_LENGTH`: past it with no `\n`, stop reading that connection and drop the place, as a bad holder line is handled today.

- [ ] **Step 1: Update the existing tests, and write the failing waiter-side tests.** Every real waiter's ticket uses the fake `Date`. Set it with `vi.setSystemTime` between `acquire` calls, which moves `Date` without firing timers.
  - **Update:**
    - `'tells a queued gate who holds the lock at once, then every minute'`: each exact line ends `; place 1 of 1 in line`, and `wait.calls[0].place` `toEqual({ k: 1, n: 1 })`.
    - `'lets exactly one of three waiters take each release'`: ranked waiters now print again on every place change. So read `before` only once every waiter left has a last line whose `of` equals the number left and names the current holder. Without that, a late place update to the old holder satisfies `reach(before + 1)`.
    - In `review-gate.cli.test.mjs`, `'waits for a holder in another worktree…'`: its whole-line regex allows an optional `(?:; place \d+ of \d+ in line)?` before `\n`.
  - **Order (spec Tests):**
    - Real waiters B, C and D queued at T0+1, +2 and +3 min, all ranked (each `reach(1)` line has a place).
    - After each release, the oldest left takes the lock (through `handover`), until none are left.
    - Before each release after the first, wait until every waiter left has printed a line that names the new holder, with `of` equal to the number left. Otherwise a waiter still held back from the last release races when its grace ends.
  - **Places:**
    - A raw waiter with `queuedAt` T0 is first. Start real B and await its first line, then start real C.
    - B's first line ends `place 2 of 2`, and C's ends `place 3 of 3`.
    - B then prints `place 2 of 3` (await it).
    - Destroy the raw socket: B prints `place 1 of 2` and C prints `place 2 of 2`.
  - **Moving down:**
    - B is ranked `1 of 1`.
    - A raw waiter's older ticket joins, and B prints `place 2 of 2`.
    - The holder releases, and B does not `listen` within `HANDOVER_GRACE_MS - RETRY_MS` of fake time. Spy `net.Server.prototype.listen` and record `Date.now()` per call.
  - **First place gone at the release:**
    - A raw first place, then real B and C. Release.
    - No `listen` call has a time below release time + `HANDOVER_GRACE_MS`.
    - During the grace, B and C print no waiting line, even with `PROGRESS_MS` reached during it (move the fake clock so a progress tick falls inside the grace). No line names the holder that left (review finding 6).
    - Then exactly one of B and C takes the lock.
  - **A hold inside the grace:**
    - Real A, B and C at T0+1, +2 and +3 min. The holder releases, and A takes the lock.
    - B and C reconnect to A and are ranked (B prints `place 1 of 2`).
    - A releases before `HANDOVER_GRACE_MS` of fake time has passed since the first release. B takes the lock next, not C.
  - **The go-ahead survives a failed listen:**
    - Make `net.Server.prototype.listen` emit `EADDRINUSE` once, on the first call after the release, then pass through.
    - The first-place waiter takes the lock with a `listen`, before `HANDOVER_GRACE_MS` has passed on the clock.
  - **A slow holder line:**
    - Real B is ranked `2 of 2` behind a raw first place. Release.
    - The test then starts `fakeHolder` on the pipe, which writes nothing on connect.
    - After B's connect, the hold-back has ended: no `listen` call even past `HANDOVER_GRACE_MS`.
    - Advance `HANDSHAKE_MS`: B prints the unknown-holder line.
    - The fake holder then writes a `queue` line, and its socket receives B's ticket, `{queuedAt: <B's>, pid: process.pid}`.
    - That late line prints at once, naming the fake holder with no suffix. A `{"place":1,"of":1}` written after it prints one more line, ending `place 1 of 1 in line` (review finding 7).
  - **First line timing:**
    - (a) A `fakeHolder` that writes today's line with no `queue`: B prints at once, with no suffix and `place: null`, and the fake holder's socket gets no data.
    - (b) A `fakeHolder` that writes a `queue` line and no place: no line before `HANDSHAKE_MS`. At `HANDSHAKE_MS`, the line names the fake holder (`in fake-wt (pid …`), not "an unknown holder".
  - **A holder without `queue`:** `fakeHolder` with today's line. `holder.close()`, and B takes the lock through `handover` with less than `HANDOVER_GRACE_MS` of fake time gone.
  - **The fallback tick during a hold-back:**
    - Release when the fallback tick is 1 s away (move the fake clock first), with a raw first place.
    - Advance 1 s: no `listen` call.
    - Advance to the grace's end: a `listen`.
  - **The wait cap:** B waiting at `place 1 of 1` rejects at `WAIT_CAP_MS` with a message containing `(place 1 of 1 in line)` after the holder description.
  - **Review Focus 2:**
    - A `fakeHolder` writes the `queue` line and `{"place":1,"of":1}` in one `write`: B's first line has `place 1 of 1`.
    - A place line split in two writes is read whole.
  - **Review Focus 3:** after a valid `{"place":2,"of":3}`, the lines `not json`, `{"place":0,"of":1}` and `{"place":4,"of":3}` each leave B's place at `{k:2,n:3}` and print nothing.
  - **Review Focus 4:**
    - A `fakeHolder` that writes a `queue` line and destroys each socket, again and again.
    - The connects stay at most one per `RETRY_MS` of fake time, as the existing `'does not spin on a holder that names itself and hangs up, again and again'` checks for a holder without `queue`.
  - **Review Focus 5:** in `review-summary.test.mjs`, a gate log whose last waiting line is `review-gate: waiting for the gate in F:/work/repo-b (pid 7312, running 0 min); place 2 of 3 in line`, followed by a run that passed. The gate settles `pass`, with the note `waited for the gate in F:/work/repo-b (pid 7312, running 0 min); place 2 of 3 in line`.
- [ ] **Step 2: Run them and see them fail**
  - Run `npm run test:scripts -- scripts/_lib/gate-lock.test.mjs scripts/_lib/review-summary.test.mjs`.
  - Expected: the new and updated `gate-lock` tests FAIL, except the pins below.
  - These may already pass against today's code; they pin behavior the change must keep:
    - Review Focus 4: today's waiter ignores `queue`, and still connects at most once per `RETRY_MS`.
    - "A holder without `queue`": today's code passes it, apart from its `place: null` check.
    - The `review-summary` case: `settleGate` only strips the prefix.
- [ ] **Step 3: Implement the waiter's state** in `acquireGateLock`, as the event list above says.
  - Update the doc comments for `acquireGateLock`'s states, `GateWait`, and the hold-back.
- [ ] **Step 4: Run the gate-lock, review-gate CLI and review-summary test files.** Expected: PASS.
  - These must also pass unchanged, because each waiter is ranked before it prints its first line:
    - `'opens one connection to a holder and never a second…'`
    - `'stops every timer and connection when it wins…'`
    - `'hands the lock over when the holder process is killed'`
    - the CLI tests in `review-gate.cli.test.mjs` and `review-gate.plan.cli.test.mjs` that kill the holder after the first waiting line
    - `sync-deps.test.mjs`
  - If another existing test has to change, say why in the commit message.
- [ ] **Step 5: Gate and commit.**
  - Run `npm run review` from PowerShell at `F:\`.
  - Commit the four files as `feat(gate): Give the gate lock to the gate that queued first`.

### Task 3: Say the gates take turns in order

**Files** (all docs, over the soft 5-file limit, owner 12-02):

- `.claude/agents/implementer.md` (the "Long commands" gate-poll bullet)
- `.claude/agents/db-migration-specialist.md` (step 7's gate-wait sub-bullet)
- `.claude/agents/build-error-resolver.md` ("Step 4 — Verify clean", the gate-wait paragraph)
- `scripts/README.md` (the `review-gate.mjs` entry): "one gate runs at a time, in the order they queued"
- `CLAUDE.md` ("Commit gate", the one-gate bullet): "One gate runs at a time across every worktree and session, in the order they queued, so yours may wait its turn." The rest of that bullet stays.
- `docs/superpowers/specs/gate-lock-2026-11-21.md`, decision 3 ("Fairness"): add a pointer to the first-come spec.
- `docs/superpowers/specs/2026-12-23-gate-small-lane-design.md`: a status line saying its lane pipe gets this order through `acquireGateLock`, and its `holdCapMin` joins `queue` in the holder line.

**What each of the three agent files says:**

- The waiting line ends `; place k of n in line` once the holder has ranked the gate.
- Stopping a waiting gate loses its place: started again, it queues at the back. So don't stop and restart a queued gate.

- [ ] **Step 1: Make the seven edits.** Use Edit, never Write: the spec gate counts a Write as a new doc.
- [ ] **Step 2: Gate and commit.**
  - `scripts/README.md` is `guarded` and the branch plans `full`, so run `npm run review` once.
  - Commit the seven files as `docs(gate): Say review gates take their turn in the order they queued`.

## Landing (controller)

1. **Final whole-branch review,** on Opus (`code-reviewer`), and its single fix wave.
2. **The spec's "As built":** add it with Edit, in its own docs commit. Record the commits, the gate times, and any existing test that changed.
3. **Re-gate** if the fix wave or main's shared config changed anything. Then the disjoint check, and push with `git push origin HEAD:main`.
   - The push changes only `scripts/`, `.claude/`, `docs/` and `*.md`, so Vercel skips it and no Railway service watches it.
   - No push window applies (spec Rollout).
4. **Tell the peer sessions to merge `main`** (spec Rollout), with `ListAgents` and `SendMessage`. One line each: why, and that a gate queued before the merge still races.
5. **The first evening with a queue:** read two waiting gates' logs side by side. Check that each shows `place k of n` and that they took the lock in ticket order, then record the result in the spec.

## Review status

**Review 1** (spec-reviewer, opus, 2026-12-24 21:52 CT): revise, no blockers, 8 findings, all for the author, settled here. It found no case where two gates hold at once, or where the lock sits idle longer than `HANDOVER_GRACE_MS`.

- **Task 1 couldn't pass its own gate:** `review-gate.cli.test.mjs` pins the holder line with `toEqual`. That file is now in Task 1, and in the spec's list.
- **"Places" asserted a racy first line:** B's first line is `2 of 2`, and its later one `2 of 3`.
- **"Order" and `'lets exactly one of three…'`:** each now waits for the line to be re-ranked by the new holder before it releases or reads `before`.
- **The waiter's state:**
  - The per-connection holder and "a connection's first line always prints" are spelled out, so `announce`'s dedupe can't swallow the held line.
  - The progress interval stops at a close, and a refusal during a hold-back doesn't count, so no line names a holder that has left. "First place gone" tests this.
  - The late `queue` line prints at once, and "A slow holder line" tests it.
- **Step 2 names the pins** that already pass against today's code.
- **Left as accepted:** a held-back waiter that connects into a departing holder's pipe gets the go-ahead and races. That is today's race, the spec's fallback (Design 5). The reviewer's probe on real pipes (idle box, 5 runs) never saw it.

No second review: the fixes settle details inside the spec's design without changing it.
