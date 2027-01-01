# uw-stream Tier 2: late Interval B/A ticks, a Periscope writer, short futures bars, fewer round trips

**Date:** 2026-12-21
**Status:** approved by the owner 2026-12-21, after adversarial reviews 1 and 2 and the owner's four answers
(all defaults); answers 2 and 4 revised by the owner after the plan's review 1. Plan:
`docs/superpowers/plans/2026-12-21-uw-stream-tier2.md`.
**Source:** the uw-stream audit of 2026-12-20 (`docs/tmp/uw-stream-review-2026-12-20/findings.md`, Tier 2),
findings S4, S1, F1 and P4. Each was checked again against the code at `d75443621` on 2026-12-21 by a
verifier; the notes are in `docs/tmp/uw-stream-tier2-2026-12-21/verify-{S4,S1,F1,P4}.md` (git-ignored). The
four are separate problems; they share a spec because the owner asked for one, with one phase each.

## Goal

Four independent fixes, each shippable alone, in this order:

1. **S4.** A late Interval B/A tick must never fire an alert judged on part of its bucket.
2. **S1.** A hung Neon must never stall Periscope's fold path, so frames are not evicted and R2 keeps getting
   complete snapshots.
3. **F1.** A futures minute written short (after a start, a reconnect or a queue drop) must end up corrected.
4. **P4.** Fewer database round trips per flush: a cheap step that ships regardless, and a larger rewrite only
   if a measurement shows it is worth it.

## Owner decisions so far (2026-12-21)

1. Of the seven Tier 2 findings, these four are in scope: S1, F1, S4 and P4.
2. One spec with four phases, in the order S4, S1, F1, P4. Each finding is re-verified before the spec.
3. F1's choice of fix, and P4's measuring step and the bar it must clear, are questions for the owner, asked
   after the adversarial review.
4. After review 2: F1 is option (b); its record is old values in Axiom `meta`, and a REST read failure in its
   pass warns without failing the run; P4 Step 3 is built only past the proposed bar; S4 includes the restart
   rule. See "Questions the owner settled".
5. After the plan's review 1 (2026-12-21, ~22:35 CT), two of those answers changed, both on facts the review
   found: S4's restart rule starts from the channel's subscription ack, not the first tick (the first-tick rule
   muted the SPY/QQQ 08:30 bucket after every evening deploy), and F1's record is a JSONL backup in R2, written
   before the rewrite (200 rows do not fit Axiom's 16,000-character `meta`). See "Questions the owner settled".

---

## Phase 1: S4, a late Interval B/A tick judged alone

### S4: what the code does today

`IntervalBAHandler._observe` (`uw-stream/src/handlers/interval_ba.py`) runs once per SPY, SPXW or QQQ 0DTE tick:

1. It finds the tick's bucket: `_bucket_epoch(executed_at)`, a fixed 300 s window (`interval_ba_window_sec`)
   keyed on the trade's own time, not its arrival.
2. It returns early if `(chain, bucket)` already fired (`self._fired`).
3. `chain_buckets.setdefault(bucket_start_epoch, deque())` gets the bucket, **creating an empty one** when it is
   not there, and the tick is appended.
4. Only when the chain then holds more than `_BUCKETS_TO_KEEP` (3) buckets, every bucket older than
   `max(chain_buckets) - (3 - 1) * 300 s` is deleted. So a chain keeps its newest bucket and the two before it.
5. It judges **the local `bucket`** (`_aggregate(bucket)`): total premium against `interval_ba_premium_floor`
   ($250,000), the ask share against `interval_ba_ratio_threshold` (0.75), the multi-leg share against
   `interval_ba_multi_leg_share_max` (0.5), and fires.

A fire adds the key to `_fired`, records it in `recent_fires` (for 90 s, `_CONFLUENCE_WINDOW_SEC`) and stages a
row. When `INTERVAL_BA_ENABLED` is on, `_flush` writes it to `interval_ba_alerts` (DO NOTHING on
`(option_chain, bucket_start)`, `fired_at` = now) and schedules a Web Push; with
`interval_ba_push_confluence_only` (default on) only an alert with a partner ticker inside 90 s pushes. A single
large ask print is a designed alert (the module docstring: "usually a single dominant sweep"), so a minimum
trade count would be the wrong guard.

### S4: the defect

A tick for a bucket the chain no longer holds gets a fresh bucket in step 3 holding only itself, and step 5
judges it alone: one late $250,000+ print at the ask reads as a 100% ask bucket and fires. Two shapes, both
reproduced by the verifier's probe (`SPXWIntervalBAHandler`, `_transform` only, no database):

- **Pruned and judged.** Bucket A got a $500,000 mid print on time; small prints followed in the next three
  buckets, so A was pruned; then a late $300,000 ask print for A arrived. It fired: `trade_count 1`, ratio
  100%, total $300,000, where the whole bucket was 37.5%.
- **Recreated and kept.** The chain's buckets went A, +1, +2, +3, +6, so after the prunes it held only +6. The
  late tick recreated A; with two buckets the prune (step 4) never ran, A stayed, and it fired the same way.
  Later late ticks for A would be judged on that recreated bucket too.

What a false fire costs: a permanent row in `interval_ba_alerts`, shown in the in-app feed
(`api/interval-ba-feed.ts`) and read by research scripts; the nightly replay never deletes a live row
(`nightly/src/interval_ba_replay.py`, `heal_day`), and its health check stays quiet below 5 rows and 10%. For
90 s the false fire can also make a real alert on another ticker a confluence, which can push. No test covers
either shape (`TestOutOfOrderTicks` uses an already-fired bucket; the prune test checks only the count).

The class comment above `_BUCKETS_TO_KEEP` says "across more than 2 windows"; the code already drops a bucket
3 windows back.

### S4: the fix

In `_observe`, **before** step 3: when the chain has buckets, the tick's bucket is not among them, and it is older
than the chain's cutoff (`max(chain_buckets) - (_BUCKETS_TO_KEEP - 1) * self._bucket_sec`), return without
creating a bucket and without judging.

- This skips a late tick whose bucket was pruned, and also a late tick for a bucket the chain never held. The
  handler cannot tell those apart without remembering pruned keys; a bucket below the cutoff that the chain
  never held is one whose earlier ticks, if any, were never seen, so judging it is the same risk.
- A late tick whose bucket the chain still holds, even below the cutoff (a sparse chain whose prune never ran),
  is judged as today, with that bucket's earlier ticks.
- The cutoff assumes the window (`interval_ba_window_sec`, 300 s) is at least the future-skew allowance
  (`MAX_FUTURE_SKEW_MS`, 5 minutes). With a shorter window, one tick stamped ahead could move the newest bucket
  far enough to put on-time ticks below the cutoff. Both are 300 s today; the class comment says so.
- The raw tick is still written: `_transform` returns the row after `_observe` whatever it decided.
- Count the skips (`late_ticks_skipped` on the handler) and log them through `rate_limited_log` with kind
  `late_tick_skipped`, so a feed that starts arriving late shows up rather than going quiet.
- Fix the class comment.

**Restart (owner question 4).** After a restart, `_ticks` is empty, so the bucket in progress holds only the
ticks seen since the start: a crash at 10:02:30 CT leaves the 10:00 bucket judged on 2.5 minutes of it, the same
false alert from another cause. Decided (owner, after the plan's review 1): the handler starts watching at the
time its channel's join was **acknowledged** (`_watching_since`), and skips judging any tick whose bucket began
before that (at most one bucket per chain, up to 5 minutes of no alerts after a mid-session start). The router
already sets `state.channel(ch).subscribed` on each ack; it also records the ack's wall-clock time
(`subscribed_at`), and the handler reads it at its first tick. With no ack time recorded, it falls back to the
first tick's wall-clock time.

- Not the import time (`_PROCESS_STARTED_AT`) and not the handler's construction: the boot waits out a Neon
  outage and the lease before any socket opens, so a crash at 10:02:30 CT during an outage could open its sockets
  at 10:07:15, and a bucket that began after either of those instants would still be judged on 15 seconds of
  ticks.
- Not the first tick (the rule first approved): SPY and QQQ options print nothing from 15:15 CT until their
  pre-market session opens at 06:30 CT (corrected 12-23: this said 08:30; UW flags those trades
  `extended_hours`, 06:30 to 08:25 CT), so after an evening deploy their first tick is the session's first
  print, and the bucket it falls in would never be judged, the
  morning after every deploy. Anchored at the ack (the evening before), it is judged.

Out of scope:

- A reconnect gap inside a bucket judges the bucket without the missed ticks. That needs a signal from the
  connector (see Phase 3 option (a)) and is not in this phase.
- A chain dropped whole by `_prune_ticks_if_needed` is recreated by a late tick as today. That sweep runs only
  past `_CHAINS_PRUNE_THRESHOLD` (5,000 chains), which a session does not reach.

### S4: tests (written first, `uw-stream/tests/test_interval_ba.py`)

- Pruned and judged: the probe's case (a $300,000 ask print late for a pruned bucket) fires nothing;
  `late_ticks_skipped` is 1.
- Recreated and kept: the A, +1, +2, +3, +6 chain; the late tick fires nothing and no bucket A is created.
- Never held: a chain holding only bucket B; a first-ever $1M ask print for B − 900 s fires nothing (today it
  fires).
- Still held below the cutoff: a sparse chain holding B − 900 s and B; a late tick for B − 900 s is judged with
  that bucket's earlier ticks.
- Not held, at or above the cutoff: a chain holding only B; a $300,000 ask print for B − 300 s, and another for
  B − 600 s (exactly at the cutoff: "older than" is a strict `<`, as the prune uses), are each judged as today.
- An on-time tick in a fresh newest bucket fires as today.
- Restart: with the channel's ack at 10:07:15 CT, a tick in the 10:05 bucket is not judged and a tick in the
  10:10 bucket is. With the ack the evening before and the first tick at 08:30:00.2, the 08:30 bucket is judged.
  With no ack time, the first tick's wall-clock time is the anchor.

### S4: owner read

Yes. This changes when an alert fires (CLAUDE.md, "Trade math": alert score). The diff waits on a worktree
branch for the owner's yes.

### S4: files

- Modify: `uw-stream/src/handlers/interval_ba.py`, `uw-stream/tests/test_interval_ba.py`, `uw-stream/README.md`
  (the Interval B/A section, one line on the skip).
- Modify, for the restart anchor: `uw-stream/src/state.py` (`ChannelMetrics.subscribed_at`),
  `uw-stream/src/router.py` (set it on the ack) and the router's test.

---

## Phase 2: S1, a Neon write that never blocks Periscope's fold path

### S1: what the code does today

- `PeriscopeHandler` (`uw-stream/src/handlers/periscope.py`) runs at `flush_concurrency` 1: one consumer folds
  frames (`_flush` → `_fold`), reaps stale snapshots (`_reap`, also from `_on_tick`) and finalizes them.
- `_finalize` hands the snapshot to the R2 archive first (`_archive_snapshot`, which only queues it), and then,
  inside 08:00 to 15:15 CT (`in_neon_window`), **awaits** `_write` → `db.upsert_periscope_snapshot` under
  `db.refusal_retry()`.
- While that write waits, the consumer takes no frames. The handler queue holds `PERISCOPE_QUEUE_SIZE` (64)
  frames and drops the oldest when full (the service's `ws_backpressure_policy`).
- A Neon that accepts the connection and never answers costs about 182 s per write: three attempts of about
  60 s each (the pool's default 60 s connect timeout, or `command_timeout` 30 s plus asyncpg's cancel wait) and
  the 0.5 s and 1.5 s pauses. Pool `acquire` has no timeout. The verifier's loopback probe measured 181 s.

### S1: the harm

A snapshot is 17 frames (measured 12-08, off-hours) and up to about 30 in session (the 12-07 spec's 30,000-row
ceiling; the in-session count is unmeasured). 64 frames are 2 to 4 snapshots, so:

- One 182 s stall evicts nothing at 17 frames a snapshot and about 26 frames at 30.
- A hang that lasts (each write failing after 182 s) evicts frames after about 7 minutes at 17 frames, sooner at 30.
- Eviction is oldest-first, so a snapshot loses its head and still closes on its last frame: it is written to
  Neon **and to R2** as `complete=false`. R2 is the only full record (Periscope has no REST and no replay).
- The R2 upload of snapshot N also waits for snapshot N−1's Neon write, because both run on the one consumer.

### S1: approaches considered

1. **A writer task (chosen).** `_finalize` puts the snapshot's Neon rows on a small queue and returns; a
   separate task writes them. The fold path, the reaper and R2 never wait on Neon. It costs a second task, with
   its own shutdown.
2. **A tight timeout around the write** (say 20 s with `asyncio.timeout`). One line, but asyncpg's release of a
   cancelled connection can itself wait on a hung server (the probe saw cancel waits of about 30 s), so the
   bound is not reliable without a probe; it also cuts a slow write that would have landed.
3. **A bigger handler queue.** Only delays eviction (each frame is about 0.37 MB parsed, so 256 frames is about
   95 MB) and still couples R2 to Neon.

### S1: design

- **The job.** In `_finalize`, when gated, build the header (`_header_tuple`) and expiry rows
  (`_front_expiry_rows`) as today and queue a `_WriteJob(ticker, snapshot_ts, header, expiry_rows, queued_at)`
  on `self._writes`, an `asyncio.Queue` of `PERISCOPE_WRITE_QUEUE_SIZE` = 8 jobs. A job is a few tens of KB (two
  expiries of float arrays). 8 also covers a stall of about 8 minutes, after which those minutes are written as
  soon as Neon answers.
- **The writer starts with its first job.** Queuing a job starts the writer task when none is running (or the
  last one ended), so a `_flush` or a drain without `run()` still gets its jobs written. Its context is fixed,
  not inherited from whatever code queued the first job (a drain's `single_attempt()`, say): `__init__` saves
  `contextvars.copy_context()` (the handler is built in `main._run` after `init_sentry`, outside any retry mode),
  and each writer is created with `asyncio.create_task(..., context=self._writer_context.copy())`. Not an empty
  `Context()`: Sentry keeps its isolation scope, which carries the `service=uw-stream` tag set by `init_sentry`,
  in a ContextVar (sentry-sdk 2.77.0, `get_isolation_scope`), so an empty context would send untagged events.
- **The writer** (`_write_loop`) takes jobs in order (FIFO, so a rule-3 re-open of the same snapshot is written
  after the first version) and runs today's `_write` body for each: the write under `db.refusal_retry()` (or
  `db.single_attempt()` once `_writes_final` is set, see Shutdown), `lost_rows` + 1 and a Sentry event
  `stage=periscope_write` on failure, `write_count` + 1 on success. It catches every `Exception` per job, calls
  `task_done()` for each job, and never exits on one.
- **When the queue is full,** `_finalize` drops the **oldest** queued job: the newest minute matters most to live
  readers, and R2 already has every snapshot. The drop adds 1 to `lost_rows` (Periscope counts snapshots there
  today) and logs a line through `rate_limited_log` (kind `periscope_write_dropped`). It sends no Sentry event
  of its own: `drop_reporter._report_new` already sends `component=backpressure` with `handler=periscope` in
  the minute `lost_rows` rises, and rule 6347141 emails it, so a new event would mean two emails per drop.
- **`_finalize`** no longer awaits anything Neon-side. It returns nothing; `_flush` returns 0, and `_reap`,
  `_on_tick` and `_drain_inner` stop adding to `write_count` (the writer does). The
  `periscope snapshot finalized` line's `written` field becomes `queued` or `outside`; the writer logs
  `periscope snapshot written` with the outcome (`yes`, `no (guard)`, `no (db error)`), the write's seconds and the job's wait in the queue.
- **The incomplete alert** stays in `_finalize`: it reads `complete` and `stored`, both known before the write.

### S1: shutdown

`Handler.drain` runs `_drain_inner` under `run_bounded` with `DRAIN_DEADLINE_S` (30 s). Periscope's
`_drain_inner` today flushes the queue, then finalizes what is in flight under `db.single_attempt()`. Now:

1. First set `self._writes_final`, so every job the writer starts from then on runs as a single attempt, as
   today's drain writes do (`single_attempt()` wins over `refusal_retry()`); set later, the jobs the base
   flush queues would get the refusal retry and could spend up to about 20 s of the 30 s deadline.
2. `super()._drain_inner()`, then finalize what is in flight, as today (both only queue jobs now; the
   `single_attempt()` around the finalize loop goes, since nothing in it writes).
3. Await `self._writes.join()`: every job queued is done. No stop marker goes on the queue, so a full queue never
   blocks or drops at shutdown. Then cancel the writer, which is idle in `get()` by then.
4. The "periscope drain" line also gives the number of jobs queued when the drain began.
5. If the deadline hits, `PeriscopeHandler.drain` (an override that calls the base drain and then, in
   `finally`, cancels the writer if it is still running, without awaiting it) logs the jobs abandoned (those
   queued plus one being written) and adds them to `lost_rows`. A cancelled write may still be unwinding in
   asyncpg when `close_pool` runs; `close_pool` is bounded at 1 s, as it is for a flush the base drain abandons.
   The base drain's own "drain deadline hit" event then shows `lost_rows: 0` for Periscope (it counts frames,
   not jobs); the README says to read the abandoned-jobs line beside it.

`_held_row_count` stays 0: its unit is the base's rows (frames here), and queued jobs are snapshots, counted in
the drain line instead.

### S1: tests (written first, `uw-stream/tests/test_periscope.py`)

- A write that never returns (a patched `db.upsert_periscope_snapshot` awaiting an event) does not stop the
  fold: three snapshots' frames all fold and all three reach the archive complete; one job is being written
  and two wait in the queue.
- Jobs are written in order; a re-opened snapshot's second version is written after its first.
- A full queue drops the oldest job, adds 1 to `lost_rows`, logs `periscope_write_dropped`, and sends no Sentry
  event of its own.
- The writer runs writes under `refusal_retry()` (assert the retry mode inside the patched helper), and under
  `single_attempt()` once `_writes_final` is set, even when its first job was queued inside a drain's
  `single_attempt()` or another mode.
- A ContextVar set before the handler is built (standing in for Sentry's isolation scope) is visible inside the
  writer.
- Jobs queued by the base drain's final flush run as single attempts.
- A failed write counts `lost_rows` and sends `stage=periscope_write`; the writer goes on to the next job.
- A writer that ended is started again by the next job.
- Drain writes the queued jobs and the in-flight snapshots inside the deadline and leaves no writer running; a
  write stuck past the deadline is cancelled, and its jobs are logged as abandoned and counted.
- `write_count` rises by one per written snapshot.

**The existing tests change a lot.** Many call `_flush` (through `_feed`) and assert a write straight after
(`assert await _feed(...) == 1`, and about 130 lines touch `upsert`). They move to one helper that feeds, then
awaits `h._writes.join()`, then asserts on `write_count` and the patched helper's calls. The drain test that
runs without `run()` keeps working, because the writer starts with its first job.

### S1: owner read

No. Periscope feeds no alert score or trade number in uw-stream; the change moves the same write to another task.

### S1: files

- Modify: `uw-stream/src/handlers/periscope.py`, `uw-stream/tests/test_periscope.py`, `uw-stream/README.md`
  (the Periscope section: the writer, its queue, the drop and write log lines, and how to read a drain deadline).

---

## Phase 3: F1, futures minutes written short

### F1: what the code does today

- `FuturesTradesHandler` (`uw-stream/src/handlers/futures_trades.py`) builds 1-minute bars per
  `(product, minute, contract)` from deduped, outright, non-block prints (its docstring, filtering rules 2–4).
  `_collect_completed` emits every minute older than the product's newest minute (`_newest_minute`), marks it
  done (`_emitted_through`), and writes it with `db.bulk_insert_ignore_conflict` (DO NOTHING on
  `(symbol, ts)`). From 18:00 to 05:00 CT the bars are held and written at minute 3 of each hour.
- **After a start,** `_newest_minute` is empty, so the first minute holds only the prints after the start: a
  wrong open, low volume, perhaps a missed high or low.
- **Across a reconnect or a queue drop,** the minutes the gap touches lose prints. Nothing records a reconnect or
  a drop where the handler can see it at write time: `state.record_reconnect` feeds only the reconnect-storm
  alarm, and `drop_count` is not read per flush.
- **The repair cron** `api/cron/backfill-futures-gaps.ts` (06:00 and 12:00 UTC, Monday to Saturday) refills
  **missing** minutes from UW REST 1-minute candles with DO NOTHING, then fills NULL flow from REST prints
  (`api/_lib/futures-flow-repair.ts`). A short row is not a gap and its flow is not NULL, so it is never
  touched.
- **The tools to rebuild a bar exist.** `fetchContractFlow` (`futures-flow-repair.ts`) pages a contract's REST
  prints over a time range (`skip_blocks=true`, spreads dropped, a shared page budget) and returns each
  minute's volume, flow and OHLC; deduped non-spread print volume matched websocket bars exactly on 30 of 30
  minutes. `toBar` (`scripts/_lib/futures-bar-rules.ts`) turns such a minute into a bar. `updateFuturesBars`
  (`api/_lib/futures-bars.ts`) rewrites bars, guarded on the open and close it read; it writes NULL for any
  flow or `contract` field left out. Only the hand-run `--repair` (`scripts/_lib/futures-bar-repair.ts`) calls
  it today, and it writes a JSONL backup of every row first.
- **REST candles are not the same count.** The 11-06 front-month spec (Open question 1) records that candles and
  the live tally count volume differently; candles may include block trades. Its Open question 4 (short bars)
  was never settled, and its repair rule keeps a live bar inside the REST low–high band, so a short bar passes.

### F1: who reads these bars

- Volume: `futures-derive.ts` (volume ratio), `volume-profile.ts`, `auto-prefill-premarket.ts` (VWAP).
- Close: `es-spx-basis.ts` (the ES 08:30 minute), `gamma-detector.ts`, `cross-asset-regime.ts`.
- Open: the day-analog features (the 08:30 open). Flow: the NQ order-flow work in `ml/src/`.
- A short bar's close is usually right; its volume is low, and its open is wrong after a start.
- `scripts/`, `nightly/` and `sidecar/` are searched at plan time (not yet).

### F1: step 1, before any build: measure

On three recent sessions (Neon reads between 05:00 and 18:00 CT only), for all six roots
(`FUTURES_ROOTS`: ES, NQ, RTY, CL, GC, ZN):

1. **Flags.** Compare every stored minute with the REST 1-minute candle of the minute's **scheduled** contract
   (the session's front month, as the gap cron picks it: `fetchFrontMonthSchedule` + `pickScheduledFront`);
   flag a minute whose candle volume exceeds the stored volume by more than 2% and by at least 1 contract. A
   stored bar whose `contract` is NULL or differs from the scheduled one is counted apart and not flagged: that
   is the 11-06 contract repair's job, not this one's.
2. **Truth.** For the flagged minutes (all, or a sample of 50 per root), rebuild the minute from REST prints
   (`fetchContractFlow` + `toBar`) and count how many are really short (print volume above stored) and how many
   are candle-only differences (blocks, or other counting).
3. Report per root: minutes checked, flagged, really short, and the pages the print rebuild took per flagged
   minute.

**Go or no-go for (b):** the projected page cost of one run must fit the pass's budget (300 pages, half of
`FLOW_PAGE_BUDGET` 600) with a third to spare. Projected cost = flags per day × the days a run covers
(`LOOKBACK_DAYS` 3 for the 06:00 UTC run) × pages per flagged minute, summed over the roots that go ahead.
Candle-only flags count in full: with no record of minutes already checked, every run pages them again. A root
whose share does not fit is left out of the pass; if that leaves out a root the owner trades on (ES or NQ), the
numbers go back to the owner, who may raise the budget. A fixed share that is overrun would page the oldest
minutes and let newer short bars age out of the window unrepaired. The audit's 10-30 figure (8 to 15 short
minutes per root, about 1%) was never recorded and is not trusted.

### F1: as measured (2026-12-22, 16:52 CT)

Read-only script `docs/tmp/uw-stream-tier2-2026-12-21/measure-f1.ts` (git-ignored), CME trade dates 12-17, 12-18
and 12-21, all six roots, every flagged minute paged (none hit the 50 cap), 66 UW trade pages in all. UW's
candle call (`range=5d`) reached back only to 23:00 UTC 12-17, the start of the 12-18 trade date, so 12-17 had no
candles for any root and was not checked: the counts below cover two sessions, 12-18 and 12-21. The cron's call
has the same reach.

| Root | Checked | Set aside (NULL / other) | Flagged | Really short | Candle-only | Pages per run | Runs per day | Projected pages per run (mean / 12-21 alone) |
| ---- | ------: | -----------------------: | ------: | -----------: | ----------: | ------------: | -----------: | -------------------------------------------: |
| ES   |    2760 |                    0 / 0 |      10 |           10 |           0 |           1.7 |          5.0 |                                      26 / 27 |
| NQ   |    2760 |                    0 / 0 |      10 |           10 |           0 |           1.7 |          5.0 |                                      26 / 27 |
| RTY  |    2729 |                    0 / 0 |      10 |           10 |           0 |           1.0 |          5.0 |                                      15 / 21 |
| CL   |    2744 |                    0 / 0 |      10 |           10 |           0 |           1.0 |          5.0 |                                      15 / 24 |
| GC   |    2759 |                    0 / 0 |       7 |            7 |           0 |           1.0 |          3.5 |                                      11 / 15 |
| ZN   |    2542 |                    0 / 0 |       5 |            5 |           0 |           1.0 |          2.5 |                                        8 / 6 |

- Projected pages per run = runs per day × 3 (`LOOKBACK_DAYS`) × pages per run, with runs per day over the two
  checked sessions; the second figure uses 12-21's runs and pages alone. Summed over the six roots: about 99
  (mean) and 120 (12-21, the heavier day), both within the 200 that keeps a third of the pass's 300 spare.
- Every flagged minute was really short (59 of 59; in the 18 hand-check rows the prints equal the candle
  exactly), and no bar was set aside, so the contract spelling agrees with `pickScheduledFront`'s.
- The flags fall on the same few minutes across roots because every root's prints arrive on one socket, conn1, and
  futures has no second socket to cover a drop. Railway's logs name each cause. 12-18 21:02 UTC was a uw-stream
  deploy (Railway 4e6d2f7e: about 30 commits, the last of them `c70779e2c`): the new process started each bar
  afresh at 21:02:16, so ES kept 74% of the minute's volume. 12-18 15:01 UTC was UW's edge resetting conn1 for
  3.6 s. 12-20 23:08 UTC was conn1 closing on its own. The deploy is why uw-stream pushes now go in the futures
  break (CLAUDE.md, Deployment).
- **Roots that go ahead (`SHORT_BAR_ROOTS`): ES, NQ, RTY, CL, GC, ZN.**

### F1: the options (owner question 1)

- **(a) Skip the minutes uw-stream knows are partial,** so they become gaps the existing cron refills.
  - A start needs no hook: skip each product's first minute after the start.
  - A reconnect needs a new signal from the connector to the handler (bound in `main.py` the way
    `_bind_periscope_reconnect` binds Periscope's), and the minutes it touches worked out from times.
  - A queue drop needs the dropped prints' minutes recorded at drop time.
  - Cost: the minute is missing until the next cron run, 8 to 15 hours later; a skipped 08:30 ES minute leaves
    that day's ES–SPX basis empty (reconnects can happen then). Causes uw-stream cannot see still write short
    bars.
- **(b) Keep writing the bar; the cron finds and rebuilds short ones (recommended).**
  - A new pass in `backfill-futures-gaps.ts`, after the gap fill and before the flow pass, for each root that
    passed step 1 and the days the run covers: load the REST candles (one call per contract, `range=5d`; today
    only roots with gaps load them), flag minutes as in step 1, page REST prints for the flagged minutes
    (grouped into runs, as `groupFlowRanges` does), oldest first, as the flow pass pages, rebuild each with
    `toBar`, and rewrite the minute only when its print volume exceeds the stored volume by more than 2% and by
    at least 1 contract.
  - `toBar` and `storableContract` move from `scripts/_lib/futures-bar-rules.ts` to a new
    `api/_lib/futures-bar-rules.ts`, and the scripts import them from there. Importing the scripts file from the
    cron would pull script CLI code (`futures-flow-backfill.js`, `node:path`) into a Vercel function and make an
    import cycle; copying would duplicate it. `storableContract` writes a contract that fails the table's CHECK
    as NULL instead of throwing.
  - The pass starts no new root after `FLOW_DEADLINE_MS`: its candle loads are not covered by the page
    deadline, and the cron's 800 s arithmetic allows at most one root's load past it.
  - The rewrite goes through `updateFuturesBars` with the rebuilt open, high, low, close, volume, **flow** (from
    the same prints, so it adds up) and **the scheduled contract** (left out, it would be written NULL). The
    guard leaves a row that changed since it was read.
  - A candle-only flag (blocks) rebuilds to the stored bar and writes nothing; it is paged again by each run
    that covers its day (at most four), within the budget below.
  - The pass takes at most half the run's page budget, so the flow pass keeps the rest.
  - It finds short bars by their outcome, so it catches every cause, including ones uw-stream cannot see, and
    readers never meet a hole. uw-stream does not change.
  - The record of what it overwrote, and whether a REST read failure in this pass fails the run, are owner
    question 2 (settled: a JSONL backup in R2 written before the rewrite; REST read failures warn). Today a root
    with no gaps makes no UW calls; under (b) all six load candles every run, so a UW candle outage would mark
    every root failed twice a day if it counted.
  - Cost: readers see the short bar until the next cron run; the cron does more REST work. It rewrites bars
    after the fact, which `futures-uw-migration-2026-09-08.md` asks to revisit ("Do not introduce an
    `ON CONFLICT DO UPDATE` path without revisiting this decision"). That sentence protects the live insert,
    which stays DO NOTHING; this spec records the revisit: a guarded rebuild from REST prints, after the fact, is
    allowed in the repair cron. It fits CLAUDE.md's gap-repair exception (after the fact, never an intraday
    poll). The 12-07 overnight spec's anti-goal ("writing a partial bar") is about the overnight hold and is
    not changed.
- **(c) Accept short bars.** Close Open question 4 as "accepted", with the measured rate, and change nothing.

### F1: tests for (b) (written first)

In `api/__tests__/futures-short-bars.test.ts` (the new module) and `api/__tests__/backfill-futures-gaps.test.ts`:

- The 2% and 1-contract boundaries, for the flag and for the rewrite (on a thin root, a 1-contract difference
  flags and rewrites; under 1 contract does neither).
- A candle-only flag (prints equal the stored bar) writes nothing.
- A rewrite carries the rebuilt flow and the scheduled contract.
- A guard-skipped row (changed since it was read) is counted, not rewritten.
- A rejected UPDATE fails the root by name, and the run does not report success.
- A UW candle or print error in the pass is reported by name (Sentry warning, `meta`) and, per owner question 2,
  either fails that root or does not; the other roots go on either way.
- A stored bar with a NULL or non-scheduled `contract` is not flagged.
- Flagged minutes are paged oldest first.
- The page budget: the pass stops at its 300 pages and reports `budget`; the flow pass still runs.
- Past `FLOW_DEADLINE_MS` the pass starts no new root.
- The run's status and Axiom `meta` counts: flagged, rewritten, unchanged, guard-skipped, per root.
- Each root's old values go to R2 before its rewrite; when that write fails, the root rewrites nothing and the
  failure is a warning.
- `toBar` and `storableContract` behave the same from their new home (the existing script tests pass
  unchanged).

### F1: owner read

Yes for (a) and (b): both change stored futures bars that `es-spx-basis.ts` and other trade inputs read.

### F1: files (for (b)), in two commits

- **3a, the move (no behaviour change):** create `api/_lib/futures-bar-rules.ts` with `toBar` and
  `storableContract`; modify `scripts/_lib/futures-bar-rules.ts` and the scripts that import those two from it.
- **3b, the pass:** create `api/_lib/futures-short-bars.ts` (flag, rebuild, rewrite) and
  `api/__tests__/futures-short-bars.test.ts`; modify `api/cron/backfill-futures-gaps.ts` and
  `api/__tests__/backfill-futures-gaps.test.ts`.
- Docs: the 11-06 front-month spec's Open question 4 gets its answer.
- For (a), instead: `uw-stream/src/handlers/futures_trades.py`, `uw-stream/src/connector.py`,
  `uw-stream/src/main.py` and their tests.

---

## Phase 4: P4, fewer round trips per flush

### P4: what the code does today

Every insert-only and upsert handler writes through `_insert_chunks_with_retry` (`uw-stream/src/db.py`): one
pool acquire, one explicit `conn.transaction()`, and one multi-row `INSERT … VALUES ($1, …), (…)` per chunk of
up to `MAX_INSERT_PARAMS` (30,000) parameters. A normal flush of 500 rows is one chunk. Its round trips:

1. `BEGIN`.
2. Parse/Describe: the SQL text differs for every row count, and a statement over 15 KiB
   (`max_cacheable_statement_size`, asyncpg 0.32.0) is never cached. 500 option_trades rows are 56 KB.
3. Bind/Execute/Sync.
4. `COMMIT`.
5. The pool's reset on release (`pg_advisory_unlock_all(); CLOSE ALL; UNLISTEN *; RESET ALL;`), because
   `create_pool` passes no `reset=`.

A cached small batch costs 4; a cache miss that evicts another statement costs 6; each extra chunk adds 2. The
pool also closes idle connections after 300 s (`min_size=0`), so a cold acquire pays the connect, TLS, auth and
`_init_connection`'s two codec look-ups.

`DATABASE_URL` is Neon's pooled (PgBouncer) form: the nightly plan's D4 (`2026-10-29-nightly-pipeline-phase2.md`,
"That URL is Neon's pooled form") and the 11-16 pool-floor spec both say so. Cached statements already work
through it today.

### P4: step 1, before any build: measure (owner question 3)

From the Railway logs of one full session, read the per-minute `uw-stream pipeline minute` line
(`pipeline_stats.py`): for each handler, `flushes`, `rows`, `flush_s` and `flush_max_s`. Leave out minutes with
a hold or split line, because their `flush_s` includes retries.

- Report, per handler: median and 95th-percentile seconds per flush, and the share of each minute spent
  flushing.
- The round-trip time from Railway (us-east4) to Neon is not measured anywhere; estimate it from the smallest
  flushes (a 1-row flush is about 4 round trips).

Proposed bar: build Step 3 only if some handler's 95th-percentile flush is over 250 ms, or some handler spends
over 10% of a minute flushing. Otherwise P4 closes after Step 2. Repeat the measurement after Step 2 ships, at
the same time of day, and use that one for the bar.

### P4: as measured (P4 baseline, 2026-12-23 session)

Source: all 390 `uw-stream pipeline minute` lines from 08:30 to 14:59 CT on 2026-12-23 (deployment `32dd267a`,
pulled with `railway logs --json`). The session had no hold or split line, so no minute was left out.

Single flushes are not logged, so these are proxies:

- "Mean" is each minute's `flush_s / flushes`, so it understates the tail.
- "Max" is the minute's `flush_max_s`, the slowest single flush, so it overstates it.
- "Share" is `flush_s / 60`.

Percentiles run over the minutes.

| Handler            | Flushes/min | Rows/flush | Mean p50 | Mean p95 | Max p95 | Share p50 | Share p95 |
| ------------------ | ----------: | ---------: | -------: | -------: | ------: | --------: | --------: |
| option_trades      |        31.0 |        285 |   238 ms |   303 ms |  777 ms |     12.0% |     17.3% |
| gex_strike_expiry  |        27.5 |        140 |   174 ms |   206 ms |  715 ms |      8.1% |      9.5% |
| option_trades:SPY  |        28.0 |        156 |   154 ms |   210 ms |  742 ms |      7.2% |     10.0% |
| option_trades:SPXW |        28.0 |        150 |   151 ms |   216 ms |  653 ms |      7.0% |     10.0% |
| option_trades:QQQ  |        28.0 |         99 |   138 ms |   189 ms |  731 ms |      6.4% |      9.0% |
| net_flow           |        28.4 |         70 |   106 ms |   131 ms |  602 ms |      5.0% |      6.1% |
| flow-alerts        |        20.3 |          5 |   101 ms |   131 ms |  487 ms |      3.4% |      5.1% |
| futures_blocks     |         2.4 |        1.1 |    93 ms |   129 ms |  155 ms |      0.3% |      0.9% |
| off_lit_trades     |        17.8 |        2.7 |    89 ms |   118 ms |  463 ms |      2.7% |      4.6% |
| periscope          |         1.0 |         17 |    87 ms |   117 ms |  118 ms |      0.1% |      0.2% |
| futures_trades     |        29.8 |         52 |    12 ms |    23 ms |  318 ms |      0.6% |      1.1% |

- **Round trip: about 20 ms.** `futures_blocks` writes about one row a flush, a cached statement that costs 4
  round trips. Its per-minute mean is 73 ms at its lowest and 93 ms at the median, so one round trip is 18 to
  23 ms. `off_lit_trades` (2.7 rows a flush) gives the same: 77 ms lowest, 89 ms median.
- **Against the bar, before Step 2:** `option_trades` is over on both counts, at 303 ms (95th-percentile mean)
  and 17.3% of a minute. `option_trades:SPY` and `option_trades:SPXW` sit right at 10.0%. Every other handler is
  under both.
- **The max proxy goes the other way.** Every handler's `flush_max_s` 95th percentile is over 250 ms, except
  `futures_blocks` and `periscope`. By Task 9 Step 2, that split goes to the owner if it survives Step 2.
- **Not a decision, a projection.** A typical `option_trades` flush (285 rows, about 32 KB at 56 KB for 500 rows)
  is over 15 KiB, so Step 2 removes one round trip from it (the reset, about 20 ms a flush; the transaction
  stays, see "P4: step 2"), which would put
  `option_trades` near 285 ms and about 16% of a minute: still over the bar. A flush of at most 15 KiB loses
  three round trips, about 60 ms. The bar is applied to the measurement after Step 2, not to this projection.
- **One stall minute:** 08:44 CT had event-loop lag of 2.9 s and 9 of the pool's 10 connections in use.
  `option_trades` logged one 5.2 s flush that minute, and its share reached 116%: its flushes overlap, so a
  share can pass 100%. No hold or split line was logged. Every other minute was ordinary.

### P4: step 2, the cheap part (ships whatever the measurement says)

- **No reset round trip.** Pass `reset=` a no-op coroutine to `asyncpg.create_pool` in `init_pool`. asyncpg
  still rolls back an open transaction before calling it. Safe because nothing in `uw-stream/src` keeps session
  state on a connection. Pin that with a test that scans `uw-stream/src/**/*.py` and fails on any of:
  `pg_advisory_lock(`, `pg_try_advisory_lock(`, `add_listener(`, `.cursor(`, `set_config(`, or a SQL string
  literal that starts with `SET `, `LISTEN ` or `DECLARE ` (a regex on the opening quote, so `DO UPDATE SET` and
  docstrings do not match). The scan must pass on today's tree.
- **No transaction for one statement that asyncpg names.** In `_insert_chunks_with_retry`, a batch that is one
  chunk **and** whose INSERT text is at most `max_cacheable_statement_size` (15 KiB, asyncpg 0.32.0's default,
  passed to `create_pool` from the same constant, `MAX_CACHEABLE_STATEMENT_SIZE`, that the gate reads) runs its one
  statement without `conn.transaction()`: a single statement is atomic on its own. The gate mirrors asyncpg's own
  test in `Connection._get_statement` (`len(query) <= max_cacheable_statement_size`, the length of the str in
  characters). Batches of several chunks keep the transaction, so they stay all-or-nothing, and so does a
  one-chunk statement over the size.
- **This is safe only for a statement asyncpg names.** A statement over the size is prepared unnamed, as Parse +
  Describe + Flush with no Sync (`_prepare_and_describe` in `asyncpg/protocol/coreproto.pyx`). Between that Parse
  and the Bind, asyncpg can send a Close + Sync (`_cleanup_stmts`, for cached statements 300 s after they were
  created) or an introspection Sync. Outside a transaction the ReadyForQuery after that Sync is idle, so Neon's
  pooler (PgBouncer, `pool_mode=transaction`) may send the Bind to a different server connection: error 26000,
  which is not transient, so the batch is lost, or 08P01. Inside `conn.transaction()` the ReadyForQuery is "in
  transaction" and the server connection stays linked until the `COMMIT`. A named statement is one the pooler
  tracks (Neon's `max_prepared_statements` is 1000) and prepares again wherever it sends it. The first version of
  this bullet said "Parse with a Flush, not a Sync, so an unnamed statement's Parse and Bind stay on one server
  connection", which holds only until one of those Syncs; the review of `f77587fca` found it and a verifier
  confirmed it against asyncpg 0.32.0, PgBouncer and Neon's docs.
- **Owner decision, 2026-12-23 ("Bare only when small"):** a one-chunk batch skips `conn.transaction()` only when
  its statement is within `max_cacheable_statement_size`; a bigger one-chunk statement keeps `BEGIN` and `COMMIT`;
  a batch of several chunks keeps the transaction. The no-reset half is unaffected: it does not depend on how a
  statement is prepared.
- **Round trips, as built.** A flush whose cached statement is small goes from 4 round trips (`BEGIN`,
  Bind/Execute, `COMMIT`, reset) to 1 (Bind/Execute) on a cache hit; a miss goes from 5 to 2 (Parse/Describe and
  Bind/Execute remain). A statement over 15 KiB goes from 5 (`BEGIN`, Parse/Describe, Bind/Execute, `COMMIT`,
  reset) to 4: only the reset goes. A Close for an evicted or expired statement adds one round trip to the before
  and the after count of a miss, small or over 15 KiB (a small miss goes 6 to 3, a statement over 15 KiB 6 to 5),
  because asyncpg's `_get_statement` runs `_cleanup_stmts` after it prepares any new statement, named or not; a
  cache hit prepares nothing and sends no Close. A typical (285-row mean) `option_trades` flush is over 15 KiB
  (56 KB for 500 rows), so Step 3's fixed-text statements are what bring the big flushes down.

### P4: as measured again (Task 9, after Step 2)

Same method and proxies as the baseline: all 390 `uw-stream pipeline minute` lines from 08:30 to 14:59 CT, pulled with
`railway logs --json`, with no hold or split line in either session; percentiles run over the minutes in which a handler
flushed. 2026-12-28 ran deployment `83988db4` (Step 2 live). 2026-12-29 ran `15588732` (Step 2 plus Tier 2b units 1a
and 1b, which change only the flush failure path).

2026-12-28:

| Handler            | Flushes/min | Rows/flush | Mean p50 | Mean p95 | Max p95 | Share p50 | Share p95 |
| ------------------ | ----------: | ---------: | -------: | -------: | ------: | --------: | --------: |
| option_trades      |        30.8 |        259 |   175 ms |   221 ms |  685 ms |      8.7% |     13.3% |
| gex_strike_expiry  |        28.0 |        134 |   126 ms |   171 ms |  544 ms |      6.0% |      7.9% |
| option_trades:SPY  |        28.6 |        149 |    96 ms |   183 ms |  620 ms |      4.6% |      8.6% |
| option_trades:SPXW |        28.6 |        146 |    94 ms |   181 ms |  580 ms |      4.5% |      8.5% |
| option_trades:QQQ  |        28.7 |         96 |    73 ms |   156 ms |  584 ms |      3.5% |      7.3% |
| net_flow           |        29.3 |         67 |    42 ms |    60 ms |  530 ms |      2.0% |      2.9% |
| flow-alerts        |        19.5 |        4.4 |    38 ms |    58 ms |  295 ms |      1.2% |      2.4% |
| futures_blocks     |         1.7 |        1.0 |    30 ms |    64 ms |   82 ms |      0.1% |      0.3% |
| off_lit_trades     |        18.0 |        2.5 |    28 ms |    47 ms |  339 ms |      0.8% |      1.7% |
| periscope          |         1.0 |         18 |    71 ms |   102 ms |  102 ms |      0.1% |      0.2% |
| futures_trades     |        29.9 |         45 |     6 ms |    12 ms |  217 ms |      0.3% |      0.6% |

2026-12-29:

| Handler            | Flushes/min | Rows/flush | Mean p50 | Mean p95 | Max p95 | Share p50 | Share p95 |
| ------------------ | ----------: | ---------: | -------: | -------: | ------: | --------: | --------: |
| option_trades      |        30.3 |        222 |   188 ms |   278 ms |  954 ms |      9.4% |     15.1% |
| gex_strike_expiry  |        28.4 |         75 |    96 ms |   141 ms |  682 ms |      4.6% |      6.5% |
| option_trades:SPY  |        28.4 |        148 |   107 ms |   205 ms |  744 ms |      5.1% |      9.6% |
| option_trades:SPXW |        28.3 |        150 |   111 ms |   203 ms |  720 ms |      5.3% |      9.5% |
| option_trades:QQQ  |        28.5 |         97 |    89 ms |   172 ms |  804 ms |      4.2% |      7.8% |
| net_flow           |        29.1 |         65 |    48 ms |    80 ms |  646 ms |      2.3% |      3.8% |
| flow-alerts        |        20.1 |        4.4 |    44 ms |    78 ms |  448 ms |      1.5% |      3.0% |
| futures_blocks     |         1.7 |        1.1 |    34 ms |    75 ms |  102 ms |      0.1% |      0.3% |
| off_lit_trades     |        17.9 |        2.4 |    32 ms |    57 ms |  376 ms |      1.0% |      2.1% |
| periscope          |         1.0 |         17 |   103 ms |   150 ms |  152 ms |      0.2% |      0.3% |
| futures_trades     |        29.8 |         47 |     7 ms |    16 ms |  297 ms |      0.3% |      0.8% |

- **Against the bar:** `option_trades` is over 10% of a minute on both days (13.3% and 15.1%). Its mean p95 is under
  250 ms on 12-28 (221 ms) and over on 12-29 (278 ms), and its max p95 is over 250 ms on both. Every other handler is
  under both bars on both days.
- **One round trip now costs about 30 ms, not 20.** The 1-row `futures_blocks` flush is now one round trip on a cache
  hit, at a 30 to 34 ms median.
- **12-29 was slower on every handler,** not only the ones 1a and 1b touch: `futures_blocks` 30 to 34 ms,
  `off_lit_trades` 28 to 32, `net_flow` 42 to 48. That points to Neon's latency that day.
- **Headroom:** the worst `option_trades` minute was 26.9% of a minute on 12-28 and 35.9% on 12-29 (both 08:31 CT),
  with no minute over 50%. Drops were 0 and `receive_queue_dropped` 0; the event-loop lag peaked at 0.53 s and 0.76 s,
  with at most 7 of the pool's 10 connections in use.
- **Both are holiday-week sessions** with fewer rows a flush than the 12-23 baseline (259 and 222 against 285), so a
  normal day runs heavier.
- **Owner decision, 2026-12-29 (after the Tier 2b 2a+2b push): build Step 3.** Write its plan and send it through the
  plan review now; build only after Tier 2b unit 3 has landed (2026-12-30); push in a later 16:00–16:45 CT window.
  Plan: `docs/superpowers/plans/2026-12-29-uw-stream-p4-step3.md`.

### P4: step 3 (only past the bar): one fixed statement per table

`INSERT INTO t (cols) SELECT … FROM unnest($1::type[], …) WITH ORDINALITY AS u(…, ord) ORDER BY ord
ON CONFLICT …`: the same text for every batch size, so asyncpg caches it, and one statement holds any batch
(parameters are per column, not per value).

- **Column types** for the casts are read from `pg_catalog` for the table on first use and kept for the
  process, not written by hand: a hand list drifts from the migrations in `api/_lib/db-migrations.ts`.
- **jsonb columns** go over as `text[]` (each value dumped with orjson) and are cast to `jsonb` in the SELECT,
  so asyncpg's `jsonb[]` encoding never matters.
- **Order:** option_trades sorts its rows by uuid so two concurrent flushes take row locks in the same order
  (the AB-BA deadlock fix, `option_trades.py`); `ORDER BY ord` keeps that.
- **Keep VALUES for any table with an array column,** decided from the same catalog read: `unnest` of a 2-D
  array flattens every element, so even one row of lists breaks. Today that is `interval_ba_alerts`
  (`confluence_tickers TEXT[]`) and `interval_ba_live_settings` (`tickers` and `multi_leg_codes`, both
  `TEXT[]`, migration #212, written through `bulk_insert_ignore_conflict` in `interval_ba.py`). Periscope's own
  helper (`REAL[]` arrays, at most two expiry rows) is not touched.
- **Check before building,** as a one-off probe, recorded here: run each new statement through asyncpg against a
  throwaway Postgres on loopback, served by PGlite with `@electric-sql/pglite-socket` installed in a scratch
  directory for the probe (PGlite alone has no wire protocol; neither package is added to the repo). Use sample
  batches built from each handler's test fixtures, including NULLs, a `jsonb` value and an `ON CONFLICT` hit,
  and check that both array tables still take the VALUES path. No uw-stream test may reach a database
  (`uw-stream/conftest.py`), so this is a probe, not a test.
- **Watch the first live flushes.** Few option trades print after 15:15 CT, so a statement that fails only on
  live data could first fail at 08:30 the next morning. Push 16:00–16:45 CT, in the futures break, as usual, then check the first
  `futures_trades` and `futures_blocks` flushes that evening (futures trade from 17:00 CT and write each flush
  until 18:00, then hourly held batches) and the first option_trades, flow-alerts, net_flow, gex_strike_expiry and
  off_lit_trades flushes at the open. (Corrected 2026-12-29: `off_lit_trades` keeps only 08:30–15:00 CT prints,
  `_SESSION_START_CT` and `_SESSION_END_CT` in `off_lit_trades.py`, so it writes nothing in the evening.) A statement that fails on every row is not an outage, so the hold does not keep the batch: the
  split loses it row by row. The plan gives the revert to use if the first flushes fail.

**P4: step 3 probe (2026-12-30, plan Task 1).** Every check passed on both servers. No table moves to
`VALUES` beyond the two the design names.

- **The tables, read from Neon** (read-only, about 05:15 CT): PostgreSQL 17.12, `jit` on, `work_mem` 4MB.
  All nine are plain tables. Every column of the seven unnest tables is a `pg_catalog` base type. The array
  columns are `interval_ba_alerts.confluence_tickers` and `interval_ba_live_settings.tickers` and
  `multi_leg_codes`, so those two tables keep `VALUES`. None of the seven has a `varchar(n)` column; the
  bounded text columns are the two `character(1)` `option_type` columns (`ws_flow_alerts`,
  `ws_option_trades`), whose cast type reads `bpchar`.
- **Servers.** PGlite 0.6.4 with pglite-socket 0.3.5, as planned. It turned out to be PostgreSQL 19.0, not
  Neon's 17, so the same probe also ran against `postgres:17.12` in Docker on loopback. Both gave the same
  results. Against pglite-socket, asyncpg's `close()` hangs, because the server never answers the Terminate
  message. The probe used `terminate()`; Task 3's probe will need the same for its pool.
- **Batches.** Each handler's own `_transform` and `_flush` ran over the frames in its test file, under the
  clock pins those tests use, with `db._insert_chunks_with_retry` replaced by a recorder of the table,
  columns, rows and suffix. Each batch then got at least one NULL in a nullable column and, in each jsonb
  column, a dict, a list and a string (and a NULL where nullable). Copy A took today's `VALUES`
  statement; copy B took the hand-built unnest statement.
- **(a)** `EXCEPT ALL` both ways over the written columns is empty for all seven tables, jsonb included,
  and the row counts match. **(b)** A second write returns the same `INSERT 0 N` from both: 0 for the five
  `DO NOTHING` tables, 4 for the two upserts. Changing `call_gamma_oi` (gex) and `qty` (futures_blocks)
  applies alike in both, and the copies still match. **(c)** The unnest texts run from 530 to 3,254
  characters (gex is the longest), under the 15,360 limit, and the text is the same for 1 row and for 500.
  **(d)** `XX` in each `character(1)` column fails with 22001 in both forms, so the cast to `bpchar` does not
  cut it short. An overflow of one `numeric(p,s)` column per table fails with 22003 in both. **(f)** Task
  2's catalog SQL reports `is_array` for the three array columns above and `builtin_base` for every
  column of the seven.
- **(e) Timing on loopback.** There are no Neon round trips here, so this compares only the server's work.
  The connection had already looked up the array types.

  | Batch                                                     | `VALUES`, chunked, one transaction | unnest, one bare statement |
  | --------------------------------------------------------- | ---------------------------------- | -------------------------- |
  | 30,000 `futures_bars` rows, PostgreSQL 17.12              | 12 statements, 1.11 s              | 0.73 s                     |
  | the same, PGlite                                          | 12 statements, 0.96 s              | 0.53 s                     |
  | 5,000 `ws_option_trades` rows, ~1 KB `raw_payload`, 17.12 | 3 statements, 1.01 s               | 0.87 s                     |
  | the same, PGlite                                          | 3 statements, 0.49 s               | 0.73 s (slower)            |

  The wide batch was slower as unnest only on PGlite, which runs as WebAssembly; on 17.12 it was faster.
  (One run; the Task 3 probe below found it slower on 17.12.)
  `ORDER BY u.uw_unnest_ord` adds no sort. `EXPLAIN ANALYZE` of the 5,000-row statement shows Insert, then
  Subquery Scan, then Function Scan, with no Sort node on either server, so the planner already knows a
  `WITH ORDINALITY` scan comes out in that order. The sort cannot spill past `work_mem`, and the rows still
  go in in input order. On Neon the unnest form also sends one statement where `VALUES` sends 12 (or 3)
  inside `BEGIN` and `COMMIT`.

**P4: probe with the real helpers (2026-12-30, about 23:15 CT, plan Task 3).** Every check passed on
`postgres:17.12` in Docker and on PGlite. The branch's `db.bulk_*` wrote copy B and `origin/main`'s
wrote copy A, with the same batches, through one pool built like `init_pool`'s with `max_size=1`,
against Task 1's DDL. The SQL was read from asyncpg's query logger.

- **(a) to (d), as in Task 1.** The copies match for all nine tables, the two `interval_ba_*` tables
  included. A second write returns 0 (`DO NOTHING`) or 4 (the two upserts) from both, the changed
  `call_gamma_oi` and `qty` apply alike, and both refuse an older `reported_at`. Each unnest text is the
  same for 1 row, the batch and 500 rows (530 to 3,254 characters) and goes with no `BEGIN`. 22001 and
  22003 come back from both forms, and after each the next write to the table reads the catalog again.
- **Path lines.** Nine `db insert path` lines: `unnest` with `ok` for seven tables, `values` with
  `array_column` for `interval_ba_alerts` and `interval_ba_live_settings`. No retries and no warnings.
- **A list in a numeric column** (`[0, [1], 0]` as `dark_pool_prints.price`): `VALUES` writes 1.0000, and
  the unnest path refuses it with 22000 and writes nothing.
- **(e) Timing on 17.12**, loopback, whole helper call:

  | Batch                                 | `VALUES`, chunked, one transaction | unnest, one bare statement |
  | ------------------------------------- | ---------------------------------- | -------------------------- |
  | 30,000 `futures_bars` rows, 3 runs    | 12 statements, 1.37 to 1.58 s      | 0.74 to 0.88 s             |
  | 5,000 `ws_option_trades` rows, 8 runs | 3 statements, median 833 ms        | median 1,093 ms (slower)   |
  | 500 `ws_option_trades` rows, 8 runs   | 1 statement, median 45 ms          | median 25 ms               |

  On 17.12 the wide 5,000-row batch was slower as unnest: in every run of the probe (1.03 to 1.21 s
  against 0.72 to 0.95 s) and in every run of a second script that alternated which form went first. Task
  1 found it faster in one run of the hand-built statement. At 500 rows, nearer the live flush sizes
  above, unnest was faster (8 runs, medians 25 and 45 ms). Building the statement in Python is 34 ms of
  the 1,093 ms, and the server's `EXPLAIN ANALYZE` execution time is 77 ms. A trace on the same machine
  that night found the rest. About 800 ms is asyncpg encoding the arrays, about 150 ms is Docker
  Desktop's loopback carrying the 6.2 MB message, and about 97 ms is Postgres (Bind, Execute and
  `COMMIT`). Past 64 KB, asyncpg grows a buffer to the size it needs plus 1 KB
  (`WriteBuffer._reallocate`), and `array_encode` writes every item into one buffer, so a text array of
  1 KB items reallocates once per item. Past about 1 MB the Windows heap moves the block about once in
  five, so the cost grows with the square of the size. `VALUES` pays the same cost, but in three smaller
  messages. A replay of the growth rule on `python:3.12-slim`, uw-stream's base image, took 20 ms for
  5,000 items against 758 ms on Windows, so Railway should not pay it. That is inferred from the replay,
  not measured with asyncpg on Linux. On this machine, turning jit off, the plan mode, the `ORDER BY`
  and a reworded text changed nothing beyond noise. Slices of 500 or 1,000 rows in one transaction took
  the batch to about 195 ms. Other programs held the CPU near 100% throughout the trace, so differences
  under about 200 ms in its 5,000-row runs are noise. The branch adds no cap on rows per statement.
  Live flushes are about 500 rows, and a backlog flush or a `drain()` slice is at most
  `BACKLOG_BATCH_MAX` (5,000) rows. A night-hold write (`NightHoldHandler._write_held`), at shutdown
  too, sends all its held rows in one statement. Those are futures rows. `futures_bars` rows, about 360
  for each hour held (six roots, one bar a minute), are narrow and were faster as unnest in every run
  above (timed at 30,000 rows). `futures_blocks` rows carry the whole frame in `raw_payload` and were
  not timed.
  PGlite, two runs, was noisy: the bars took 0.61 to 1.53 s as unnest against 1.11 to 3.34 s, and the
  wide batch 0.85 to 1.00 s against 0.62 to 1.19 s.

### P4: owner read

Yes. Ruled 2026-12-23: `db.py` writes `ws_option_trades`, which feeds Take-It, so a change to how it
writes is an owner read at the Strict tier. Step 2 (Task 8) went through it, and the owner approved
it on 2026-12-23. Step 3, if it is built, is one too.

Step 3 went through it on 2026-12-31 (`db.py` at `f0a5bfce8..515d0f707`). The owner approved it, for the
Mon 2027-01-04 16:00–16:45 CT window, and settled the plan's open questions:

- If the first live flushes fail, a go to set `UW_STREAM_PUSH_WINDOW_OK` for the one revert commit only.
- No fallback to `VALUES`.
- The table shape is kept for the life of the process, with no time limit.

Later on 2026-12-31 the owner moved the push up to that day. It went out with another session's net_flow
fix on top, which also changes `db.py` (`bulk_insert_returning_keys`, and a shared `_run_batch_with_retry`).
The owner approved that `db.py` change too. A revert of P4 alone would then conflict, so the go for one
revert commit now covers either the net_flow fix alone or P4 and the fix together. The session that pushed
holds that go.

### P4: step 3, as built (2026-12-31)

- **Pushed** 2026-12-31 16:06 CT, on top of the IV feed (`0c195c8fc`). Step 3 is `0c195c8fc..478908bcd`,
  19 commits, the same patches as the reviewed branch, and `db.py` at `478908bcd` is byte for byte the
  version the owner approved. The net_flow fix follows as `478908bcd..4efff7911`, 21 commits.
- **Deploy:** Railway deployment `bbd9679d` reached SUCCESS at 16:06:35 CT. The old process released
  the lease before the new one took it, with no overlap. All 9 sockets joined, the first minute line had
  no drops, and there were no warning or error lines.
- **First live flush:** at 16:35 CT `ws_gex_strike_expiry` wrote 4 flushes and 5,704 rows with none
  dropped. `db insert path` showed `path=unnest reason=ok`, and Neon had the new rows. Through the 17:22 CT
  check there were no failed flushes, split recoveries, shape rejects or transient database errors, and
  no uw-stream Sentry issue.
- **Later deploy:** the storm-alert change redeployed uw-stream at 17:38 CT (`49b601ec3`, deployment
  `81bc1a26`), so later flushes run there, with Step 3 unchanged.
- **Revert:** `git revert --no-commit 478908bcd..4efff7911` undoes the net_flow fix alone, and
  `0c195c8fc..4efff7911` undoes P4 as well; each is then one commit. Both were tried on `49b601ec3` and
  applied cleanly, with ruff and the uw-stream suite passing.
- **Still open:** the other tables and net_flow had not flushed yet; their first writes come at the
  Sun 2027-01-03 17:00 CT reopen and the Mon 01-04 08:30 CT open. Plan Task 5, the re-measure, runs after
  the first full trading session on Step 3.

### P4: files

- Step 2: `uw-stream/src/db.py`, `uw-stream/tests/test_db_bulk.py`, a new scan test
  `uw-stream/tests/test_no_session_state.py`.
- Step 3: `uw-stream/src/db.py`, `uw-stream/tests/test_db_bulk.py`, `uw-stream/README.md`.

---

## Phases, review tiers and deploy

| Phase     | Ships                   | Owner read    | Review tier        | Push                                                                   |
| --------- | ----------------------- | ------------- | ------------------ | ---------------------------------------------------------------------- |
| 1. S4     | uw-stream               | yes           | Strict             | after 15:00 CT, after the owner's yes                                  |
| 2. S1     | uw-stream               | no            | Full               | after 15:00 CT                                                         |
| 3. F1 (b) | Vercel (api/, scripts/) | 3b yes, 3a no | 3a Full, 3b Strict | after the owner's yes; not near 06:00 or 12:00 UTC, when the cron runs |
| 4. P4     | uw-stream               | yes           | Strict             | 16:00–16:45 CT (the futures break; owner, 2026-12-22)                  |

- No migration, no new env var, no new table in any phase.
- The owner gates each phase's push.
- The measurements (F1 and P4, step 1) read Railway logs, UW REST and Neon; Neon only between 05:00 and 18:00 CT.

## Questions the owner settled (2026-12-21, after review 2)

The owner chose the default on all four: F1 option (b); the Axiom record of old values with REST read failures
as warnings; the P4 bar as proposed; and the S4 restart rule. The questions as asked:

1. **F1: option (a), (b) or (c)?** Default (b): the cron finds short bars and rebuilds them from REST prints;
   uw-stream does not change; readers never see a hole.
2. **F1 (b): the record of an overwritten bar, and whether a REST read failure fails the run.** Today's hand-run
   repair keeps a JSONL backup; a cron has no disk, and Neon's history covers 7 days. Default: each rewritten
   row's old open, high, low, close and volume in the run's Axiom `meta` (at most 200 rows a run; past that,
   counts only), and a UW candle or print failure in this pass is a Sentry warning and a `meta` count that does
   not fail the run (a rejected UPDATE still does). Other choices: a JSONL file per run in R2; read failures
   fail the root.
3. **P4: the bar for Step 3.** Default: build the unnest statements only if, after Step 2, some handler's
   95th-percentile flush is over 250 ms or some handler spends over 10% of a minute flushing.
4. **S4: the restart case.** Default yes: after a start, skip judging the bucket that was in progress (up to
   5 minutes of no Interval B/A alerts after a crash restart).

**Revised after the plan's review 1 (2026-12-21, ~22:35 CT).** The review found two answers rested on false
premises; the owner chose the recommended replacement for each:

- **Question 2:** 200 rows of old values are about 27,000 characters, over Axiom's 16,000-character `meta` cap
  (`MAX_META_CHARS`, `api/_lib/axiom.ts`), and an overflow replaces the whole `meta`. Now: each root's old values
  go to a JSONL file in R2 (`r2PutObject`) **before** that root's rewrite, as the hand-run repair writes its
  backup first; if the R2 write fails, that root rewrites nothing and the run warns. `meta` keeps the counts and
  the R2 key. REST read failures still warn.
- **Question 4:** "restarts are after 15:00 CT, so this matters only for a crash" was wrong: SPY and QQQ print
  nothing from 15:15 CT until their 06:30 CT pre-market session (corrected 12-23 from 08:30), so a first-tick
  anchor muted their first morning bucket after every evening deploy.
  Now: the anchor is the channel's subscription ack (see S4, Restart).

## Calls made in this spec (the owner may overrule any)

- S4 skips a late tick whose bucket the chain does not hold and that is older than its cutoff, whether the bucket
  was pruned or never held. A wall-clock "too late" rule would also silence alerts during a slow flush, a change
  nobody asked for.
- S4's restart rule starts from the channel's subscription ack (owner, after the plan's review 1), falling back
  to the first tick's wall-clock time when no ack time was recorded.
- S1 uses a writer task, started by its first job in a context saved at construction, with 8 queued snapshots and
  drop-oldest. A failed write is not retried (as today); R2 holds the snapshot. A drop sends no Sentry event of
  its own: the existing backpressure event already emails it once.
- F1 (b) uses candles only to find candidates and REST prints, the same count as the live bars, to rebuild them.
  It is limited to half the run's page budget, pages oldest first, and takes only roots whose measured page cost
  fits. Every option measures first.
- P4 Step 3 keeps VALUES for any table with an array column.
- P4 Step 2 ships without waiting for the measurement: it removes the reset round trip from every flush, and
  `BEGIN` and `COMMIT` from a one-chunk statement of at most 15 KiB, with no change to what is written (owner,
  2026-12-23: a one-chunk statement over 15 KiB keeps its transaction).

## Out of scope

- The other three Tier 2 findings (T2, T10 + P2, P3/O4).
- A retry or hold for Periscope's Neon write.
- Interval B/A: a reconnect gap inside a bucket, and chains the 5,000-chain sweep drops whole (Phase 1).

## Review log

- **Review 1 (spec-reviewer, opus, 2026-12-21): revise.** Thirteen findings, settled as follows:
  - The drop warning used a `stage` tag that rule 6476937 does not match (review 2 then removed the warning: see
    below).
  - F1 (b) rewrote from candles, which count blocks; it now finds candidates with candles and rebuilds from REST
    prints, keeping flow and the contract.
  - The F1 measurement now covers all six roots, with a 1-contract floor and a go/no-go.
  - F1 now has a test list.
  - The record of overwritten bars is owner question 2.
  - S4 now includes the verifier's findings and the restart case (owner question 4).
  - S4's wording now says it also skips a bucket the chain never held.
  - The S1 writer now starts with its first job, in an empty context; its shutdown waits on `join()` with no
    queue marker.
  - Corrected the S1 test count.
  - P4 now cites the pooler evidence.
  - P4's scan test lists exact patterns.
  - The P4 goal line now matches the cheap step that ships regardless.
- **Review 2 (spec-reviewer, opus, 2026-12-21): revise.** Twelve findings: ten settled here, two folded into
  owner question 2:
  - F1 (b)'s 5% flag gate ignored the page budget (300 pages, with candle-only flags paged again every run). It
    is now a page-cost gate built from step 1's counts, with oldest-first paging.
  - `toBar` lives in `scripts/`; it and `storableContract` now move to `api/_lib` (Phase 3a).
  - The writer's empty context would drop Sentry's `service=uw-stream` tag; it now copies a context saved at
    construction.
  - S4's restart rule named no instant; it is now the first tick the handler observes.
  - S4 now has tests pinning "not held, at or above the cutoff → judged" (B − 300 s, and B − 600 s exactly at
    the cutoff).
  - P4 Step 3 missed `interval_ba_live_settings`; the rule is now "any table with an array column keeps VALUES".
  - The drain sets `_writes_final` first, so the base flush's jobs stay single attempts.
  - The F1 pass starts no new root past `FLOW_DEADLINE_MS`.
  - Whether a REST read failure fails the run is now part of owner question 2.
  - The drop warning would have emailed twice beside `drop_reporter`'s backpressure event (rule 6347141); it is
    removed.
  - The P4 probe needs `pglite-socket`, installed in a scratch directory only.
  - F1 measures against the scheduled contract and sets bars with another contract aside.
  - Review limit reached (two). What review 2 did not check is listed in its report: the `service` tag's use in
    any Sentry rule, today's print density, and the runtime behaviour of the unnest statements (Step 3's probe).
- **The plan's review 1 (spec-reviewer, opus, 2026-12-21): revise.** Two findings changed owner answers 2 and 4
  (above); the rest were plan-level and are settled in the plan.
