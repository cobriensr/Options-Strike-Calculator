# net_flow: keep a second tick that shares its millisecond (design)

Date: 2026-12-30. Status: APPROVED by the owner 2026-12-30 ~23:25 CT ("Approve, write the plan"), after two spec reviews.

**Goal:** stop uw-stream from discarding a `net_flow` tick that has the same ticker and millisecond as a different tick, while still dropping exact repeats.

## Why

`NetFlowHandler` (`uw-stream/src/handlers/net_flow.py`) writes every tick with `ON CONFLICT (ticker, ts) DO NOTHING` (`_CONFLICT_COLS`). Its comment says "UW emits at most one tick per (ticker, ms)". The evidence says that is false for SPX.

Collision test, 2026-12-30, five sessions (12-23, 12-24, 12-28, 12-29, 12-30). Data and script: `docs/tmp/net-flow-repair/collision-test-5-sessions.md` and `collision-multi.mjs` (scratch, untracked).

- **Method:** per minute, the rows the flushes tried to write (`flush_rows` from the `uw-stream pipeline minute` log lines) minus the rows stored (`ws_net_flow_per_ticker` by `received_at` minute).
- **Every session is short:** 106, 64, 119, 111 and 104 rows, all tickers, spread over 25–29% of session minutes. `_flush` counts a row ON CONFLICT skipped as written, so this gap is the skipped rows.
- **SPX (SPX + SPXW summed) lines up:** 21 minutes where the websocket differs from REST `net-prem-ticks` on any of the four sums. 4 are conn5 reset minutes. Of the other 17, 15 fall on a minute with skipped rows, against about 4.5 expected by chance. A 16th, 12-24 11:45, has a 73-row deficit beside a surplus in the minute before. That reads as a minute-edge shift, not a skip, so it is not counted.
- **SPY and QQQ don't:** 4 mismatch minutes each, all of them conn5 reset minutes. That makes them a control: same socket, same writer, same table.
- **The size fits one lost tick per minute.** For example, 12-30 14:02 CT: one row skipped, and the websocket shows $323,744 less put premium and 32 fewer net puts than REST.
- **The effect:** the SPX websocket running total drifts from REST. On 12-29 it ended $2.83M high on calls, against a REST close of +$14.4M.
- **What it blocks:** the owner held commit B2 of the retire-ws-crons plan, which moves `spx_flow` (the input of `spx_flow_diff`) from the REST cron to websocket rows, until this is fixed.

The method assumes no `net_flow` flush in those sessions was held, failed or lost: `flush_rows` counts each hold attempt and each failed flush, so either would add to "tried". Unchecked, but a hold adds a whole batch at once, not the 1–2 rows a minute seen here.

The evidence is timing only. The skip counts cover all tickers, so nothing yet proves which ticker's row was skipped, or whether a skip was a distinct tick or an exact resend. The counts this design adds answer both.

## Owner decisions

1. 2026-12-30 ~22:45 CT, "Fix collisions first": the REST cron keeps writing `spx_flow`, and the `spx_flow` repair check stays in shadow. B2 goes only after this fix is live and a few sessions show SPX matching REST. Rejected: "Do B2 now anyway".
2. 2026-12-30 ~22:55 CT, "A: shift by 1 µs": store a same-millisecond tick whose amounts differ at the next free microsecond, and keep dropping exact repeats.
   - Rejected: "B: widen the key". It keys on ticker, millisecond and the four amounts, which needs a migration and a by-hand `CREATE UNIQUE INDEX CONCURRENTLY` on the ~31 GB table, like #210.
   - Rejected: "C: measure first". It ships the counts only, then picks.
3. 2026-12-30 ~23:07 CT, "No backfill": the ticks lost before the fix stay lost (open question 1). Rejected: "Correct from REST" and "Check the Full Tape first".
4. 2026-12-30 ~23:07 CT, "3 sessions": B2 goes back to the owner after 3 sessions in a row, after the ship, in which SPX's websocket matches REST in every non-reset minute (open question 2). Rejected: 5 sessions and 1 session.
5. 2026-12-30 ~23:25 CT, "Approve, write the plan": the design is approved, the plan is written next, and coding starts once P4 step 3 is on `origin/main`. Rejected: "Approve, build first" (before P4 step 3) and "Hold".

## Goals, non-goals, anti-goals

- **Goals:**
  - Every distinct tick UW sends is stored.
  - An exact repeat is stored once.
  - Per ticker, how many ticks were kept by a shift and how many repeats were dropped are visible.
  - No migration and no new environment variable.
- **Non-goals:**
  - Recovering ticks lost before the fix (open question 1).
  - The conn5 reset drops: the net_flow mirror spec (`docs/superpowers/specs/2026-12-29-net-flow-mirror-socket-design.md` on `feat/net-flow-mirror`) covers those.
  - Any reader change.
  - Other channels' keys (open question 4).
- **Anti-goals:**
  - Counting a resend twice.
  - Moving a tick out of its own millisecond. It would then change second, 30 s bucket, label or minute.
  - Slowing the common flush that has no clash.
  - A retried, held or split batch writing a tick twice.

## The rule

Terms:

- A tick's **millisecond** is its parsed `ts` truncated to the millisecond. UW's `time` is integer milliseconds, so that is `ts` itself. A stamp from an ISO fallback key (`_TIME_KEYS`, through `timestamps._parse_iso`) can carry microseconds, and truncating keeps every slot inside the right millisecond.
- Its **amounts** are the four columns `net_call_prem`, `net_call_vol`, `net_put_prem` and `net_put_vol`, matched by column name, never by tuple position (`_COLUMNS` orders them ncp, ncv, npp, npv).
- Amounts compare **as stored**. `numbers.to_decimal` returns a premium as UW sent it, and Postgres rounds it to `NUMERIC(18, 2)` on store. So before any comparison a premium is quantized to 0.01 with ties away from zero (`ROUND_HALF_UP`, which is how Postgres rounds `numeric`). Volumes are `int`. Without this, a sent `"1716.005"` would not equal its stored `1716.01`, and a retry would write a duplicate.
- A **slot** is the millisecond plus k µs, for k from 0 to 999. Every slot lies inside the tick's millisecond. A slot is **taken** when a row is stored at exactly that `ts`.

For each row of a flush:

1. **Repeat:** a row already stored, or one earlier in the same flush, has the same ticker, a `ts` in the same millisecond, and equal amounts. The row is not written. It counts one `same_ms_repeat` for its ticker.
2. **Otherwise the row is written, at the lowest free slot of its millisecond.** For an integer-ms stamp, slot 0 is its own `ts`: today's row, unchanged, and the common case. A row written at k ≥ 1 counts one `same_ms_kept` for its ticker.
   - A stamp with sub-millisecond microseconds (only an ISO fallback key can give one) is also written at the lowest free slot. So its stored `ts` moves inside its millisecond, and `raw_payload` keeps the original.
   - That keeps the invariant the design rests on: **slots fill from 0 upward, so a free slot 0 means the millisecond holds nothing.** Without it, a later resend could land at its own free `ts` beside a stored copy of itself.
3. **No free slot:** this is not expected to happen. The row is dropped, counted `same_ms_lost`, and an error goes out through `rate_limited_log.error` (Sentry, at most once a minute). A row that loses its slot three times running (step 6 under How) ends the same way.

Consequences:

- **Retries are idempotent.** A held batch's retry (`hold_on_outage`), a split's sub-call (`isolate_bad_rows`), a chunk replayed after a lost reply (`_with_db_retry`), or any other re-run of rows whose first write landed finds each of its rows as a repeat. The check spans every slot of the millisecond and compares amounts as stored, so nothing is written twice.
- **Known limit: two daemon generations.** During a deploy handoff (README, "Deploy handoff") both generations can write at once. If UW sent both of them the same tick, which needs a replay on connect, one generation's second insert can store it at a slot the other's read had not yet seen. Then the tick is stored twice, and step 6 rescues only the row that lost its slot.
  - Pushes go in the futures break, when SPX options do not trade, so this needs ticks in flight at the break.
  - Within one generation the design relies on `NetFlowHandler` having one writer (`flush_concurrency` 1, pinned by `test_every_other_handler_keeps_the_default_queue_and_one_writer`).
- **Known limit: equal amounts.** Two genuinely different trades with equal amounts in the same millisecond are stored as one: the payload has no id to tell them from a resend. The repeat counts show how often equal-amount ticks arrive. If they turn out common for a ticker that has REST mismatches, that is a finding for the owner, not something this fix changes.
- **The original stamp is kept.** `raw_payload` keeps UW's `time`, so a shifted row still shows its stamp.

## How

The builder chooses the code, inside these bounds.

One `_flush(rows)` runs these steps:

1. **Group in memory.** Group the rows by (ticker, millisecond), in flush order. Inside a group, a row whose amounts equal an earlier row's is an in-flush repeat: dropped and counted. The first remaining row of each group is its **lead**; the others are **followers**.
2. **First insert: the leads only, each at slot 0 of its millisecond** (its own `ts`, for an integer-ms stamp). It is the bulk insert statement `bulk_insert_ignore_conflict` issues today (`ON CONFLICT (ticker, ts) DO NOTHING`), with `RETURNING ticker, ts` added, through the same chunk-and-retry path. A lead missing from RETURNING was skipped.
   - That statement is changing: `fix/uw-stream-p4-step3` makes it one cached `unnest` statement per table, and `ws_net_flow_per_ticker`, with no array column, takes that path. Phase 1 builds on whichever core `origin/main` holds when it starts (Rollout, ordering).
   - Followers never go in this insert. A follower given a slot before anything stored was read could land beside a stored copy of itself and write a resend twice.
   - The breaking case this rule prevents: stored `(SPX, .003000, amounts b)`; then a flush `[A (.003, a), B' (.003, b)]` would put B' at .003001 and write tick B twice.
3. **Stop if nothing is pending.** Pending means the skipped leads plus every follower. With none, the flush cost one statement per chunk, as it does today, and nothing is read.
4. **Read the pending milliseconds.** One read per chunk of at most 500 distinct (ticker, millisecond) pairs, in exactly this shape:

   ```sql
   SELECT w.ticker, w.ts, w.net_call_prem, w.net_call_vol, w.net_put_prem, w.net_put_vol
   FROM unnest($1::text[], $2::timestamptz[]) AS k(ticker, ms)
   JOIN ws_net_flow_per_ticker w
     ON w.ticker = k.ticker
    AND w.ts >= k.ms
    AND w.ts <  k.ms + interval '1 millisecond'
   ```

   - Each pair carries its own range, so the planner can probe `ws_net_flow_per_ticker_cov_uq` once per pair as an index-only scan. The index INCLUDEs the four amounts.
   - Never use `date_trunc` on `ts`, and never one min..max range across all the pairs. Either would scan a large part of the ~84M-row table and hit the pool's 30 s `command_timeout`.
   - That `TimeoutError` is an outage error (`db.is_outage_db_error`), so the batch would be held. On each retry every lead then skips too, and the read grows.

5. **Place each pending row, in flush order.**
   - A stored row in its millisecond, or a row placed earlier in this step, with equal amounts: the row is a repeat. A skipped lead whose own write landed on a replayed chunk ends here.
   - Otherwise the row takes the lowest free slot.
6. **Second insert: the placed rows,** in the same statement shape with `RETURNING`.
   - A placed row missing from RETURNING lost its slot after the read. Two ways: a chunk replayed after a lost reply had already stored it, or the other daemon generation wrote there during a deploy handoff (README, "Deploy handoff").
   - Those rows go back to step 4, for at most 3 rounds in all. A row still unwritten after round 3 counts `same_ms_lost` and is reported through `rate_limited_log.error`, as when no slot is free.

Bounds on the code:

- **One `_flush`.** Every step runs inside the same `_flush` call, so `_safe_flush`, the hold and the split each still see one `_flush`. A raise in any step surfaces the way a `_flush` failure does today.
- **The input stays untouched.** `_flush` never changes its input list or its tuples, and shifted rows are new tuples. The hold and the split re-run `_flush` on the same list, and `test_flush_hold` checks that a flush leaves its rows unchanged.
- **Reuse the database layer.** New statements go through the existing chunk, retry and transaction helpers in `uw-stream/src/db.py`, never a hand-rolled connection path. That keeps the pooler rules in `_insert_chunks_with_retry`'s docstring.
  - A RETURNING insert needs a sibling of `bulk_insert_ignore_conflict` that returns the inserted keys, built on the same chunk-and-retry core.
  - A replayed chunk returns only the rows the replay inserted. Rows stored by the lost first attempt then look skipped, and step 5 finds them as repeats: correct by design.
- **What `_flush` returns:** the rows actually written by both inserts. Repeats and lost rows are not counted. That is `write_count`'s meaning today.
- **`flushed_through`** keeps using the rows' original milliseconds.
- **Comments:**
  - The "UW emits at most one tick per (ticker, ms)" comment and the module docstring state the new rule and point to this spec.
  - `rollups.ready`'s docstring says rule (a)'s in-order assumption has one more exception (see Readers).

### Counts

- **HandlerMetrics:** `state.HandlerMetrics` gains `same_ms_kept`, `same_ms_repeats` and `same_ms_lost`.
  - They are cumulative, and 0 for every handler but `net_flow`.
  - They are on `/metrics`. `health.py` lists each `HandlerMetrics` field by hand, so they are added there.
- **Minute line:** `pipeline_stats._handler_entry` adds the minute's change in the three counts to a handler's entry only when one of them is non-zero. So every other handler's entry, and the exact-dict tests that pin them, stay as they are.
  - `_Baseline` gains the three fields.
  - `_had_activity` also counts a non-zero delta in any of them. Otherwise a minute whose counts moved inside a `_flush` that had not yet reached `_record_flush` would move the baseline and log nothing, and the deltas would vanish.
- **Per ticker:**
  - `HandlerMetrics` also gains `same_ms_by_ticker: dict[str, list[int]]`, `[kept, repeats, lost]` for the minute so far. The handler adds to it.
  - `pipeline_stats._report` logs it as one info line, `net_flow same-ms`, when it is non-empty, and clears it in its step 3 with the baselines.
  - So it is bounded by the joined tickers (R1). `_report` is synchronous on the event loop, so nothing writes the dict while it is read and cleared.
- **What a repeat means:** `same_ms_repeats` counts UW resends and our own re-runs alike.
  - A hold retry, a split's sub-call or a chunk replayed after a lost reply counts each landed row of its batch as a repeat, up to `BACKLOG_BATCH_MAX` (5,000) at once.
  - The post-ship check therefore leaves out the minutes with a held, split, retried or failed `net_flow` flush, which all log, and the minute after each: a retry counts its repeats when it returns, which can be past the minute boundary.
  - A replayed chunk logs too: `_with_db_retry` warns `db transient error; retrying` with `label=bulk_insert_returning_keys:ws_net_flow_per_ticker`, so the check leaves those minutes out as well. It needs a Neon blip mid-commit, so it is rare, and its signature (a whole flush's rows as repeats in one minute) stands out against a resend's one or two.
- **No alert on the counts** (open question 3). A lost row already sends a Sentry error. Whether a Sentry rule emails the owner on `component=net_flow` errors is unchecked, and the plan checks it.

## Readers

No reader changes.

- **The readers that merge websocket ticks with REST history keep a shifted row.** They are `api/_lib/ticker-flow-snapshot.ts`, `api/net-flow-history.ts`, `api/ticker-net-flow-current.ts` and `scripts/_lib/fire-flow-correction.ts`. Their `DISTINCT ON` applies to the history rows, and websocket rows pass through by `ts`. Under rejected option B, two websocket rows with the same `ts` would have reached those merges.
- **Sums are unaffected.** The rollup (`rollups.NET_FLOW_INSERT_SQL`), the repair's `WS_NET_FLOW_SQL` and the per-ticker series sum by `ts` range, and a shift stays inside the millisecond, except for a range that ends with `<=` on that millisecond (the first of the "Two edges" below). The heatmap's `ORDER BY ts DESC LIMIT 1` and `flowAtFireTime` both take the shifted row as the later one.
- **The repair's gap check is unaffected.** `LAG(ts)` sees a 1 µs gap, far under `SHORT_GAP_S`.
- **Two edges, no bug:**
  - `scripts/_lib/fire-flow-correction.ts` sums websocket rows `WHERE ts <= fire_at`, so a tick shifted to the fire's own millisecond plus k µs falls outside. `flowAtFireTime` compares millisecond-truncated JS Dates and counts it. In that one-millisecond case the correction script and the detect cron disagree by that one tick.
  - The Neon driver parses `timestamptz` into a JS Date, which has no microseconds, so `api/net-flow-history.ts` can emit two points with the same ISO `ts`. The client's `dedupAscending` keeps the last point per second, which is the right one.
- **A reader still being designed: the lottery streaming detector.** Its spec
  (`docs/superpowers/specs/2026-12-29-lottery-streaming-detector-design.md`) re-reads `ws_net_flow_per_ticker` with
  a 60 s overlap and merges rows "by their key", and its plan has not chosen the key.
  - A key of (ticker, ts) read as a JS Date would merge a shifted row into its neighbour, because the Neon driver
    drops microseconds. The kept tick would then drop out of the detector's sums.
  - So the key must tell two rows of one millisecond apart: the row `id`, or `ts` read as text with microseconds.
  - The plan hands this to that work before this fix ships (plan Task 5, Step 0). Found by the plan's review,
    2026-12-30.
- **One more exception to rule (a) of `rollups.ready`.**
  - Rule (a) assumes the handler stores ticks in order within one daemon generation. A flush's first insert now commits later ticks before its second insert writes an earlier, shifted one.
  - So a backlog flush spanning more than `SETTLE_S` (5 s) past a label's cutoff can let the rollup freeze that label without the shifted tick, if it reads between the two inserts. Today that tick is lost for good, so this is no worse.
  - `ready`'s docstring and the README's net-flow notes say so.
- **The mirror loses a safety net.** The mirror's own dedupe is unaffected: its `MirrorDedupe` key holds the amounts, so two same-millisecond ticks are separate keys there.
  - Today, though, two copies of one tick in the same millisecond whose amounts differ collapse to one under `ON CONFLICT`. The mirror spec (§3, on `feat/net-flow-mirror`) relies on that: "Two different ticks stamped in the same millisecond still both reach the insert, where `ON CONFLICT` keeps one, as it does today."
  - After this fix, a conn8 copy whose amounts differ from conn5's (say, from per-connection coalescing) is stored as a second tick. In `live` mode only the `single_copy` alarm would catch it.
  - Rollout below carries the consequence.

## Files, by phase

The three phases commit one after another on the branch and push together, in one uw-stream window. Each leaves the service working.

| Phase              | Files                                                                                                                                                                | Change                                                                                                                                                                                                                          |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Database layer  | `uw-stream/src/db.py`, `tests/test_db_bulk.py`                                                                                                                       | the insert that returns its inserted keys; the stored-rows read in the pinned shape                                                                                                                                             |
| 2. The rule        | `uw-stream/src/handlers/net_flow.py`, `src/state.py`, `tests/test_net_flow.py`, `tests/test_flush_hold.py`, `tests/test_flush_isolation.py`, `tests/test_health.py`  | the steps in `_flush`; the three counters and `same_ms_by_ticker`; comments. The hold, isolation and health tests drive the real `NetFlowHandler` through a mocked `db.bulk_insert_ignore_conflict` and move to the new helpers |
| 3. Counts and docs | `uw-stream/src/health.py`, `src/pipeline_stats.py`, `src/rollups.py` (docstring only), `tests/test_health.py`, `tests/test_pipeline_stats.py`, `uw-stream/README.md` | `/metrics` fields; the minute line and the per-ticker line; the rule (a) note; the net_flow section                                                                                                                             |

- `tests/test_health.py` changes in both phases, and each phase must pass the gate on its own:
  - In Phase 2, its `NetFlowHandler` tests (`_net_flow_rows`, `test_metrics_reports_handler_counters_under_handlers`, `test_metrics_reports_the_flush_stats_and_both_queue_high_waters`) get rows that the new grouping reads: real tickers and amounts, distinct or deliberately equal.
  - In Phase 3, it gets the `/metrics` field asserts.
- Phases 2 and 3 have six files each, against CLAUDE.md's five per phase. That limit is soft. Phase 3's `rollups.py` change is a docstring, and Phase 2's sixth file is a test.

### Tests

The database is mocked at the module boundary, as `test_net_flow.py` and `test_db_bulk.py` already do. No test touches a real database.

- Two different ticks in one flush at the same `(ticker, ms)` → both written, the second at +1 µs; `same_ms_kept` +1.
- An exact repeat in one flush → written once; `same_ms_repeats` +1.
- A tick that clashes with a stored row of different amounts → written at the first free slot, skipping taken slots; a stored row with equal amounts → dropped as a repeat.
- **The resend burst:** stored `(SPX, .003000, b)`, then a flush `[A (.003, a), B' (.003, b)]` → A written at .003001, B' a repeat; kept +1, repeats +1, one row written.
- **Amounts as stored:** a stored premium `1716.01` and a sent `"1716.005"` with the other amounts equal → a repeat, not a second row. Amounts given in `_COLUMNS` order (ncp, ncv, npp, npv) are matched by name.
- A re-run of a flush whose rows all landed, including a shifted one → nothing written, every row a repeat.
- **A replayed lead:** the first insert's RETURNING leaves out a lead that the read then finds stored with its own amounts → a repeat, no second insert, no error.
- **A lost slot:** the second insert's RETURNING leaves out a placed row → it is read and placed again. A row that loses its slot in all 3 rounds → `same_ms_lost` +1 and one error.
- No clash and no skip → exactly one insert call per chunk, no read.
- No free slot (all 1,000 taken) → the row is dropped, `same_ms_lost` +1, and one error goes out.
- The read's statement has the pinned shape (`unnest` of pairs, a per-pair `[ms, ms + 1 ms)` range, no `date_trunc`), and over 500 pairs splits into chunks.
- An ISO stamp with sub-millisecond microseconds → stored at its millisecond's lowest free slot, inside that millisecond. A later flush that resends it alone finds it as a repeat.
- A minute whose only activity is a moved same-ms count → the minute line still carries the deltas (`_had_activity`).
- `_flush` leaves its input list and tuples unchanged, after a shift too.
- A flush whose read or second insert raises → the failure surfaces like any `_flush` failure (hold or split as today), and `flushed_through` does not move.
- The minute line carries the three deltas for `net_flow` only when non-zero, and every other handler's entry is unchanged. The per-ticker line carries `[kept, repeats, lost]`, and the dict is empty after a line.
- SPY, QQQ or any ticker with no clash → rows unchanged (own `ts`), byte for byte.

## After it ships (no code)

- **Re-run the collision test on the first 3 sessions.**
  - Expected: rows tried minus rows stored roughly equals `same_ms_repeats`.
  - Expected: SPX's websocket matches REST in every non-reset minute, where the 5 sessions before the fix had about 3 differing minutes each.
  - The per-ticker line shows whether the kept ticks are SPX/SPXW.
- **Was a kept tick an extra delta or a revision?** The check answers this per kept SPX tick.
  - If the websocket now matches REST in that minute, it was an extra delta, and the fix is right.
  - If the websocket now overshoots REST by about that tick's amounts, UW's second frame revised the first rather than adding to it. Then the fix over-counts.
- **If SPX still differs outside resets at the old rate, or kept ticks overshoot, the hypothesis is wrong,** and the owner hears it with the numbers. Then:
  - **Revert the fix.** It is a revert of a shipped change, so it pushes at once and the owner is told (CLAUDE.md, Owner reads).
  - **Finding the shifted rows.** For integer-ms stamps they are the rows with `extract(microseconds FROM ts)::bigint % 1000 <> 0`, or equally the rows whose `ts` differs from `raw_payload->>'time'`.
  - **Whether to delete them** is the owner's call, asked then with the count. Deleting rows is a production write, and nothing deletes them without that yes.
- **B2 then goes back to the owner** (decision 1), with the sessions' tables.

## Rollout

- **Branch and review:** branch `fix/net-flow-same-ms` in `.worktrees/net-flow-same-ms`, off `origin/main`.
  - It is an owner read: the writer feeds the lottery and Silent Boom net-flow reads, and later `spx_flow` (memory: writers feeding trade inputs).
  - Strict review, then the owner reads the diff, and it holds on the branch until their yes.
- **Before the push, check the read's plan on prod.** Run a read-only `EXPLAIN` of the step 4 read during Neon's hours (05:00–18:00 CT), with a few real (ticker, millisecond) pairs. It must show one index-only scan on `ws_net_flow_per_ticker_cov_uq` per pair. A mocked test cannot see a slow plan.
  - A cached statement can run on a generic plan. So where a read-only session allows it, check that plan too: `PREPARE`, then `SET plan_cache_mode = force_generic_plan`, then `EXPLAIN EXECUTE`.
  - The same check confirms `cov_uq` is valid on prod.
- **Push in a uw-stream window:** 16:00–16:45 CT on a weekday, or Fri 16:00 to Sun 16:45 CT. The earliest is the first window after the owner's yes.
- **Ordering with other uw-stream work.** Four branches touch the same files:
  - `feat/uw-iv-stream`, the IV stream half, ships Thu 12-31 ~16:00 CT from another session. It edits `state.py`, `rollups.py`, `base.py`, the README, `test_flush_hold.py` and `test_flush_isolation.py`.
  - `fix/uw-stream-p4-step3` (Tier 2b P4 step 3) is in progress. It rewrites the bulk insert core in `db.py` and `test_db_bulk.py`, which Phase 1 extends, and has its own owner read of `db.py`.
  - This fix.
  - The net_flow mirror (`feat/net-flow-mirror`, Tasks 2–6 pending), which edits `net_flow.py` and `state.py`.
- **Default order: IV stream, then P4 step 3, then this fix, then the mirror.** Each later branch rebases onto the one before it once that one is on `origin/main`.
  - This fix's plan can be written now.
  - Its Phase 1 starts once P4 step 3 is on `origin/main`, so it extends the core that will ship rather than one about to be replaced.
  - That moves this fix's push to the first uw-stream window after both of those have landed and the owner has said yes.
- **What the mirror must change when it rebases:**
  - Its spec's §3 sentence about `ON CONFLICT` keeping one copy is rewritten for this rule.
  - Its move from `shadow` to `live` requires shadow results showing that conn5's and conn8's copies of a tick carry equal amounts. Otherwise a differing copy would be stored as a second tick (Readers).

## Data dependencies

- **Table:** `ws_net_flow_per_ticker`, unique key `(ticker, ts)`.
- **Index:** `ws_net_flow_per_ticker_cov_uq`, which INCLUDEs the four amounts (migration #210).
- No migration, no environment variable and no new channel.
- `timestamptz` keeps microseconds. asyncpg's `timestamptz` codec encodes a Python `datetime`'s microseconds. Phase 1 confirms this in the installed asyncpg source rather than from memory.
- Unchecked: whether UW ever sends a premium with more than two decimals. The fixtures use `"1716.00"`. Comparing as stored covers it either way.

## Open questions (default picks)

1. **Backfill the ticks lost before the fix?** Settled: no (owner decision 3).
   - UW's own lost ticks exist nowhere we can read.
   - The UW Full Tape that nightly lands in R2 holds the option trades the ticks are built from. Rebuilding a tick from it would be our formula, not UW's, and whether it can match UW's values is unchecked.
   - REST `net-prem-ticks` has minute sums only. A REST-minus-websocket correction row would mix sources, and it would also "repair" reset losses and minute-edge shifts.
   - `spx_flow` itself is unaffected, because the REST cron writes it.
   - The cost is that past websocket per-ticker series (lottery and Silent Boom net-flow panels) keep their small gaps.
2. **How many matching sessions before B2 goes back to the owner?** Settled: 3 sessions in a row after the ship, in which SPX's websocket matches REST in every non-reset minute (owner decision 4).
3. **Alert on the counts?** Default: no. They are a measurement, and a lost row (all slots taken) already alerts.
4. **Other handlers keyed on a time stamp** may drop distinct rows the same way. Default: out of scope here; a follow-up audit lists every `ON CONFLICT` key that includes a time column and says whether its source can send two rows at one stamp.
