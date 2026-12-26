# Review gates take their turn in the order they queued (2026-12-23)

Status: APPROVED by the owner on 2026-12-23 at 21:17 CT: option 1 (Decisions). It is built after gate-tiers Phase 3 and before the small lane. Plan: `docs/superpowers/plans/2026-12-24-gate-first-come.md` (reviewed 12-24). Built 2026-12-25: see "As built".

## Goal

When a review gate finishes, the gate that has waited longest takes the lock next, and every waiting gate's log says its place in line.

## Why

- **Today the handover is a race.** When the holder releases, every waiter calls `listen` at once and the OS picks one.
  - Owner decision 3 of 11-22 (`gate-lock-2026-11-21.md`) chose that: "No first-come order; … Revisit if a gate loses twice in a row."
- **On 12-23 a gate lost six handovers in a row.** `uw-stream-tier2`'s second gate queued at 16:34 and gave up at 18:34:22 on the 120 min wait cap, without ever holding the lock (the lane spec, `2026-12-23-gate-small-lane-design.md`, "The evening of 12-23").
  - At least three of the six gates that went ahead of it had queued after it.
- **The owner's pick on 12-23:** first-come order in the main lane gets a spec of its own (lane spec, decision 3). The default named there is the lane spec's option 2 "advisory handover", without its shortest-first rule.
- **Order of work (owner, 12-23):** this spec now; then gate-tiers Phase 3 (the `app` tier); then this spec's build; then the small lane.

## What first-come order does and doesn't do

- **It doesn't shorten the average wait.** The same gates do the same work in a different order. With hold times that don't depend on the order, the average wait is the same under any order that never leaves the lock idle (the standard queueing result for one server).
- **It ends starvation.** A gate's wait is bounded by the gates queued ahead of it, so the wait cap no longer cuts off a gate that a later arrival kept passing.
- **It makes the wait predictable.** A log that says "place 3 of 4" tells an agent, and the owner, what to expect.
- What shortens the wait is less work per gate (the `app` tier) or a second slot (the small lane).
  - The lane spec's "How much it helps" note said first-come order would shorten full-gate queues. It cuts only their worst waits, and that note was corrected on 12-23.

## Facts (code read 2026-12-23 at HEAD `2e46aa24b`)

### How a waiter takes over (`scripts/_lib/gate-lock.mjs`)

- **`acquireGateLock`** moves between three states: trying (`listen`), connecting (`connect`, then read one line), and waiting (connected, with the holder named).
  - When the holder's connection closes, the `gone` handler in `connectToHolder` calls `tryListen` at once. The first `listen` to land wins.
  - `FALLBACK_MS` (15 s): an interval that calls `tryListen` whether or not a close came. With a live connection, `tryListen` gets `EADDRINUSE` and goes back to waiting.
  - `RETRY_MS` (250 ms): the pause after a refused connect (`ENOENT`, `ECONNREFUSED`) before `tryListen` again.
  - `WAIT_CAP_MS` (120 min): `onCap` rejects with `review-gate: gave up after waiting 120 min for the gate …`. `main()` in `review-gate.mjs` prints it as `review-gate run failed: gave up after waiting …`.
  - `HANDSHAKE_MS` (2 s): how long a holder gets to send its line.
- **The holder, `hold()`,** writes one JSON line to every connection, `{"pid","worktree","startedAt"}`, and never reads from it.
- **`parseHolder`** reads only `pid`, `worktree` and `startedAt`, and ignores any other field.
- **A waiter reads only the first line.** In `connectToHolder`, the `data` handler returns once `lineSeen` is set, so later lines on the same connection are ignored.
- **The waiting line:** `review-gate: waiting for the gate in <worktree> (pid N, running M min)`, from `printWait`. It prints when the holder is first known or changes, and every `PROGRESS_MS` (60 s).

### Who calls it

- `runPlan` in `scripts/review-gate.mjs` (the gate) and `sync()` in `scripts/sync-deps.mjs` (the `npm ci` after a fast-forward). Both go through `acquireGateLock`, so both would queue in order.
- `npm run review` runs `node scripts/review-gate.mjs run` (`package.json`), so **each worktree runs its own checkout's copy** of `gate-lock.mjs`. A worktree cut before this change ships keeps the old code until it merges `main`.

### What reads the waiting line

- `GATE_WAITING` in `scripts/_lib/review-summary.mjs` matches its start. `settleGate` quotes the last one in its `waited …` note.
- The poll rule in `.claude/agents/implementer.md`, `db-migration-specialist.md` and `build-error-resolver.md`: poll every 3 min "while the log's last line starts with `review-gate: waiting for the gate`".
- `scripts/_lib/sync-deps.test.mjs` matches with `includes`.
- **One test matches the whole line:** `scripts/_lib/review-gate.cli.test.mjs` expects `^review-gate: waiting for the gate in holder-wt \(pid N, running \d+ min\)\n$`. It changes in Phase 1.

### How the lock is tested

- `scripts/_lib/gate-lock.test.mjs` uses real pipes, a fresh pipe name per test (`uniquePipe`), and fake timers and `Date`, but not `setImmediate` or `nextTick`, which the sockets use. Several waiters can run in one process, so they share a pid.
- `scripts/_lib/gate-lock.fixtures.mjs` starts a holder in a child process (`holderArgv`), for tests that kill one.

## Measured (existing gate logs, no new load)

From the gate logs under the Claude temp folders, 12-05 to 12-23 (the lane spec's parser; this pass is `docs/tmp/gate-logs/order.mjs`, local only).

- **Method.**
  - A gate's arrival is its log's creation time.
  - Its lock time is the arrival plus its waiting lines, one a minute plus one per new holder. That is good to a minute or two.
  - Dropped: 28 log files that hold several runs (they span over 200 min).
  - Left: 587 gates, 206 of which waited.
- **Handovers where order mattered:** 46 since 12-05, each taken while at least one other gate was also waiting.
  - In 17 of them (37%), the winner had queued at least 2 min after a gate that was still waiting.
  - In 36 of the 46, there were only two contenders.
- **The race has no stable bias.** Each of the two reviews probed it on 12-23: one holder process and three waiter processes, 6 runs each on an idle box.
  - Review 1, with a raw pipe: the waiter that connected last won 5 times, the middle one once, the first never.
  - Review 2, with the repo's own `gate-lock.mjs`: the first-connected won 4 times, the middle once, the last once.
  - **Six losses in a row need no bias.** Review 2 counted 4, 4, 6, 6, 5 and 4 contenders at the six handovers `uw-stream-tier2`'s gate lost on 12-23. A fair race loses all six about 23% of the time (0.75 × 0.75 × 0.83 × 0.83 × 0.8 × 0.75). With four to six gates queued, starvation is ordinary, not bad luck.
- **Starved gates.** One gave up on the wait cap (12-23, 16:34). One more (`tt-probe`, queued 17:24 on 12-23) waited about 100 min. It was passed by at least four gates that queued after it, at 17:42, 18:03 and two at 18:34.
- **Abandoned waits.** 39 gates waited, then ended with no plan line and no give-up line. Their sessions stopped them, or they were cut off; the logs don't say which. Under first-come order, a stopped gate loses its place (Design 9).
- **What first-come order would have done on 12-23.** At 16:34, ahead of `uw-stream-tier2`'s gate were:
  - `pin-checkpoints-central`, holding until 17:10;
  - `takeit-json-model`'s 1-second gate, queued 16:23;
  - possibly `net-flow-repair`, which held 17:10–17:29:49 (its queue time isn't in the logs).

  So it would have started between 17:10 and about 17:30, a wait of 36–56 min, instead of giving up at 120.

- **A replay in arrival order with the same holds** gives a lower average and a shorter worst wait. Its figures are optimistic, because gates whose logs sit in the dropped multi-run files are missing from it. This spec rests on the handover counts above, not on the replay.

## Options

### 1. The holder keeps the line, and each waiter carries its own ticket (recommended)

- **How it works.** Each waiter sends the holder, over the connection it already opens, a ticket: when it first queued.
  - The holder ranks the tickets and tells each waiter its place.
  - On release, the waiter in first place takes the lock at once. The others hold back for a few seconds, connecting but never listening, so the first one wins.
  - The ticket stays with the waiter, so each new holder rebuilds the line from the tickets of the waiters that connect to it. No state passes from one holder to the next.
- **Safety.** Only `listen` decides who holds, as today. Every failure is today's race: the first-place waiter is gone, a holder dies, or a gate runs the old code. None of them is a deadlock.
- **What it adds to the box:** a few short lines per handover.
- **Size:** medium. `gate-lock.mjs` and its tests, one line in a CLI test, and the docs.

### 2. A head start for gates that have waited long

- **How it works.** No messages. A waiter that has waited 30 min or more takes the lock at once on a release. A younger one holds back for a few seconds, connecting but never listening, as in option 1.
- **What it fixes:** starvation. Once a gate is 30 min in, only another 30-min waiter can beat it.
- **What it doesn't:**
  - There is no place in line to show.
  - Among long waiters it is still a race.
  - Every handover where no long waiter exists pays the hold-back: the lock sits idle for a few seconds.
- **Size:** small. About 20 lines in `gate-lock.mjs`, and its tests.

### 3. Ticket files in the repo's git folder

- **How it works.** Each waiter writes a file named for its queue time. On release, only the oldest live ticket listens.
- **Rejected:**
  - A crashed waiter leaves its file behind. Telling a live ticket from a dead one on Windows needs a pid check plus a process-start-time check, which means starting a process, on every handover.
  - The lock was built with no files, so that nothing can go stale (`gate-lock-2026-11-21.md`).

### Side by side

|                           | 1. Holder keeps the line                         | 2. Head start after 30 min         | 3. Ticket files           |
| ------------------------- | ------------------------------------------------ | ---------------------------------- | ------------------------- |
| Order                     | first come, except a gate arriving mid-handover  | long waiters first, racing         | first come                |
| Place in line shown       | yes                                              | no                                 | yes                       |
| Idle lock per handover    | none (seconds if first place died)               | a few seconds, every time          | none                      |
| Can leave something stale | no                                               | no                                 | yes: files                |
| Old and new code mixed    | old gates beat every new gate behind first place | old gates beat held-back new gates | old gates ignore the line |
| New logic in the lock     | ticket, places, hold-back                        | hold-back                          | files, liveness checks    |

## Recommendation

Option 1. It gives first-come order and a place in line, it adds no idle time to a normal handover, and every way it can fail is today's race. Option 2 is the fallback if the owner wants the smallest change that ends starvation and can do without the place in line.

## Design (Option 1)

1. **The holder says it keeps a line.** The holder's JSON line gains `"queue": 1`, a protocol version.
   - Old waiters ignore it, because `parseHolder` ignores extra fields.
   - The lane spec's `holdCapMin` (its Design 5) joins it later in the same line.
2. **The ticket.** A waiter's `queuedAt` is `Date.now()` when `acquireGateLock` is called. It stays the same across every holder the waiter meets.
   - After a holder's line arrives with `queue: 1`, the waiter writes one line on that connection: `{"queuedAt": <ms>, "pid": <pid>}`.
   - It sends nothing to a holder without `queue`, which can't read it.
3. **The holder's line of waiters (in `hold()`).**
   - It reads at most one line per connection, up to `MAX_LINE_LENGTH`.
   - A valid ticket joins the line. Valid means `queuedAt` is a finite number and `pid` an integer.
   - There is no age window (my call).
     - Tickets come only from this repo's own gates on this machine.
     - A wrong one can only reorder the line, never let two gates hold.
     - A window would turn a clock step (a Windows time sync) into a live waiter that is never ranked. It would do the same to the tests' fake clock against a child process's real one.
   - The order: `queuedAt`, oldest first; on a tie, the order the tickets arrived in.
   - Anything else is ignored with one warning, `review-gate: gate lock …: ignored a waiting gate's ticket (<reason>)`. The connection stays open, unranked.
   - A connection with no ticket (an old waiter, a probe) is never ranked.
   - After every change to the line (a ticket joins, a ranked connection closes), the holder writes `{"place": k, "of": n}` to each ranked waiter whose place or count changed.
   - Nothing a waiter sends can throw in the holder: parsing is guarded like `parseHolder`, and writes go through the socket's existing error handler. A throw there would crash the holder and free the lock under its chain.
4. **The waiter's place.**
   - A waiter keeps the last place it was told, or none. It drops the place whenever its connection closes, so a place from one holder never counts for the next.
   - The waiting line gains `; place k of n in line` while a place is known: `review-gate: waiting for the gate in wt-A (pid 7, running 3 min); place 2 of 3 in line`.
   - **When the first waiting line prints**, whichever comes first:
     - the place arrives;
     - the holder's line arrives without `queue`;
     - `HANDSHAKE_MS` from the connect runs out with no place. The line then has no suffix. It names the holder when the holder's line has arrived, and says "held by an unknown holder" only when it hasn't. Today's timeout path, `finish(null)`, always says unknown, so it changes.
   - After that it prints again whenever the place changes, as well as every `PROGRESS_MS`.
   - For a gate that queues mid-hold, the first line carries the place. After a handover it often doesn't: a held-back waiter reconnects within about 250 ms, but the new holder is still busy in `runPlan`. That is `currentPlan` (git through `spawnSync`), `clearCaches` and a synchronous `rmSync` of `coverage/`, all before `runGate` frees its event loop. On a loaded box that can outlast `HANDSHAKE_MS`.
   - Either way, a waiter that has printed a line with a place is ranked.
   - `GateWait` gains `place: { k, n } | null`.
5. **The handover.** When the holder's connection closes:
   - **The go-ahead.** A waiter gets the go-ahead in three cases:
     - it was in first place;
     - its holder's line had no `queue`;
     - its holder never sent a line.

     It tries `listen` at once, as today.
     - The go-ahead is fixed at the close. It lasts until the waiter takes the lock, or until it connects to a holder that sends a line.
     - So a retry after a failed first `listen` is still a `listen`. That retry path is `EADDRINUSE`, then a refused connect, then `RETRY_MS`.
     - The reviewer's probe found that the name stays taken until the old holder has destroyed every connection. On a loaded box that first `listen` can fail.

   - **Everyone else** holds back for `HANDOVER_GRACE_MS` (5 s) from the close. That means any other waiter of a holder with `queue`: a later place, or a ticket not yet ranked.
     - Every attempt that would `listen` connects instead, `RETRY_MS` apart.
     - A connection that opens ends the hold-back, because someone holds the name. The waiter waits on it as usual.
     - When that holder's line arrives with `queue`, the waiter sends its ticket, even if the line comes after `HANDSHAKE_MS`. A new holder can be slow to speak: `runPlan` runs `git` through `spawnSync` right after it takes the lock.
     - When the grace runs out with no connection opened, the first-place waiter is gone. The waiter tries `listen`, and those left race, as today.
     - The `FALLBACK_MS` tick doesn't `listen` during a hold-back.
   - **A newcomer can still pass the line** (my call: accept it). A gate that has just queued tries `listen` first, as today, because it can't tell a free name from a handover. If that `listen` lands between a release and the first-place waiter's `listen`, or during a hold-back after the first-place waiter died, it takes the lock ahead of the line. Closing that gap would need the newcomer to know a line exists. Only the holder knows that, and at that moment the holder is gone.
   - Why connect during the hold-back, not just sleep: a 2-second `guarded` gate can take the lock and release it inside the grace. Waiters that reconnect at once are ranked by it, so they keep their order at its release as well.
6. **The wait cap is unchanged** (120 min, my call). With first-come order, a gate reaches it only behind about two hours of gates queued ahead of it. The give-up message gains the place, `… (place 2 of 5 in line)`, so the owner can see how deep the line was.
7. **What stays as it is.**
   - Only a successful `listen` makes a holder.
   - The OS frees the name when the holder exits, however it exits.
   - The hold cap, the plan line, `runGate`, and `sync-deps`' main lock.
   - The order in which `release()` destroys its sockets. Review 2 saw the first socket destroyed win most often (5 of 8 and 4 of 6). Destroying the first-place waiter's socket first might then cut how often old waiters and newcomers pass it. Not adopted (my call): the samples are small and disagree with review 1's probe. A builder may adopt it only with a test that shows the gain.
8. **Old and new code side by side** (each worktree runs its own copy until it merges `main`):
   - An old waiter at a new holder sends no ticket, is never ranked, and so gets no place lines. On release it takes `listen` at once, so it can pass the line.
   - **Worse than today for new gates behind first place.** A new waiter in place 2 or later only connects during the hold-back, so it can never beat an old waiter at that handover.
     - Example: new A in place 1, new B in place 2, and three old waiters. Today B's chance at that release is 1 in 5; with this design it is 0.
     - So the mixed period should be short (Rollout).
   - A new waiter at an old holder sees no `queue`, sends nothing, and races, as today.
   - So the order covers new-code gates only, until every active worktree has merged the change. Rollout (below) says how to get there.
9. **A stopped gate loses its place.** Its ticket goes with its process. A gate started again later queues at the back. The agents' gate-poll lines say so (Phase 2).

## Thresholds and constants

- `HANDOVER_GRACE_MS` = 5 000 (my call).
  - Long enough for the first-place waiter's `listen`, plus a few `RETRY_MS` rounds, on a loaded box. The existing `HANDSHAKE_MS` gives a holder 2 s just to send a line.
  - Short enough that a dead first place costs only seconds on a handover that follows minutes of hold.
- Protocol version: `queue: 1`.
- Unchanged: `WAIT_CAP_MS` 120 min, `HOLD_CAP_MS` 75 min, `FALLBACK_MS` 15 s, `RETRY_MS` 250 ms, `PROGRESS_MS` 60 s, `HANDSHAKE_MS` 2 s, `MAX_LINE_LENGTH` 4 096.

## Phases

1. **The order.**
   - `scripts/_lib/gate-lock.mjs`: Design 1–6 and 9.
   - `scripts/_lib/gate-lock.test.mjs`: the tests below.
   - `scripts/_lib/review-gate.cli.test.mjs`: its whole-line match allows the place suffix, and its holder-line `toEqual` gains `queue: 1`.
2. **The docs.** Seven files, all docs, in one commit. That is over the 5-file limit, which is soft (owner, 12-02).
   - `.claude/agents/implementer.md`, `db-migration-specialist.md` and `build-error-resolver.md`: the waiting line shows the place; a stopped gate loses it.
   - `scripts/README.md` (the `review-gate.mjs` entry): "one gate runs at a time, in the order they queued".
   - CLAUDE.md, "Commit gate": "One gate runs at a time across every worktree and session, in the order they queued, so yours may wait its turn."
   - `gate-lock-2026-11-21.md`, decision 3: a pointer to this spec.
   - The lane spec: a status line saying its lane pipe gets this order through `acquireGateLock`, and its `holdCapMin` joins `queue` in the holder line. (Its "How much it helps" sentence about first-come order was already corrected on 12-23.)

## Rollout

- Phase 1 changes only `scripts/`, which Vercel skips and no Railway service watches, so the push window rules don't apply.
- The order takes hold as worktrees merge `main`. A gate in a worktree cut before the push still races, and it beats new-code gates behind first place (Design 8).
- **After the Phase 1 push, tell the peer sessions to merge `main`,** as the gate-lock rollout did (`gate-lock-2026-11-21.md`, Rollout), so the mixed period is short. The owner can overrule this for a worktree they'd rather leave alone.
- **Checked on the first evening with a queue:** a waiting gate's log shows `place k of n`, and gates take the lock in the order of their tickets. Two gates' logs, read side by side, are enough.

## Tests (TDD, Phase 1)

In `gate-lock.test.mjs`, with real pipes and the fake clock as today:

- **Order:** three waiters behind a holder, queued at T0+1, +2 and +3 min (the fake `Date` moved between them). After each release, the oldest one left takes the lock.
- **Places:** three ranked waiters. The first is a raw socket that sends a ticket, standing in for a gate whose process dies; no child process is needed.
  - Each real waiter's first line carries its place.
  - Destroying the raw socket moves the others' places up, and their lines print.
- **Moving down the line:** this happens on most handovers with three or more waiters, because tickets reach a new holder in reconnect order.
  - Waiter B is ranked 1 of 1.
  - A raw socket's older ticket joins, and B is told 2 of 2.
  - The holder releases, and B holds back.
- **First place gone at the release:** the raw first-place socket is destroyed as the holder releases. The others hold back, and no one listens until `HANDOVER_GRACE_MS` has passed on the clock. Then one of them takes the lock.
- **A hold inside the grace:** the first-place waiter takes the lock and releases it within the grace. The held-back waiters connected to it and were ranked, so the oldest of them takes it next.
- **The go-ahead survives a failed `listen`:** with `net.Server.prototype.listen` made to fail once with `EADDRINUSE`, the first-place waiter retries with `listen` after `RETRY_MS` and takes the lock before the grace ends.
- **A slow holder line:** a raw server accepts a held-back waiter's connect and sends a `queue` line only after `HANDSHAKE_MS`. The hold-back ended at the connect, and the late line still gets the ticket.
- **First line timing:** the first waiting line waits for the place. It prints without one when the holder's line lacks `queue`, or when `HANDSHAKE_MS` passes with no place. In the second case, with the `queue` line already in, it names the holder, not "an unknown holder".
- **A holder without `queue`** (a raw server that writes today's line): the new waiter sends no ticket and listens at once on release.
- **A connection with no ticket** (a raw client that reads one line and stays silent): the holder doesn't rank it or crash, and the ranked waiters' places ignore it.
- **Bad tickets:** not JSON, over `MAX_LINE_LENGTH`, or wrong types. Each one is ignored with the warning, and the holder keeps running its chain.
- **A tie:** two tickets with the same `queuedAt` rank in arrival order.
- **The fallback tick during a hold-back** doesn't listen.
- **The wait cap** still fires at 120 min, and its message carries the place.
- **A failed write:** the holder writes a place to a waiter whose socket just failed. The error is logged and dropped, as today.
- **Existing tests that change:**
  - In `gate-lock.test.mjs`: 'is taken at once on a free name…', because the holder line gains `queue: 1`.
  - In `gate-lock.test.mjs`: 'tells a queued gate who holds the lock at once, then every minute', because the exact lines carry `; place 1 of 1 in line`.
  - In `review-gate.cli.test.mjs`: the whole-line regex.
  - In `review-gate.cli.test.mjs`: 'holds the lock for the whole chain, as the worktree it runs in', whose `toEqual` on the holder line gains `queue: 1` (found by the plan's review, 12-24).
- **Existing tests expected to pass unchanged,** because the first waiting line prints only once the waiter is ranked:
  - 'opens one connection to a holder and never a second' still sees one call.
  - 'stops every timer and connection when it wins' releases a first-place waiter.
  - The CLI tests that kill the holder after the first waiting line get an immediate handover, not the 5 s hold-back. Those are 'waits for a holder in another worktree…' and 'clears only after it has the lock' in `review-gate.cli.test.mjs`, and 'plans after it has the lock' and 'seals without the chain…' in `review-gate.plan.cli.test.mjs`.
  - 'hands the lock over when the holder process is killed' crosses from the fake clock to a child's real one. With no age window (Design 3), its waiter is still ranked, and the handover stays immediate.
  - A builder who finds another existing test changing says why in the commit message.
- `sync-deps.test.mjs` matches with `includes`, so it keeps passing.

## Data dependencies

None: no tables, migrations, environment variables or outside services. Node builtins only, as `gate-lock.mjs` requires (`.githooks/pre-commit` loads `review-gate.mjs` in worktrees without `node_modules`).

## Open questions for the owner

1. **Which option?** Default: 1, the holder keeps the line. Option 2, a head start after 30 min of waiting, is the smaller change, with no place in line.

## Decisions (owner, 2026-12-23)

1. **Option 1, the holder keeps the line** (21:17 CT). Rejected: a head start after 30 min (option 2), and ticket files (option 3).
2. **The build order** (about 20:10 CT): this spec; then gate-tiers Phase 3 (the `app` tier); then this build; then the small lane.
3. **Phase 3 goes before the rest of the test-speed work** (about 20:30 CT). The untried experiments (happy-dom, Vitest's module cache, the worker count) wait until after Phase 3.

## Not in scope

- **Priorities of any kind:** shortest plan first, or `sync-deps` first. Shortest-first was rejected on 12-23 as the lane spec's option 2.
- **The small lane:** its own spec, built after this. Its lane pipe gets the order for free, since it goes through `acquireGateLock`.
- **The `app` tier:** gate-tiers Phase 3, built before this.
- **Caps and poll cadence:** the wait cap, the hold cap and the agents' 3-minute poll stay as they are.
- **Keeping a place across a restart.** A gate started again queues at the back.

## As built (2026-12-25)

Built on `feat/gate-first-come`, off `e68fb9989`, by subagent-driven execution of the plan.

- **Commits:**
  - Holder (Phase 1): `1bdf7cc10`, plus fix rounds `9f88d78d3` and `eabee4de8`.
  - Waiter (Phase 1): `6872d0cb4`, plus fix round `070b27cbc` and the final-review fix `5184db846`.
  - Docs (Phase 2): `0bbf7ea1a`.
  - Plan: `de0d397ad`, with its as-built edits `aed69c9c7` and `4c7cc3709`.
- **Where the code goes past this spec's wording:**
  - The holder writes every ranked, still-writable waiter its place after each join or leave. Every change moves `of`, so a skip-if-unchanged check could never skip. A socket whose peer has hung up, but whose `close` hasn't run yet, is skipped, not only a destroyed one.
  - A connection's first waiting line prints when it says something new: a holder or a place that differs from the last line printed. Design 4 never asks for the same line twice. Printing it always would show four lines a second for a holder that names itself and hangs up.
  - An open connection starts the count of refused connects again. With the go-ahead, the line that three refusals print names an unknown holder, never the one that left.
  - A close holds the minute's progress lines rather than stopping them. Nothing prints in a hold-back. A line that falls due during the hold prints at the next reconnect to the same holder, and a new holder's line drops it. So a holder that names itself and hangs up again and again still gets a line a minute, as before this change.
- **Existing tests that changed:** the four this spec's Tests list names, plus one wait the plan added. No other assertion moved.
  - In `gate-lock.test.mjs`: 'is taken at once on a free name…' gains `queue: 1`, and 'tells a queued gate who holds the lock at once, then every minute' gains the place suffix.
  - In `review-gate.cli.test.mjs`: the holder line's `toEqual` gains `queue: 1`, and the whole-line regex allows the place suffix.
  - The plan's addition: 'lets exactly one of three waiters take each release' waits for the line to settle under each new holder before it reads its counts.
- **Gates:**
  - Every code commit passed a full gate (`plan full`, because `gate-lock.mjs` is `global`).
  - App: 913 files, 32,936 tests. Scripts: 10,642 tests at the first commit, 10,679 at the last.
  - No flake, no rerun. Waits behind other sessions' gates ran from 0 to about 28 min.
  - `gate-lock.test.mjs` has 96 tests and takes about 8.7 s on an idle box.
- **Accepted, with the reviews' agreement:**
  - A holder with `queue` that names itself and hangs up before any place arrives leaves the waiter printing nothing. A real gate can't do that.
  - A give-up message during a hold-back names the holder that just left, as before this change. (Changed 12-25 by the small lane's build: it now names an unknown holder and both hold caps.)
  - The handshake timer's `if (!handshaken)` guard has no test that pins it.
  - The ordering tests stop the fake clock short of the grace (`inGrace`). A handover that never comes fails by name at 10 s, rather than letting another gate win out of turn.
- **Checked on the first evening with a queue (12-25, about 18:03 to 18:20 CT), on one gate's log:** one waiting gate's log (the small-lane build's Task 2 gate, a full plan) showed `place 2 of 2 in line` behind `takeit-ci-parity`'s run, then `place 1 of 1 in line` behind `pin-checkpoints-central`'s, then its plan line and the run. So the gate in place 1 took the lock at the release, and ours moved up and ran next: ticket order held with three gates. Caveat: this is one gate's log, not two read side by side as the Rollout asked, so it shows the order from one waiter's side only.

## Review status

**Review 1** (spec-reviewer, opus, 12-23 20:22 CT): revise, no blockers, 8 findings, all for the author, settled here.

- **When the first waiting line prints** (Design 4), and the list of existing tests that change (Tests).
- **No age window on tickets** (Design 3). A window broke cross-process tests between the fake clock and the real one, and it broke a live waiter after a clock step.
- **The go-ahead lasts through a failed first `listen`** (Design 5), and the test for it.
- **The race favors the waiter that connected last** (the reviewer's probe). Review 2's probe contradicted it; see below.
- **The lane spec's "How much it helps" sentence:** corrected.
- **Phase 2 is over the soft 5-file limit:** noted.
- **A slow new holder:** an open connection ends the hold-back, and a late `queue` line still gets the ticket (Design 5, Tests).
- **A newcomer can pass the line mid-handover:** stated, and the side-by-side table no longer says "exactly".

**Review 2** (spec-reviewer, opus, 12-23 20:58 CT): ready, no blockers, 6 findings, all for the author, settled here. It found no case where two gates hold at once, or where the lock sits idle longer than `HANDOVER_GRACE_MS`.

- **The race has no stable bias.** A probe with the repo's own `gate-lock.mjs` found the first-connected waiter winning, not the last. Six losses in a row are ordinary for a fair race with 4–6 waiters (Measured). Design 8's "usually" is gone.
- **Mixed versions hurt new gates behind first place.** Old waiters beat them at every handover, so the side-by-side row, Design 8 and the Rollout now say so. Peer sessions are told to merge `main` after the Phase 1 push, as the gate-lock rollout did.
- **The first line after a handover often has no place,** because the new holder is busy in `runPlan`. When the holder's line is in, that line still names the holder (Design 4, Tests).
- **A test for moving down the line.**
- **Design 8's claim that old waiters get place lines:** deleted. They are never ranked, so they get none.
- **Destroying the first-place socket first:** recorded as a lead, not adopted (Design 7).

No third review: the rule allows two.
