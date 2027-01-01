# Futures-silence alert in uw-stream

**Status:** LIVE. Pushed 2026-12-31 ~23:53 CT (`a993ebe26..fd59d33f3`), Railway deployment
`417ccfea` (SUCCESS, clean boot). The owner chose at ~23:40 CT to push tonight, before
Phase 0, with the uw-stream window override for that one push. CME is shut for New Year's,
so the first watched session opens Sun 01-03 17:00 CT.

- Phase 1 as built: `8c470680f` (the module, the stamp and their tests), `107f1e81a`
  (`main.py`, `_shutdown` step 0, README), `fd59d33f3` (Full review's two minor fixes). The
  Full review (code-reviewer, opus) agreed with all 12 of the implementer's interpretations.
- Still open: Phase 0 (follow-up from 05:00 CT 01-01; a limit rise ships in the Fri–Sun
  break), the verify-after (follow-up from Mon 01-04 08:00 CT), and Open question 2.
- APPROVED by the owner 2026-12-31 ~22:25 CT, with Open question 1 = reconnect and Open
  question 2 = the owner presses "Send Test Notification".
- History: the owner asked for it at ~20:30 CT (AskUserQuestion "Build it": a short spec
  first, then code, tests and review, shipped in a futures break).
  - It was drafted at ~21:10 CT. Reviews 1 (21:09 CT), 2 (21:29 CT) and 3 (21:47 CT), all by
    spec-reviewer, came back revise, and every `author` finding is settled.
  - Astra, the second reader, then found six real problems. They were fixed at ~22:15 CT and
    not reviewed again, since three reviews is the rule's limit.
  - Every change is listed under "Review log".

**Goal:** email the owner when uw-stream stops getting futures trades for one of the six roots
(ES, NQ, RTY, ZN, CL, GC) for longer than that root's normal quiet, while the CME session is
open.

## Why

uw-stream is the only live source of futures bars (CLAUDE.md, Architecture). Today a socket
that stays connected but stops carrying futures trades is caught late or never:

- `isFeedStale` in `api/cron/fetch-futures-snapshot.ts` is the only check on futures data. It
  checks ES and NQ only, and only while `isMarketOpen()` (the NYSE cash session). Its email
  needs three failed runs, so a feed that dies at 17:00 CT on a weekday is first reported
  around 08:40 CT the next NYSE day. RTY, ZN, CL and GC are never checked.
- The reconnect-storm alert (`_maybe_alert_storm` in `uw-stream/src/connector.py`) fires only
  on reconnects. A connected but silent socket makes none.
- The silent-shard rule in `uw-stream/src/stuck_sockets.py` leaves the futures socket out:
  `_in_scope` is False for any connector with an `option_trades:` channel, and `conn1` holds
  `futures_trades` plus 41 `option_trades` channels (`Settings.channel_shards`). The trade
  rules see `conn1` only through its option channels, which are quiet outside the cash
  session.
- Rows can't be the signal. From 18:00 to 05:00 CT bars are held and written once an hour
  (`night_window.is_night`, `NightHoldHandler`), and a bar is written only after a later
  minute's print arrives. A check on `futures_bars` would fire every night, and it would wake
  Neon.

## Approaches

1. **A new watcher module over per-root frame stamps (picked).** The futures handler records
   the monotonic time of the last frame per root as frames arrive. A small loop compares
   each root's silence to its limit while `feed_window_start` says a session is on. It needs
   no database, so Neon stays asleep overnight. It leaves `stuck_sockets.py` alone; the net_flow
   mirror (pushed 12-31, `554461723`) has just rewritten its silence clock.
2. **Bring `conn1` into the silent-shard rule.** Rejected. That rule judges a whole socket, not
   a root. It runs only in cash hours. The net_flow mirror has just changed that code.
3. **A Vercel cron over `futures_bars`.** Rejected. It wakes Neon all night, it reads hourly
   night writes, and it adds a cron the websocket-over-REST rule argues against.

## Design

### Stamps

- `FuturesTradesHandler.enqueue` (`uw-stream/src/handlers/futures_trades.py`) records
  `time.monotonic()` for the payload's `product` right after the `_TARGET_PRODUCTS` check and
  before `super().enqueue`. The handler keeps a `dict[str, float]` with at most six keys.
- Every frame of a target root counts: outrights of any month, spreads and blocks. The
  evidence below is front-month outright bars only, so counting more frames can only make
  silences shorter. That keeps the limits conservative, and roll week, when the stored
  contract thins out, can't cause a false alarm.
- The stamp is taken before the queue, so a slow flush to Neon can't make a root look silent.
  Queue drops and handler stalls are other alerts' job (Non-goals).

### When it watches

- Only while `market_calendar.feed_window_start(now)` returns an open. That is 17:00 CT on
  D - 1 up to 16:00 CT on trade date D, or 12:15 CT when D is in `EARLY_CLOSE_DATES`. It
  returns None in the daily break, on weekends and for dates in `MARKET_CLOSED_DATES`. The
  module is used as is, with no change.
- A root's silence is `now - max(last frame, window open, watcher start, the root's floor)`.
  Reopening at 17:00 and a redeploy each give every root its full limit before it can alert.
  The floor is set when rule 1 ends ("The check").
- **Two clocks.** Stamps, the watcher start and floors are `time.monotonic()` seconds.
  `feed_window_start` gives a UTC datetime. Each pass reads both clocks once and moves the
  open onto the monotonic clock:
  `window_open_mono = now_mono - (now_wall - window_open).total_seconds()`.
  `silent_roots` takes `now_mono` and `now_wall` as arguments. Never compare a monotonic
  stamp with `window_open.timestamp()`. `stuck_sockets` keeps the two clocks apart the same
  way.
- NYSE holidays aren't watched. CME runs short sessions on some of them, halting at 12:00 CT
  for most roots. Leaving those sessions out is a blind spot, and it is safe: no false alarm.
  The December cleanup spec accepted the same gap. `CME_FULL_CLOSURE_DATES`
  (`api/_lib/futures-contracts.ts`) is a subset of `MARKET_CLOSED_DATES` by construction, so
  no CME-only closure falls inside a window.
- **Half days.** The window ends at 12:15 CT, and the watcher stops earlier on a trade date D
  in `EARLY_CLOSE_DATES`: at 12:00 CT on D itself,
  `datetime.combine(D, FUTURES_SILENCE_HALF_DAY_STOP_CT, tzinfo=CT)`. D is the open's CT date
  plus one day. The evening of D - 1, from the 17:00 open, is watched as on any day. The
  watch ends at the stop (see "When the watch ends").
  - ES's last bar was at 12:14 CT on 2025-11-28 and 2025-12-24 (Databento).
  - ZN may halt at 12:00 CT (unverified). Stopping at 12:00 means a ZN halt can't add to its
    silence.
  - CL and GC trade past 12:00 CT, so their late trading goes unwatched.
  - The cost is 15 minutes unwatched on two days a year.

### Limits

**Rule:** limit ≥ 1.5 × (longest empty run + 2 minutes), rounded up to 5 minutes. An empty
run of N minutes means the real gap between prints was under N + 2 minutes. A run that starts
at the 17:00 CT open uses N + 1, because the window-open floor starts the clock.

**ES and NQ share one limit.** Rule 1's one-check margin compares each with its own limit. With
different limits, the lower one would cross first and send a lone email before rule 1 starts.
If Phase 0 raises either, both go up together, and a test holds them equal.

**Evidence:** front-month 1-minute bars for all six roots, 07-29 to 11-11-2026, 75 normal
sessions with Labor Day left out. They were measured locally on 12-31 from the front-month
repair file `docs/tmp/futures-repair-0728/front-month-repair-2026-11-13T05-10-59Z.jsonl`.
Those are REST-repaired bars, so they show market quiet, not our own outages.

| Root | Longest empty run (min) | Runs ≥ 5 min | Worst time (CT) | Limit  |
| ---- | ----------------------- | ------------ | --------------- | ------ |
| ES   | 1                       | 0            | —               | 5 min  |
| NQ   | 1                       | 0            | —               | 5 min  |
| GC   | 4                       | 0            | —               | 10 min |
| CL   | 5                       | 1            | 18:47 (08-26)   | 15 min |
| RTY  | 9                       | 6            | 22:39 (08-11)   | 20 min |
| ZN   | 17                      | 106          | 17:37 (08-18)   | 30 min |

- **Databento, ES and NQ.** Over 263 sessions (2025-04-01 to 2026-04-17,
  `ml/data/archive/ohlcv_1m/`), the longest empty run was 1 minute for ES and 2 minutes for
  NQ. A fully dead feed is therefore caught in 5 minutes.
  - NQ's 2-minute run starts at the 17:00 CT open on 2025-04-02. As an open run it counts as
    2 + 1 = 3, and 1.5 × 3 = 4.5 rounds to NQ's 5 minutes.
  - The sample also holds a 645-minute run from 2025-11-27 20:45 CT: the CME outage of that
    night. The figures above leave it out.
- **Exchange halts fire this alert.** A CME outage or a circuit-breaker halt is real silence,
  so the email and the README say that silence can be on the exchange's side.
- In all 75 sessions, every root had a bar in the 17:00 CT minute, both Sunday and after the
  daily break. So the exchange side has no slow open.
- **Not covered by the evidence:** late November and December, holiday weeks included.
  Phase 0 checks them.

### The check

- **The loop.**
  - It runs every 30 s.
  - A pass that raises is logged through `rate_limited_log.error` with
    `scope="futures_silence"`, at most one Sentry event a minute, and the loop goes on. That
    scope isn't `stuck_sockets`, so a broken watcher doesn't email through rule 6345235 every
    minute; a new issue still emails once through rule 3176627.
  - It doesn't skip passes after loop lag, unlike `run_stuck_socket_watchdog`. The limits are
    minutes, so a few seconds of lag can't cause a false alarm. A skip would blind the watcher
    while lag lasts.

A root is **silent** at a pass when its silence (the `max(...)` above) is at least its limit
(≥, as in `stuck_sockets`). Two rules use that, in this order at each pass.

- **Rule 1: the whole feed.** ES and NQ print every minute, so both going quiet together means
  the whole feed is down, or CME halted equities.
  - **Starts** at the first pass where one of ES and NQ is silent and the other is within
    one check (`FUTURES_SILENCE_CHECK_S`) of its limit. Without that margin, a pass landing
    between their two crossings would send a lone "ES" email first. The margin works only
    because ES and NQ share one limit ("Limits"). One email goes out:
    "uw-stream futures feed silent: ES and NQ (whole feed or exchange halt)". Its context
    gives all six roots' silence, so a root still trading shows, as CL, GC and ZN do in an
    equity-only halt.
  - **While it lasts,** rule 2 is off for every root with no frame since rule 1 started: the
    rule 1 email covers them. A root that has had one, such as CL still trading in an
    equity-only halt, stays under rule 2, so if it stops too it emails on its own.
  - **Ends** at the first pass where ES or NQ has had a frame since rule 1 started, with an
    info log. At the end, each root with no frame since rule 1 started begins fresh: its floor
    is set to that pass, its alarm is armed, and any email held for it is dropped. So it gets
    a full limit from the moment the feed came back, whether or not it had passed its limit.
    A root that traded through rule 1 keeps its own clock and alarm.
- **Rule 2: one root.** Each root has its own alarm, armed or fired.
  - An armed root that is silent fires.
  - Roots that fire at the same pass share one email: "uw-stream futures feed silent: CL, GC".
  - A fired root is armed again by its first frame after it fired. It doesn't email again
    while it stays quiet.
  - Because rule 1 runs first, with its one-check margin, ES and NQ dying within 30 s of each
    other never reach rule 2.
- **Email cooldown.** Each key, rule 1 or one root under rule 2, emails at most once per
  `FUTURES_SILENCE_EMAIL_COOLDOWN_S` (30 minutes). A fire inside the cooldown is held, not
  dropped, and logged at info:
  - The rule's state moves on as usual: rule 1 counts as started, and a held root as fired.
  - At each pass, a held key whose cooldown has lifted emails if its fire still stands: rule
    1 still on, or the root still fired with no frame since. Held roots that come due at the
    same pass go in one email with any roots firing then.
  - A held key whose fire has ended is dropped with an info line: rule 1 ended, the root
    printed, or rule 1's end started the root fresh.
  - Without a cooldown, a feed that trickles a burst every few minutes would email each
    time, and NQ trickling while ES stays dead would alternate rules 1 and 2 all night.
    `stuck_sockets` has a floor for the same reason, and it too holds an event rather than
    dropping it. So a feed that trickles and then dies for good still emails, at most 30
    minutes after the last email.
- **Examples:**
  1. The whole feed dies at 02:00 CT, with ES's last frame at 02:00:00 and NQ's at 02:00:04.
     At the 02:05:02 pass, ES is at 302 s and NQ at 298 s, within one check of its limit:
     rule 1, one email. The feed returns at 02:40 and rule 1 ends. No root printed during
     the outage, so every floor becomes 02:40. ZN, quiet since 01:58, emails only if it
     stays quiet to 03:10.
  2. A short outage: the feed dies at 02:00 and returns at 02:20, and ZN's last frame was at
     01:58. ZN's floor becomes 02:20, so an ordinary 8 minutes of ZN quiet afterwards sends
     nothing.
  3. UW stops sending ZN at 01:00: email "ZN" at 01:30. GC stops at 01:26: email "GC" at
     01:36. The socket goes silent at 03:00: the rule 1 email at 03:05.
  4. A thin root already near its limit when the whole feed dies can fire under rule 2 before
     rule 1 starts: two emails for one outage.
     - It needs more than 5 minutes of GC quiet at that moment, 10 of CL, 15 of RTY or 25 of
       ZN.
     - The evidence's longest real gaps were up to about 6, 7, 11 and 19 minutes. So GC can,
       rarely; the others can't.
  5. An equity-only halt at 08:00 CT: ES and NQ stop, and CL keeps trading. Rule 1 emails at
     08:05. CL stops at 08:20 while the halt goes on. CL printed after rule 1 started, so it
     is still under rule 2 and emails at 08:35.
  6. NQ trickles one frame every 6 minutes while ES stays dead from 02:00. Rule 1 emails at
     02:05. Each later start inside the cooldown is held, then dropped when NQ's next frame
     ends it. So the trickle emails about once every 30 minutes. If the feed then dies for
     good inside a cooldown, the held rule 1 email goes when the cooldown lifts.
- **When the watch ends,** the window closes or the half-day stop comes:
  - It writes one info line, `futures silence watch: session summary`, with each root's
    longest silence in the session, its number of fires, and whether rule 1 started. These
    lines let later sessions check the limits against live frame arrival, which the bar
    evidence can't show.
  - Then it resets every alarm, floor and held email. Each session starts clean.
- **At shutdown:** `_shutdown` stops the watcher at step 0, with `stuck_watchdog` and for the
  same reason, before the producers stop. Once they stop, the stamps freeze, and the drain can
  run for up to `DRAIN_DEADLINE_S` (30 s). A root already that close to its limit would
  otherwise cross it and email during a shutdown. A push can't cause that, since uw-stream
  pushes land in the futures break, but a lease loss, a crashed task or an urgent fix can.
  `_shutdown` gains one keyword argument, with no default, like `stuck_watchdog`'s. The task
  also sits in `background_tasks`, as `stuck_watchdog` does, so its unexpected death exits
  non-zero.

### What the email says

```python
capture_message(
    "uw-stream futures feed silent: CL, GC",   # rule 2: the roots, sorted; rule 1: see above
    level="error",
    tags={"component": "stuck_sockets", "alert": "futures_silent"},
    context={
        "rule": "root",                           # or "feed" for rule 1
        "silent_s": {"CL": 912.4, "GC": 655.0},   # rule 2: the roots named; rule 1: all six
        "limits_s": {"CL": 900, "GC": 600},
        "socket": "conn1",
        "connected": True,               # state.connections[socket]
        "window_open": "2027-01-03T23:00:00+00:00",
        "uptime_s": 5123.0,
        "note": "silence can be on the exchange's side (a CME halt)",
        "reconnect": "forced",           # rule 1 only, and only if Open question 1 is yes
    },
)
```

- **Routing:** Sentry rule 6345235 emails every event tagged `component=stuck_sockets`. It
  was read live on 12-31: trigger `every_event`, filter tag `component eq stuck_sockets`,
  email to issue owners with fallback to active members. It has never fired
  (`lastTriggered: null`), so the email path is unproven (Open question 2).
- Rule 3176627 (new or escalating high-priority issues) may send a second email for a new
  root set. Every `stuck_sockets` alert works that way today.
- Each root set is its own Sentry issue, because the message differs; rule 1's message is one
  issue.

### Socket-level overlap

- The watcher doesn't stay quiet while the socket is down. The storm alert needs 5 reconnects
  per shard in the hour, and one down shard backs off to 60 s, so it can take tens of minutes
  or never fire.
- The email carries `connected`, so a down socket reads plainly. A hard outage can send both
  this alert and the storm alert. Each new Sentry issue may also email once through rule 3176627.
- In cash hours a stalled `conn1` can also trip the stuck-shard or group rules. Those are
  about the option channels; this one is about futures.

### A log line to verify by

Once per session, when every root has had a frame since the open, it logs at info:
`futures silence watch: every root seen`, with the seconds after the open for each. The
verify-after reads this line.

## Constants

- `FUTURES_SILENCE_LIMIT_S = {"ES": 300, "NQ": 300, "GC": 600, "CL": 900, "RTY": 1200, "ZN": 1800}`
- `FUTURES_SILENCE_CHECK_S = 30.0`
- `FUTURES_SILENCE_HALF_DAY_STOP_CT = time(12, 0)`
- `FUTURES_SILENCE_EMAIL_COOLDOWN_S = 1800.0`
- `FUTURES_SILENCE_RECONNECT_COOLDOWN_S = 1800.0`, only if Open question 1 is yes

All are code constants, not env vars (R7). Tests hold the limit keys equal to
`_TARGET_PRODUCTS`, and ES's limit equal to NQ's.

## Files by phase

**Phase 0: confirm the limits on recent sessions.** Read-only, no code. It runs from 05:00 CT
on 01-01; the blocker until then is no Neon SQL from 18:00 to 05:00 CT.

- Run the SQL in the appendix against Neon. It reads the last 30 normal sessions, trade dates
  about 11-18 to 12-31, with both 2026 half days. It lists each root's five longest empty
  runs of 2 minutes or more. Two is the shortest run that can break ES's or NQ's 5 minutes:
  1.5 × (2 + 2) = 6.
- **Outage islands.** An island is a stretch of 4 or more minutes in a row, inside a run,
  with neither an ES nor an NQ bar. ES and NQ print every minute, so an island is our feed
  or the exchange, not market quiet. A shorter ES+NQ gap could be holiday quiet, so it
  counts.
  - A run that is one island from end to end (`outage` true) doesn't count.
  - An island of 5 minutes or more is a cut: rule 1 surely started in it, and its end reset
    the floors. A run with a cut counts as its longest piece outside the cuts
    (`counted_len`). A 4-minute island may not have started rule 1, so it doesn't cut.
  - A run with no cut counts in full.
  - The `islands` column lists each island as `HH:MM+length`, so a partial overlap can be
    checked by eye. Say so when one is used.
  - What a root sees of an island before rule 1 starts isn't counted. A root that fires then
    fires on a real outage, not on market quiet (example 4).
- **Runs that do count, though they may not be market quiet:** a root-specific gap, such as a
  roll session where the stored contract lags, or a missing front month. These can only push
  limits up, the safe way.
- **Halts to leave out, and record:**
  - ZN on 11-27 or 12-24 with a run at 12:00 CT. The watcher stops at 12:00 on half days.
    Record whether it happened: it settles the "ZN halts at 12:00" claim.
  - ZN on the afternoon of 12-31. 12-31 is a bond-market early close (SIFMA) but not in
    `EARLY_CLOSE_DATES`. If ZN stopped early that day, the watcher would send a false "ZN"
    email on such days, about four a year. Don't raise ZN's limit for it. Record it, and
    bring it to the owner as Open question 3.
- **A run starting at the 17:00 CT open** counts as length + 1, not + 2. Its last empty minute
  ends the silence, and the window-open floor starts the clock.
- Raise any root whose longest counted run breaks the rule, and record the numbers here.
  ES and NQ go up together ("Limits").
- The push waits for this phase. The code does not.

**Phase 0 result, run 2027-01-01 16:00 CT on Neon (the appendix SQL as written, read-only).**
It read 30 sessions, trade dates 2026-11-18 to 2026-12-31. No row had `outage` true and no
run had an island, so every run counted in full (`counted_len` = `len`). No longest run
started at the 17:00 CT open.

| Root | Longest counted run (min) | Where (CT)                       | 1.5 × (N + 2), rounded up to 5 | Limit  | Holds             |
| ---- | ------------------------- | -------------------------------- | ------------------------------ | ------ | ----------------- |
| ES   | none of 2 or more         | —                                | —                              | 5 min  | yes               |
| NQ   | none of 2 or more         | —                                | —                              | 5 min  | yes               |
| GC   | 4                         | 11-25 15:38                      | 10 min                         | 10 min | yes, at the limit |
| CL   | 3                         | 11-17 19:50 (and four more of 3) | 10 min                         | 15 min | yes               |
| RTY  | 6                         | 12-13 23:50                      | 15 min                         | 20 min | yes               |
| ZN   | 11                        | 12-24 04:13                      | 20 min                         | 30 min | yes               |

- No limit rises.
- **ZN at 12:00 CT on the half days:** no run. ZN had a bar in every minute from 11:45 to 12:14
  CT on both 11-27 and 12-24 (30 of 30), so the "ZN halts at 12:00" claim doesn't hold on
  these two days.
- **ZN on 12-31's afternoon:** no early stop. It had 237 bars in the 240 minutes from 12:00 to
  16:00 CT, and no empty run of 2 minutes or more. Open question 3 needs no bond early-close
  list on this evidence.

**Phase 1: the alert.** Branch `feat/futures-silence-alert`, worktree
`.worktrees/futures-silence-alert`.

- Create:
  - `uw-stream/src/futures_silence.py`, holding:
    - `watch_open(now_wall) -> datetime | None`: the window open from `feed_window_start`,
      or None outside the window or after the half-day stop;
    - a pure
      `silent_roots(now_mono, now_wall, window_open, stamps, floors, watcher_start) -> dict[str, float]`,
      giving each root's silence in seconds;
    - the alarm state, with both rules and the held emails;
    - `run_futures_silence_watch(handler, connector)`, where `connector` is the one whose
      `channels` hold `futures_trades`. Its `name` is the socket in the email, and, if Open
      question 1 is yes, it is the one reconnected.
  - `uw-stream/tests/test_futures_silence.py`.
- Modify:
  - `uw-stream/src/handlers/futures_trades.py`: the stamp, with its test in
    `uw-stream/tests/test_futures_trades_handler.py`.
  - `uw-stream/src/main.py`: start the loop when `handlers` has a `futures_trades` entry,
    next to `stuck_watchdog` in `background_tasks`. Pass it to `_shutdown` as a new keyword
    argument with no default, stopped at step 0 with `stuck_watchdog` ("At shutdown"). Its
    tests are in `uw-stream/tests/test_main.py`.
  - `uw-stream/README.md`: a section on the alert, and its line in "Not covered".

**Phase 2: ship and verify.**

- Push in a futures break: Fri 01-01 16:00 CT to Sun 01-03 16:45 CT. (As built: pushed 12-31
  ~23:53 CT instead, by the owner's choice, while CME was shut for New Year's.)
- The verify-after is a follow-up file, from Mon 01-04 08:00 CT
  (`docs/tmp/follow-ups/2027-01-04-futures-silence-verify.md`). That leaves the first
  session a whole night, long past ZN's 30 minutes after the open. It checks:
  - the Sunday "every root seen" line in the Railway logs, with seconds after the open per
    root;
  - no `futures_silent` event since the deploy, or each one explained.

**Data dependencies:** none. No table, migration, env var or API.

**The net_flow mirror landed first.** It was pushed on 12-31, live as Railway 5b0a7a76 at
21:25 CT, commits `f10a6c91f..554461723`. This branch rebases onto `554461723` before Phase 1.
The mirror changed `main.py`, `state.py`, `connector.py`, `stuck_sockets.py`,
`uw-stream/README.md` and `tests/test_main.py`. Of those, this branch touches `main.py` (one
task start in `background_tasks`, below the mirror's producer block), `README.md` and
`test_main.py`.

**Revert order:** the mirror's session holds a revert plan for uw-stream for Mon 01-04. Its
follow-up file, `docs/tmp/follow-ups/2027-01-04-uw-stream-first-flush-and-mirror.md`, stops
and asks the owner if any uw-stream commit lands after `554461723`, and this branch's does.
If that revert is needed after this branch ships, revert this branch's commits first, then
the mirror's. The owner is told that when the push goes out.

**Phase size:** Phase 1 touches 7 files, over CLAUDE.md's 5 a phase, which memory treats as
soft. Three of the seven are tests, and the change is one feature, reviewed once.

## Tests

- **`watch_open`:**
  - None in the break, on a weekend and on a closed date;
  - on a half day, 11:59:30 CT watched and 12:00 CT not;
  - the evening before a half day (20:00 CT on 2026-11-26 and on 2026-12-23) watched.
- **`silent_roots`:**
  - each root just under, at (silent, ≥) and over its limit;
  - the floors: window open, watcher start after a redeploy, and a root's floor.
- **`silent_roots`, the clocks:** the wall clock and the monotonic clock far apart, as in
  production (epoch against uptime), with the open converted correctly.
- **The alarm state, one test for each example in "The check":**
  1. A dead feed with ES and NQ dying 4 s apart, and again 25 s apart: one rule 1 email
     each time; the thin roots send none; floors at the end.
  2. A short outage: ZN gets no email after the feed returns.
  3. ZN, then GC, then the whole feed: three emails.
  4. A thin root fires before ES and NQ: two emails.
  5. An equity-only halt: CL, which printed after rule 1 started, emails under rule 2 when it
     stops; a root with no frame since rule 1 started sends nothing while rule 1 lasts.
  6. A trickle that dies: at most one email per key per 30 minutes while NQ trickles, and the
     held rule 1 email goes when the cooldown lifts after the feed dies for good.
- **More alarm-state tests:**
  - NQ resumes and ES doesn't: rule 1 ends, and ES emails under rule 2 after a fresh 5
    minutes.
  - At rule 1's end, only roots with no frame since it started get a new floor, an armed
    alarm and their held email dropped. A root that traded through it keeps its clock.
  - A fired root is armed again by a frame, and emails again on a later silence after its
    cooldown.
  - A held root email is dropped when the root prints before its cooldown lifts.
  - Every alarm, floor and held email resets when the watch ends, after the summary line.
- **The limits:** the keys equal `_TARGET_PRODUCTS`, and ES's limit equals NQ's.
- **A raising pass:** logged with `scope="futures_silence"`; the loop goes on.
- **The capture, asserted by name:** message, level, both tags, the context keys, and
  `connected` false when the socket is down.
- **The stamp:**
  - set for a target root;
  - not set for `MES` or a non-string product;
  - set before the queue, even when the queue is full.
- **`main.py`:**
  - the task starts when `futures_trades` is configured and not otherwise;
  - `_shutdown` stops it at step 0, before the producers are cancelled.
- **The reconnect, only if Open question 1 is yes:**
  - rule 1's start calls `force_reconnect` once when the socket is connected, and the email
    says `forced`;
  - not connected: no call, and the email says `not connected`;
  - a second rule 1 start within the cooldown: no call, `cooldown`;
  - `force_reconnect` returns False: `not acted`;
  - it raises: `raised`, the error is logged with `scope="futures_silence"`, and the email
    still goes;
  - rule 2 never calls it.
- **The info lines:**
  - "every root seen": once per session, when the sixth root arrives;
  - "session summary": once, when the watch ends.

## Open questions (with default picks)

1. **When rule 1 starts and the futures socket is still connected, should it force one
   reconnect?** **Owner, 12-31 ~22:25 CT: yes, reconnect.** Build "If yes" below.
   - **What heals a futures-only stall today:** a join UW never acknowledged is re-sent by
     the connector's reconcile pass (`Connector._reconcile_once`). For a channel UW
     acknowledged that then goes quiet, nothing does, at any hour:
     - The stuck rule compares option-trade frames with `conn8` (`socket_stats.find_stuck`).
     - The group rule needs option trades silent on both copies.
     - The shard rule leaves `conn1` out (`_in_scope`).

     Without a reconnect, the email's only remedy is a manual restart, and overnight nobody
     is awake to do it.

   - **Precedent:** for the same kind of fault on the trade sockets, the owner chose "alert
     and reconnect" (2026-11-14, the `stuck_sockets.py` module docstring).
   - **Cost:**
     - The reconnect drops `conn1`'s other unmirrored channels (`flow-alerts`,
       `off_lit_trades`, `futures_blocks`) for about 2 s. They carry little or nothing
       overnight.
     - Its 41 `option_trades` channels are mirrored on `conn8`.
     - The reconnect would call `Connector.force_reconnect` with its own 30-minute cooldown.
       `stuck_sockets`' per-shard cooldown (`_Watch.last_forced_at`) lives inside that
       module's loop and can't be shared without changing it. So in cash hours both
       watchers could each reconnect `conn1` once within a few minutes.
   - **What the alert can't tell you:** `connected` doesn't show whether a reconnect would
     have helped. It is true exactly when a reconnect is the fix, and false when the
     connector is already reconnecting.
   - **Recommendation:** reconnect. The email would then say that it forced one.
   - **Scope:** rule 2, a single root, never reconnects. A per-root stall is most likely on
     UW's side.
   - **If yes, the build:**
     - At the pass where rule 1 starts, if `state.connections[socket]` is true and no
       reconnect was tried in the last `FUTURES_SILENCE_RECONNECT_COOLDOWN_S` (30 minutes),
       the watcher calls `connector.force_reconnect("futures_silent")` once.
     - The email's `reconnect` field gives the outcome: `forced` (it returned True),
       `not acted` (it returned False: the receive loop wasn't running, so the connector is
       already reconnecting), `raised`, `cooldown` or `not connected`.
     - A call that raises is logged through the pass's `rate_limited_log.error` with
       `scope="futures_silence"`, and the email still goes.
     - A call that forced or raised counts against the cooldown. One that returned False
       doesn't, as in `stuck_sockets._force_shard`. Nothing retries within one rule 1: the
       reconnect is tried only at its start.
     - The reconnect is tried even when rule 1's email is held by its cooldown. A held email
       reports the outcome from when rule 1 started.
   - **If no:** the watcher still takes the connector, for its name, and the email has no
     `reconnect` field.
2. **Prove the email path?** Rule 6345235 has never fired. **Owner, 12-31 ~22:25 CT: they
   will press "Send Test Notification" on rule 6345235 once**, about 30 seconds. We can't trigger a real event
   from here without a prod `railway run`, which needs the owner's go.
3. **Only if Phase 0 shows ZN halting early on 12-31:** keep a bond early-close list for ZN
   in uw-stream, or accept a false "ZN" email on about four days a year? Default: **accept
   it, and say so in the README.** The list would be a second calendar to keep up by hand.
   The false email comes at a known time, about 30 minutes after the halt.

## Non-goals

- Rows reaching Neon: queue drops, handler stalls and flush failures have their own counters
  and alerts.
- Per-root session hours, and CME holiday sessions.
- Showing per-root silence on `/metrics`.
- Retiring `isFeedStale`. It still checks the bars the app reads.

**Not covered:**

- **A wire-format change.** If UW changes its frames so that every one is rejected later (a
  new `sym` shape, for example), the stamps stay fresh while bars stop. Those rejections log
  at warning only. The stamp stays before the queue anyway, so a slow flush can't fake
  silence. The README's "Not covered" list names this.
- **A router backlog.** Stamps are taken when the router dispatches a frame. A receive-queue
  backlog delays them by its length, and the pipeline stats already report that queue.

## Review log

**Review 1** (spec-reviewer, opus, 21:09 CT): revise, 12 findings, all `author`. Changes:

1. **Fixed: an open alert hid later outages.** A root is held in an open alert only if it went
   quiet before that alert was sent. One that goes quiet later is a new outage with its own
   email, so a dead ES/NQ feed can't hide behind an earlier ZN email.
2. **Fixed: a spurious second email after the feed returned.** A held root that is still quiet
   when its alert closes gets a fresh full limit from the close.
3. **Stated: how the two clocks join.** Monotonic stamps against a UTC window open; the
   conversion is written out and tested.
4. **Fixed: Phase 0's outage rule threw out ES's own runs.** A run is now an outage only when
   ES and NQ are both empty across it. The SQL was rewritten to flag that per run.
5. **Noted: two gaps in the Databento evidence.** NQ's 2-minute run sits at the open, so the
   floor caps it. The 2025-11-27 CME outage is left out of the figures. Exchange halts fire
   the alert, and the email says so.
6. **Changed: the half-day stop.** The watcher stops at 12:00 CT, not 12:15 CT, so a ZN halt
   can't add to its silence.
7. **Moved: the verify-after.** It is now Mon 01-04 08:00 CT, a whole night after the first
   open.
8. **Set: the Sentry scope of a failing pass.** It is `futures_silence`, not `stuck_sockets`,
   so a broken watcher doesn't email every minute.
9. **Stated: shutdown.** The watcher stays in `background_tasks` with no change to
   `_shutdown`.
10. **Added to "Not covered": a wire-format change.**
11. **Widened: the merge overlap.** It now names `README.md` and `test_main.py`; the phase-size
    note was added.
12. **Corrected: the Why bullet** on which hours the trade rules cover `conn1`.

Also decided: no loop-lag skip, because a skip would blind the watcher while lag lasts.

**Review 2** (spec-reviewer, opus, 21:29 CT): revise, 8 findings, all `author`, with an
owner part in finding 2 that depends on Phase 0. Changes:

1. **Replaced: the held-root state machine.** It still sent a second email after a short
   outage, and it could hide a second single-root outage. Rule 1 now treats ES and NQ both
   silent as the whole feed: one email, and at its end every root, held or not, gets a fresh
   floor. Rule 2 gives each root its own alarm. One whole-feed outage sends one email; two
   single-root outages send two.
2. **Added: ZN on bond early-close days.** Phase 0 reads 12-31's afternoon and Open
   question 3 holds the choice if it shows a halt.
3. **Fixed: runs of 2 minutes.** The Phase 0 SQL keeps them, because a 2-minute run breaks
   ES's and NQ's 5 minutes under the rule.
4. **Fixed by the replacement:** a dead root kept out of every email.
5. **Fixed: partial overlaps with an outage.** Phase 0 counts `counted_len`, a run's length
   less its outage minutes.
6. **Fixed: a run at the open** counts as length + 1.
7. **Settled: the builder's guesses.**
   - `watch_open` is split out of `silent_roots`, and the floors are passed in.
   - "Silent" means ≥ the limit.
   - On a half day the watch ends at 12:00.
   - The email-count line for rule 3176627 is corrected.
8. **Added: a session summary line** with each root's longest silence, so the limits can be
   checked on live frame arrival.

**Review 3** (spec-reviewer, opus, 21:47 CT, the last review the rule allows): revise,
nothing blocking. Findings 1, 2 and 4–7 were `author`; finding 3 went to the owner. Changes:

1. **Fixed: a lone "ES" email before the rule 1 email.** Rule 1 starts when one of ES and
   NQ is silent and the other is within one check of its limit. The tests kill them 4 s and
   25 s apart.
2. **Pinned: the half-day stop** to 12:00 CT on D itself. A test checks that the evening
   before is watched.
3. **Rewritten for the owner: Open question 1 (reconnect).** The old default rested on a
   wrong premise, since `connected` can't show whether a reconnect helps. The doc now
   recommends a reconnect.
4. **Added: a 30-minute email cooldown per key,** so a trickling feed can't email all night.
5. **Corrected: example 4.** GC can, rarely, fire before rule 1.
6. **Renamed: the rule 1 email** to "ES and NQ (whole feed or exchange halt)". Its context
   lists all six roots.
7. **Fixed in the Phase 0 SQL:**
   - `start_ct` is now text, so no client can relabel it as UTC.
   - An ES/NQ gap under 4 minutes no longer counts as an outage.
   - `counted_len` adds back the 5 minutes the watcher sees before rule 1. (Removed after
     Astra: see below.)

**Astra, second reader** (run 20261231-214848-2494, ~22:00 CT, on commit `095af7693`): 10
claims. One verifier labelled them: 1 real, 2 real, 3 minor, 4 real, 5 same as 1, 6 real,
7 real, 8 real, 9 same as 6, 10 minor. These fixes came after the last review the rule
allows, so no review has read them. Changes:

1. **Fixed: Phase 0 summed outage minutes across a run (claims 1, 5).** Three 2-minute ES+NQ
   blips in a 9-minute CL run, none able to start rule 1, counted as one outage. The SQL now
   finds contiguous islands: a run is cut only at islands of 5+ minutes, where rule 1 surely
   started, and counts its longest piece outside them. Checked on PGlite with synthetic
   rows: seven cases, that one included, all as expected.
   - The `+ 5` from Review 3 is gone. What a root sees of an outage before rule 1 starts is
     a real outage, not market quiet. For ES and NQ it was wrong outright: an ES run with
     one ES-only minute before a feed outage counted as 7 and would have tripled ES's limit.
2. **Specified: the reconnect, if the owner says yes (claim 2).** The watcher takes the
   connector; the outcome goes in the email; the cooldown and tests are stated (Open
   question 1).
3. **Set: ES and NQ share one limit (claim 4).** Rule 1's one-check margin needs it, so
   Phase 0 raises them together and a test holds them equal.
4. **Fixed: the cooldown dropped a fire instead of delaying it (claims 6, 9).** A fire
   inside it is now held and emails when the cooldown lifts, if it still stands. Rule 1 ends
   on a frame since rule 1 started, not since its email.
5. **Fixed: frozen stamps could alert during a shutdown (claim 7).** `_shutdown` stops the
   watcher at step 0, with `stuck_watchdog`.
6. **Fixed: rule 1 muted a root that traded through it (claim 8).** Rule 2 stays on for a
   root with a frame since rule 1 started, and rule 1's end resets only the roots it
   covered. That also narrows claim 10 (a trickle resetting every floor).
7. **Reworded for claim 3 (minor):** the connector does re-send a join UW never
   acknowledged; nothing heals a channel acknowledged that then goes quiet.

## Appendix: Phase 0 SQL

Read-only. Written by the 12-31 investigation; the sessions, minutes and missing parts were
checked on synthetic rows in PGlite, not on Neon. It lists each root's longest empty runs,
flagged by `outage`.

```sql
WITH closed(d) AS (
  VALUES (DATE '2026-01-01'), (DATE '2026-01-19'), (DATE '2026-02-16'), (DATE '2026-04-03'),
         (DATE '2026-05-25'), (DATE '2026-06-19'), (DATE '2026-07-03'), (DATE '2026-09-07'),
         (DATE '2026-11-26'), (DATE '2026-12-25'), (DATE '2027-01-01')
),
early(d) AS (VALUES (DATE '2026-11-27'), (DATE '2026-12-24')),
days AS (
  SELECT g::date AS trade_date
  FROM generate_series(DATE '2026-10-01', (now() AT TIME ZONE 'America/Chicago')::date, INTERVAL '1 day') AS g
),
sessions AS (
  SELECT trade_date, open_ts, close_ts
  FROM (
    SELECT trade_date,
           ((trade_date - 1) + TIME '17:00') AT TIME ZONE 'America/Chicago' AS open_ts,
           (trade_date + CASE WHEN trade_date IN (SELECT d FROM early) THEN TIME '12:15' ELSE TIME '16:00' END)
             AT TIME ZONE 'America/Chicago' AS close_ts
    FROM days
    WHERE EXTRACT(ISODOW FROM trade_date) < 6
      AND trade_date NOT IN (SELECT d FROM closed)
  ) s
  WHERE close_ts <= now()
  ORDER BY trade_date DESC
  LIMIT 30
),
roots(symbol) AS (VALUES ('ES'), ('NQ'), ('RTY'), ('ZN'), ('CL'), ('GC')),
minutes AS (
  SELECT r.symbol, s.trade_date, s.open_ts, m.ts
  FROM sessions s
  CROSS JOIN roots r
  CROSS JOIN LATERAL generate_series(s.open_ts, s.close_ts - INTERVAL '1 minute', INTERVAL '1 minute') AS m(ts)
),
missing AS (
  SELECT m.symbol, m.trade_date, m.open_ts, m.ts,
         m.ts - ROW_NUMBER() OVER (PARTITION BY m.symbol, m.trade_date ORDER BY m.ts) * INTERVAL '1 minute' AS grp
  FROM minutes m
  LEFT JOIN futures_bars b ON b.symbol = m.symbol AND b.ts = m.ts
  WHERE b.ts IS NULL
),
runs AS (
  SELECT symbol, trade_date, MIN(ts) AS run_start, MAX(ts) AS run_end, COUNT(*)::int AS len
  FROM missing
  GROUP BY symbol, trade_date, grp
  HAVING COUNT(*) >= 2
),
both_empty AS (
  -- The run's minutes with neither an ES nor an NQ bar. Each contiguous stretch shares one igrp.
  SELECT r.symbol, r.run_start, m.ts,
         m.ts - ROW_NUMBER() OVER (PARTITION BY r.symbol, r.run_start ORDER BY m.ts) * INTERVAL '1 minute' AS igrp
  FROM runs r
  CROSS JOIN LATERAL generate_series(r.run_start, r.run_end, INTERVAL '1 minute') AS m(ts)
  WHERE NOT EXISTS (
    SELECT 1 FROM futures_bars b
    WHERE b.symbol IN ('ES', 'NQ') AND b.ts = m.ts
  )
),
islands AS (
  -- Contiguous ES+NQ-empty stretches of 4+ minutes inside the run: our feed or the exchange.
  SELECT symbol, run_start, MIN(ts) AS island_start, MAX(ts) AS island_end, COUNT(*)::int AS island_len
  FROM both_empty
  GROUP BY symbol, run_start, igrp
  HAVING COUNT(*) >= 4
),
cuts AS (
  -- Islands of 5+ minutes: rule 1 surely started, and at its end it reset the floors.
  SELECT i.*,
         LAG(i.island_end) OVER (PARTITION BY i.symbol, i.run_start ORDER BY i.island_start) AS prev_end
  FROM islands i
  WHERE i.island_len >= 5
),
pieces AS (
  -- The market-quiet pieces of a run with cuts: the one before each cut ...
  SELECT c.symbol, c.run_start,
         (EXTRACT(EPOCH FROM c.island_start - COALESCE(c.prev_end + INTERVAL '1 minute', c.run_start)) / 60)::int
           AS piece_len
  FROM cuts c
  UNION ALL
  -- ... and the one after the last cut.
  SELECT r.symbol, r.run_start,
         (EXTRACT(EPOCH FROM r.run_end - MAX(c.island_end)) / 60)::int AS piece_len
  FROM runs r
  JOIN cuts c ON c.symbol = r.symbol AND c.run_start = r.run_start
  GROUP BY r.symbol, r.run_start, r.run_end
),
judged AS (
  -- outage: the whole run is one island. counted_len: the run's length with no cut in it,
  -- otherwise its longest piece outside the cuts.
  SELECT r.*,
         EXISTS (SELECT 1 FROM islands i
                  WHERE i.symbol = r.symbol AND i.run_start = r.run_start
                    AND i.island_start = r.run_start AND i.island_end = r.run_end) AS outage,
         COALESCE((SELECT MAX(p.piece_len) FROM pieces p
                    WHERE p.symbol = r.symbol AND p.run_start = r.run_start), r.len) AS counted_len,
         (SELECT string_agg(to_char(i.island_start AT TIME ZONE 'America/Chicago', 'HH24:MI')
                              || '+' || i.island_len, ', ' ORDER BY i.island_start)
            FROM islands i
           WHERE i.symbol = r.symbol AND i.run_start = r.run_start) AS islands
  FROM runs r
),
ranked AS (
  SELECT j.*,
         ROW_NUMBER() OVER (
           PARTITION BY j.symbol, j.outage
           ORDER BY j.counted_len DESC, j.len DESC, j.run_start
         ) AS rank
  FROM judged j
)
SELECT symbol, outage, rank, trade_date,
       to_char(run_start AT TIME ZONE 'America/Chicago', 'YYYY-MM-DD HH24:MI') AS start_ct,
       len, counted_len, islands,
       (SELECT COUNT(*) FROM sessions)        AS sessions,
       (SELECT MIN(trade_date) FROM sessions) AS first_date,
       (SELECT MAX(trade_date) FROM sessions) AS last_date
FROM ranked
WHERE rank <= 5
ORDER BY symbol, outage, rank;
```

- **Reading it:** up to five rows per root and `outage` value, ranked by `counted_len`. A
  root missing from the output had no empty run of 2 minutes or more.
- `start_ct` is text in CT wall-clock time, so no client can relabel it as UTC.
- **History:**
  - Review 1 replaced the grouping by session hour with a list of runs.
  - Review 2 added `outage_minutes` and `counted_len`, and lowered the floor from 3 minutes
    to 2.
  - Review 3 ran that version on PGlite with synthetic rows. It flagged a full ES/NQ
    outage, a partial overlap, a run at the open, ZN at 12:00 on 12-24 and ZN on 12-31's
    afternoon correctly.
  - Astra's claims 1 and 5 replaced the summed `outage_minutes` with contiguous islands
    and cuts, and dropped the +5. This whole query ran on PGlite on 12-31 (~22:10 CT) with
    synthetic rows for one session. Each case gave what it should:
    - a CL run of 9 with three 2-minute ES+NQ blips: counted 9;
    - a whole-feed outage: `outage` true for every root;
    - an ES run of 12 with a 10-minute island after 2 ES-only minutes: counted 2;
    - a ZN run of 30 with a 6-minute island inside: counted 14;
    - an RTY run of 8 with a 4-minute island: counted 8, no cut;
    - GC, ES and NQ out for the same 4 minutes: `outage` true;
    - a ZN run of 25 with two cuts: counted 5.
