# Trade-volume rollup: read each ticker's own rows

**Goal:** stop uw-stream's evening trade-volume pass from timing out on its first try, by making each of its 17 insert statements read only its own ticker's rows of `ws_option_trades` instead of the whole session.

**Owner decision (2026-12-23, ~16:22 CT, AskUserQuestion):** "Read each ticker's rows (Recommended)", over "Raise the limit to 300 s" and "Leave it".

**Parent:** `docs/superpowers/specs/2026-12-13-retire-ws-duplicated-crons-design.md` ("Trade volume -> strike_trade_volume"; Task 12 of its plan). Earlier fix: `TRADE_VOLUME_STATEMENT_TIMEOUT_S` = 120 s, shipped 2026-12-21.

## What happens today

`_TradeVolume._roll_day` (`uw-stream/src/rollups.py`) writes one session in one transaction (`db.execute_in_transaction`, its only production caller): 17 `TRADE_VOLUME_INSERT_SQL` statements, one per label in `STRIKE_TRADE_VOLUME_ROOTS` (SPY first), each with a per-statement limit of `TRADE_VOLUME_STATEMENT_TIMEOUT_S` (asyncpg `timeout=` on each `conn.execute`).

Evidence, 2026-12-23 (ledger: `.worktrees/retire-ws-crons/.superpowers/sdd/2026-12-13-retire-ws-duplicated-crons-plans/progress.md`, 15:44, 16:12 and 16:50 CT entries):

- The 15:30 CT pass's first attempt raised `TimeoutError` 120.28 s after it began, so the first statement (SPY) was the one running; the in-call retry committed all 17 in about 155 s (390,374 rows; `elapsed_s` 276.1). Same shape on 2026-12-22, and the old 30 s limit timed out on 12-17, 12-18 and 12-21.
- Not the 15:30 CT Vercel crons: on 12-23 `archive-gexbot` ran 15:30:50-15:31:21 CT and ended 39 s before the timeout, and the other four took 0.1-1.6 s (verifier, 12-23). (12-21 had no `archive-gexbot` run and timed out too, but under the old 30 s limit.)
- Plans, all from plain `EXPLAIN` (no ANALYZE) in a read-only transaction on 12-23:
  - Custom plan (literal values) for SPY, SPXW and NVDA: `Index Scan using ws_option_trades_executed_idx` over the whole session, with `ticker = ANY(...)` applied as a filter.
  - Generic plan (`PREPARE`, `plan_cache_mode = force_generic_plan`, `EXPLAIN EXECUTE`), which Postgres may use from a prepared statement's 6th run on (asyncpg prepares the one SQL text once per connection, so statements 5 to 16, counting from 0, may run it): the same `executed_idx` scan with the ticker filter.
  - So, whichever plan runs, each statement walks every ticker's rows of the session, and the 17 statements walk it many times over. `INSERT ... SELECT` gets no parallel workers, unlike the Phase 0e `SELECT` measurement (2.6-2.9 s, parallel).
- Size: heap 32 GB (13 GB at 0e on 12-14), total 55 GB, 25.1M live rows; about 3,900 heap pages a minute, so about 12 GB a session, against a 6 GB local file cache and 909 MB `shared_buffers`.
- Layout: in 18:00-18:01Z on 12-23, SPY's rows sat on 827 of 3,881 pages (21%), SPXW's on 1,009 (26%), NVDA's on 1,224 (32%). One midday minute only; shares at the open and close may differ.
- Measured 12-23, 17:10-17:30 CT: SPY's `SELECT` body, `EXPLAIN (ANALYZE, BUFFERS)` in a read-only transaction, `max_parallel_workers_per_gather = 0` (as the INSERT runs):

  | Session | Cache | Plan | Time | Heap pages |
  |---|---|---|---|---|
  | 12-22 | cold (not read since its own pass) | bitmap, both settings | 19.0 s | 319,337 (52,499 exact + 266,838 lossy), every one dirtied |
  | 12-21 | cold | today's (`executed_idx` walk) | over 110 s (statement timeout) | - |
  | 12-23 | warm (after the pass and other probes) | bitmap | 10.8 s | 293,308 |
  | 12-23 | warm | today's | 37.7 s | 1,334,762 read + 3,227,269 hit |

  One run is unexplained: the first bitmap run on 12-23's session, at about 17:08 CT, ran past a 170 s statement timeout. That session had last been read by the 15:30 pass about 1.5 h earlier. Every later run, on that session and on others, finished in 1-19 s.
- SPY's rows sit on about 19-21% of a session's heap pages. A cold read sets a hint bit on every page it touches (dirtied = pages read on 12-22): the hint bits don't survive the page leaving the compute's cache, so each day's first read pays that cost again. Either way, the cost scales with the pages a statement touches.
- If the first try still times out after the change, the retry still commits, as it does today. The cost is one more round of diagnosis, not lost data: the failure warning names the statement.

## Approaches

1. **Turn off plain index scans and sequential scans inside the transaction (chosen).** `set_config('enable_indexscan', 'off', true)` and `set_config('enable_seqscan', 'off', true)` before the 17 inserts. Checked 12-23 (read-only, plain `EXPLAIN`): with both set, the custom plans for SPY, SPXW and NVDA and the generic plan all become a `Bitmap Heap Scan` driven by `Bitmap Index Scan on ws_option_trades_ticker_executed_idx`, with `ticker = ANY(...)` and the session range as the index condition. A bitmap scan reads only the label's pages, each once, in physical order. Sequential scans are off too because, for SPY, the bitmap plan's cost (about 3.9M) was within about 15% of a full sequential scan of the heap; a busy day could tip the planner into a serial 32 GB scan. With `enable_indexscan` off, index-only scans are off as well. Rows written are the same; only the access path changes.
2. **Lower `random_page_cost` in the transaction.** At 1.1, SPXW and NVDA moved to the ticker index but SPY stayed on `executed_idx`. Not enough.
3. **One parallel read into a temp table, then 17 inserts from it.** One pass over the session with parallel workers, but still a full cold read of about 12 GB in one statement, more code, and a temp table per pass.
4. **Raise the limit.** Declined by the owner: the repeated full walks stay and grow with the table.

## Design (one phase, one commit)

- `db.execute_in_transaction(label, statements, *, timeout=None, settings=None)`:
  - `settings: Mapping[str, str] | None`. When given, it runs `SELECT set_config($1, $2, true)` for each pair on the transaction's connection, after `BEGIN` and before the statements, inside the same attempt, so a retry sets them again on its new connection. `is_local = true` keeps them to the transaction (they revert at commit and at rollback). Names and values travel as parameters.
  - Its return type changes to one result per statement, in statement order: the command tag and that statement's elapsed seconds, measured around its own `conn.execute`, from the attempt that committed. The settings add no entry. `_roll_day` is the only production caller; `uw-stream/tests/test_db.py` is updated to the new shape. No flag: every caller gets the timings.
  - When a statement raises, it logs one warning before the exception leaves the attempt: `"db transaction statement failed"` with `label`, `statement` (the 0-based index), `elapsed_s` (how long that statement ran) and `err_type`. A raising `set_config` logs the same with `statement` = `"settings"`. Then the existing `_with_db_retry` handling runs unchanged. This names the statement that hit the limit on the attempt that failed, which the committed attempt's timings cannot.
- `_roll_day` passes `settings` from a module constant `TRADE_VOLUME_PLANNER_SETTINGS = {"enable_indexscan": "off", "enable_seqscan": "off"}`, with a comment carrying the evidence above, and documents that statement `i` is the `i`-th label of `STRIKE_TRADE_VOLUME_ROOTS` (SPY is 0). The presence probe and the empty-label probe (both `db.fetch`, outside the transaction) are unchanged.
- The `"rollups: trade volume rolled"` log line gains `elapsed_by_label` (label to seconds, one decimal, in label order).
- `TRADE_VOLUME_STATEMENT_TIMEOUT_S` stays 120.
- The catch-up pass (07:00-07:30 CT) shares `_roll_day`, so it gets the same settings.

## Files

- `uw-stream/src/db.py` (`execute_in_transaction`)
- `uw-stream/src/rollups.py` (`TRADE_VOLUME_PLANNER_SETTINGS`, `_roll_day`)
- `uw-stream/tests/test_db.py`
- `uw-stream/tests/test_rollups.py` (the `tv_db` fake: the `settings` keyword and the new return shape)
- `uw-stream/README.md`, trade-volume section: rewrite the "Cost" bullet, which still says SPXW, SPY and QQQ run a parallel sequential scan and the smaller labels use the ticker index (false for the INSERT, per the evidence above), to say the pass reads each label through the ticker index with a bitmap scan and why; add `elapsed_by_label` and the `"db transaction statement failed"` warning to the "Logs" bullet; in "What a run does", step (4), say the transaction returns each statement's command tag and elapsed time.

## Tests (uw-stream pytest; `conftest.py` blocks asyncpg and sockets)

- `execute_in_transaction` with `settings`: the fake connection sees `set_config(name, value, true)` for each pair after the transaction opens and before the first statement; without `settings` none is sent.
- It returns one (tag, elapsed) per statement, in order, with no entry for the settings.
- A retry after a transient error re-sends the settings on the new connection, and the returned timings are the committed attempt's only: one per statement, none from the rolled-back attempt.
- A statement that raises `TimeoutError` logs `"db transaction statement failed"` with its index, `err_type` `TimeoutError` and its `elapsed_s`, then the attempt fails as before.
- db level (`_TxnPool`): a `set_config` that raises a non-transient error rolls the transaction back, no insert runs, and the warning names `statement` = `"settings"`. Note that `_TxnPool._execute` hands out its queued `failures` (and its `"INSERT 0 n"` numbering) one per `execute` call, so the `set_config` calls use them up too.
- rollups level (the `tv_db` fake, which replaces `execute_in_transaction` whole): when the fake raises the way a failed `set_config` does, the pass files `trade_volume_failed` naming the error (R4).
- `_roll_day` passes `TRADE_VOLUME_PLANNER_SETTINGS`, by value (`enable_indexscan` and `enable_seqscan` = `off`), on both passes.
- The rolled log line carries `elapsed_by_label` with 17 entries in `STRIKE_TRADE_VOLUME_ROOTS` order.
- Existing tests (`tv_db`, the timeout pins, `test_every_trade_volume_sql_param_is_cast`) still pass.

## Checks

- Before the push: done 12-23 (read-only, both settings via `set_config`): plain `EXPLAIN` shows the custom plans for SPY, SPXW and NVDA, and the generic plan, all on the bitmap scan of `ws_option_trades_ticker_executed_idx`; `EXPLAIN (ANALYZE, BUFFERS)` timings are in the table under "What happens today".
- After the push, the first evening pass on the new code (probably Mon 2026-12-28): "rollups: trade volume rolled" with no "db transient error; retrying" and no "db transaction statement failed" for `rollups:trade_volume_insert`; all 17 labels above 0; `elapsed_by_label` read, the largest noted. Row totals are not compared with earlier sessions: a holiday-week session is thinner.

## Not an owner read

`strike_trade_volume` is read only by `api/strike-trade-volume.ts` (grep across `api/`, `uw-stream/`, `sidecar/`, `nightly/`, `ml/`, `scripts/`); Take-It and the trade-math code do not read it. The statements and the rows they write do not change; only the planner's access path and logging do. Review tier: Full.

## Push window

`uw-stream/` changes push in the CME futures break: weekday 16:00-16:45 CT, or Friday 16:00 to Sunday 16:45 CT (CLAUDE.md, pre-push hook). On a weekday, push only after that day's "rollups: trade volume rolled" line, because the pass starts at 15:30 CT and a failing one retries until 17:30 CT, and a redeploy cuts a running attempt (it did on 12-22).

## Data dependencies

None new: no migration, no env var. `ws_option_trades_ticker_executed_idx` (`ticker`, `executed_at DESC`) already exists (`api/_lib/db-migrations.ts`).
