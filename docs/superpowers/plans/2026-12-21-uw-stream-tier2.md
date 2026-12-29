# uw-stream Tier 2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for
> tracking.

**Goal:** Ship the four Tier 2 fixes from the 12-20 uw-stream audit (S4, S1, F1, P4), one phase each, each
shippable alone.

**Architecture:** S4 adds two early returns to `IntervalBAHandler._observe`, anchored on the channel's
subscription ack. S1 moves Periscope's Neon write onto a writer task fed by a bounded job queue. F1 adds a
short-bar pass to the futures gap cron that flags minutes with REST candles, rebuilds them from REST prints, and
backs the old values up to R2 before rewriting. P4 drops the pool reset, and the transaction around a
one-statement flush of at most 15 KiB, with an unnest rewrite only past a measured bar.

**Tech Stack:** uw-stream: Python 3.12, asyncio, asyncpg 0.32.0, pytest, ruff. F1: TypeScript on Vercel (Node 24),
Neon via `getDb()`, R2 via `api/_lib/r2.ts`, vitest.

**Spec:** `docs/superpowers/specs/2026-12-21-uw-stream-tier2-design.md` (approved 2026-12-21; owner answers 2 and
4 revised after this plan's review 1). It is the authority where this plan is silent.

## Global Constraints

- One implementer at a time. Phases run in order: 1 (S4), 2 (S1), 3 (F1), 4 (P4).
- **Branches.** This plan and the spec edits go to `main` first (docs only). Each phase then works on its own
  branch from `origin/main`, in this worktree: Phase 1 on `fix/uw-stream-tier2`, later phases on
  `fix/uw-stream-tier2-s1`, `-f1`, `-p4` (`git switch -c <branch> origin/main` once the previous phase's commits
  are committed). A phase pushes with `git push origin HEAD:main` from its own branch, so a phase held for the
  owner's read never rides along with another phase's push.
- uw-stream checks, run from `uw-stream/` with `F:/dev/strike-calculator/uw-stream/.venv/Scripts/python`:
  `-m ruff check src/ tests/ conftest.py`, `-m ruff format --check src/ tests/ conftest.py`, and
  `-m pytest -q -o addopts="" -p no:cacheprovider`, all passing. `npm run review` seals uw-stream changes but runs
  none of these. `api/` and `scripts/` changes: `npm run review` passes.
- No test reaches a real database, Neon, R2, UW or any outside host (`uw-stream/conftest.py`, the vitest setup
  guards). Test data is made up.
- Every push waits for the owner's go; uw-stream pushes only 16:00–16:45 CT, early in the futures break (owner, 2026-12-22;
  before that, after 15:00 CT). Task 1 (S4) and Task 6 (F1 3b) are
  owner reads: hold them on their branch until the owner says yes to the diff.
- Neon reads (the measurements) only between 05:00 and 18:00 CT.
- Axiom: never add a name to `AXIOM_TOP_LEVEL_KEYS`; new fields go in `meta`, which `serializeMeta` replaces whole
  past `MAX_META_CHARS` (16,000): keep the pass's `meta` to counts and keys.
- Values fixed by the spec:
  - Interval B/A: `_BUCKETS_TO_KEEP` 3; window 300 s; late-tick cutoff
    `max(chain_buckets) - (_BUCKETS_TO_KEEP - 1) * self._bucket_sec`, compared with a strict `<`; the restart
    anchor is the channel's subscription ack, else the first tick's wall-clock time.
  - Periscope: `PERISCOPE_WRITE_QUEUE_SIZE` = 8; `DRAIN_DEADLINE_S` 30.
  - F1: flag and rewrite both need "more than 2% (`FLOW_VOLUME_TOLERANCE`) and at least 1 contract"; the pass
    gets 300 pages (half of `FLOW_PAGE_BUDGET` 600); old values go to R2 before the rewrite; a UW read failure
    or a failed R2 backup warns, a database failure or a rejected UPDATE fails the root.
  - P4: Step 3 is built only if some handler's 95th-percentile flush is over 250 ms, or some handler spends over
    10% of a minute flushing, measured after Step 2.

## Review Focus

1. **S4, a future-stamped tick.** A tick up to 5 minutes ahead (`MAX_FUTURE_SKEW_MS`) can move a chain's newest
   bucket one window forward; an on-time tick must still be judged. (Task 1 test.)
2. **S4, the morning after a deploy.** With the ack the evening before, the 08:30 bucket of a ticker that prints
   nothing overnight must be judged. (Task 1 test.)
3. **S1, a writer that dies.** A cancelled writer, one that ended, or one dead with jobs queued at shutdown must
   not lose jobs silently: the next job, or the drain, starts a new writer. (Task 2 test.)
4. **F1, a contract roll.** A stored bar whose `contract` is NULL or not the scheduled one is never flagged or
   rewritten. (Task 5 test.)
5. **P4, a backlog batch.** A batch of several chunks (up to `BACKLOG_BATCH_MAX` 5,000 rows) still runs in one
   transaction and stays all-or-nothing. (Task 8 test.)

---

## Phase 1: S4

### Task 1: Skip late and pre-start Interval B/A ticks

**Files:**

- Modify: `uw-stream/src/handlers/interval_ba.py`, `uw-stream/tests/test_interval_ba.py`
- Modify: `uw-stream/src/state.py`, `uw-stream/src/router.py`, `uw-stream/tests/test_router.py`
- Modify: `uw-stream/conftest.py` (one autouse fixture, below), `uw-stream/README.md` (Interval B/A section)
- Seven files, over the five-per-phase guideline (a soft limit): the ack anchor needs the router and state.

**Interfaces:**

- Produces in `state.py`: `ChannelMetrics.subscribed_at: datetime | None = None`, the UTC wall-clock time of the
  latest join ack, set by the router where it sets `subscribed = True`, from a new module-level
  `router._now() -> datetime` (`datetime.now(UTC)`), the seam its test patches (Windows' clock ticks every
  15.6 ms, so two back-to-back acks can read the same instant).
- Produces in `interval_ba.py`: a module-level `_now() -> datetime` returning `datetime.now(UTC)` (the same seam
  as `periscope._now`). On `IntervalBAHandler`: `late_ticks_skipped: int` (0) and `_watching_since: datetime |
None` (None until the first `_observe`). At the first `_observe` it is set from
  `state.channels.get(self.name)`'s `subscribed_at` (read with `.get`, so no channel entry is created), or from
  `_now()` when there is none.
- The conftest fixture: every existing Interval B/A test (`test_interval_ba.py`, and
  `test_option_trades_dedupe.py`, which asserts on `_pending_alerts`) feeds ticks at a fixed past instant
  (`_BUCKET_ANCHOR_MS`) with no ack recorded, so the fallback would skip all of them against the real clock. An
  autouse fixture in `uw-stream/conftest.py` pins `_now` to 2000-01-01 00:00 UTC through the
  `sys.modules.get("handlers.interval_ba")` pattern the file's other autouse fixtures use (a direct import breaks
  the probe suites in `test_no_database_guard.py`, which run without `src/` on the path); update the conftest
  docstring's count of autouse fixtures. Not `timestamps._now_ms`: that clock also drives `parse_timestamp`'s
  future-skew check.

- [ ] **Step 1: Write the failing tests.**
  - `test_router.py`: `test_join_ack_records_subscribed_at`: with `router._now` patched, an ack frame sets
    `subscribed` and `subscribed_at` to the patched instant; a second ack at a later patched instant moves it.
  - In `test_interval_ba.py`, an autouse fixture that pops the `option_trades:SPY`, `SPXW` and `QQQ` entries from
    `state.channels` before and after each test (the module-level `state` otherwise carries one test's ack into
    the next), and a new `class TestLateTicks`, built with `_payload`, `_tiny_tick` and the `handler`
    fixture, fed through `handler._transform`, reading fires from `handler._pending_alerts`. "Ask print" is
    `tags=["ask_side"]`; a lone ask print of $300,000 or more clears the $250,000 floor and the 0.75 ratio.
    - `test_late_tick_for_a_pruned_bucket_does_not_fire`: bucket A gets a $500,000 mid print; `_tiny_tick`
      prints land in A+1, A+2, A+3; a $300,000 ask print stamped in A leaves `_pending_alerts == []` and
      `late_ticks_skipped == 1`.
    - `test_late_tick_does_not_recreate_a_bucket_in_a_sparse_chain`: tiny ticks in A, A+1, A+2, A+3, A+6 (the
      prunes leave only A+6); a $300,000 ask print for A fires nothing and `A not in handler._ticks[chain]`.
    - `test_late_tick_for_a_bucket_never_held_does_not_fire`: the chain holds only B; a $1,000,000 ask print for
      B − 900 s fires nothing.
    - `test_late_tick_for_a_held_bucket_below_the_cutoff_is_judged`: the chain holds B − 900 s (a $200,000 ask
      print, under the floor) and B; a second $200,000 ask print for B − 900 s fires, with `trade_count` 2.
    - `test_tick_not_held_at_the_cutoff_or_above_is_judged`: parametrized over B − 300 s and B − 600 s; the
      chain holds only B; a $300,000 ask print for that bucket fires.
    - `test_future_stamped_tick_does_not_skip_an_on_time_tick`: a tiny tick stamped in B+1 lands first; a
      $300,000 ask print in B then fires.
    - `test_bucket_begun_before_the_ack_is_not_judged`: `state.channel(handler.name).subscribed_at` = 10:07:15
      CT on the anchor's date; a $300,000 ask print in the 10:05 bucket fires nothing, one in the 10:10 bucket
      fires; `late_ticks_skipped == 0` (a pre-start skip is not a late tick).
    - `test_opening_bucket_is_judged_after_an_evening_ack` (Review Focus 2): `subscribed_at` = 15:35 CT the day
      before; a $300,000 ask print at 08:30:00.2 CT fires.
    - `test_no_ack_falls_back_to_the_first_tick_clock`: no channel entry, `_now` = 10:07:15 CT; the 10:05 bucket
      is not judged; `handler.name not in state.channels` afterwards.
    - `test_skipped_tick_still_returns_its_row`: the late tick's `_transform` result is the built row.
- [ ] **Step 2: Run them and see them fail:** `-m pytest tests/test_interval_ba.py tests/test_router.py -q
-o addopts="" -p no:cacheprovider -k "TestLateTicks or subscribed_at"`.
- [ ] **Step 3: Implement.**
  - Router: set `subscribed_at` beside `subscribed = True`. State: the field, documented in `ChannelMetrics`'s
    docstring.
  - `_observe`, first line: when `_watching_since` is None, set it as above and log one info line,
    `interval_ba judging starts`, with `channel`, `watching_since` and `source` (`ack` or `first_tick`).
  - After the dedupe check, before `self._ticks.setdefault(...)`:
    1. Return when `bucket_start_epoch < self._watching_since.timestamp()`. Not counted.
    2. With `chain_buckets = self._ticks.get(chain)`: when it is non-empty, `bucket_start_epoch` is not in it, and
       `bucket_start_epoch < max(chain_buckets) - (self._BUCKETS_TO_KEEP - 1) * self._bucket_sec`, add 1 to
       `late_ticks_skipped`, call `rate_limited_log.warning(scope="interval_ba", kind="late_tick_skipped", ...)`
       with `channel`, `option_chain`, `bucket_start_epoch` and `newest_bucket_epoch` in `extra`, and return.
  - Fix the class comment above `_BUCKETS_TO_KEEP`: a bucket 3 windows behind the newest is dropped, and a late
    tick for a bucket no longer held is not judged. Add that the cutoff assumes the window
    (`interval_ba_window_sec`, 300 s) is at least the future-skew allowance (`MAX_FUTURE_SKEW_MS`, 5 minutes):
    with a shorter window, one tick stamped ahead could move the newest bucket far enough to push on-time ticks
    below the cutoff.
  - The conftest fixture. If any existing test acks a channel through the router and then expects an Interval
    B/A fire, set that channel's `subscribed_at` early in the test.
- [ ] **Step 4: Run the uw-stream checks:** all pass.
- [ ] **Step 5: README,** Interval B/A section: a late tick for a bucket the chain no longer holds is stored but
      not judged (`late_ticks_skipped`, log kind `late_tick_skipped`); a bucket that began before the channel's
      subscription ack is not judged (after a mid-session restart, up to 5 minutes with no alert; after an evening
      deploy, nothing is skipped).
- [ ] **Step 6: Commit:** `fix(uw-stream): Never judge an Interval B/A bucket from a late or pre-start tick`,
      footer `Spec: docs/superpowers/specs/2026-12-21-uw-stream-tier2-design.md (Phase 1)`.
- [ ] **Step 7: Owner read.** After the Strict review passes, show the owner the diff with the spec's example (the
      37.5% bucket that fired at 100%) and hold `fix/uw-stream-tier2` until yes.

---

## Phase 2: S1

### Task 2: Periscope writer task and its shutdown

One task, because neither half passes the existing drain tests alone.

**Files:**

- Modify: `uw-stream/src/handlers/periscope.py`, `uw-stream/tests/test_periscope.py`
- Modify: `uw-stream/README.md` (Periscope section)

**Interfaces:**

- Produces in `periscope.py`:
  - `PERISCOPE_WRITE_QUEUE_SIZE: int = 8`.
  - `@dataclass(frozen=True, slots=True) class _WriteJob` with `ticker: str`, `snapshot_ts: datetime`,
    `header: tuple`, `expiry_rows: list[tuple]`, `queued_at: float` (`time.monotonic()`).
  - On `PeriscopeHandler`: `_writes: asyncio.Queue[_WriteJob]` (maxsize 8), `_writer: asyncio.Task | None`,
    `_writer_context: contextvars.Context` (`contextvars.copy_context()` in `__init__`), `_writes_final: bool`.
  - `_queue_write(self, job: _WriteJob) -> None`, `_ensure_writer(self) -> None`,
    `_on_writer_done(self, task: asyncio.Task) -> None`, `async _write_loop(self) -> None`,
    `async _write_job(self, job: _WriteJob) -> None` (replaces `_write(snap, header, expiry_rows)`);
    `_finalize(...) -> None` (was `-> int`); `_reap` and `_flush` stop returning a written count (`_flush`
    returns 0).
  - `PeriscopeHandler.drain(self, deadline_s: float = DRAIN_DEADLINE_S) -> int`, an override with the base's
    signature.
- Retry mode: `_write_job` always runs the write inside `db.refusal_retry()`, and also inside
  `db.single_attempt()` once `_writes_final` is set (it wins, as today's drain write does). So the existing
  `test_drain_flushes_queue_then_writes_in_flight_without_alert`,
  `test_the_drain_write_is_still_one_attempt_inside_refusal_retry` (`(True, False, True)`) and
  `test_a_drain_makes_one_attempt_on_a_refused_connection` pass unchanged.

- [ ] **Step 1: Convert the test helpers.** `_feed(h, payloads) -> int` keeps its meaning (snapshots written):
      record `state.handler(h.name).write_count`, `await h._flush(_taken(h, payloads))`, `await h._writes.join()`,
      return the rise. Add `async def _settle(h)` that awaits `h._writes.join()`, for tests that reach `_finalize`
      through `_on_tick` or `_reap`. Move every existing direct caller onto these.
- [ ] **Step 2: Write the new failing tests.** For retry modes, the fake upsert records
      `db._single_attempt.get()` and `db._refusal_retry.get()` on each call.
  - `test_hung_write_does_not_stop_the_fold`: `upsert` awaits an `asyncio.Event`; three snapshots' frames
    (`_delivery`) all fold; `archive` holds three complete snapshots; `upsert.await_count == 1`;
    `h._writes.qsize() == 2`.
  - `test_jobs_are_written_in_queue_order`: three snapshots, the third finalized incomplete (`stale`) and then
    re-opened by a replay (rule 3 re-opens only the newest key); the upsert's `snapshot_ts` order is first,
    second, third, third.
  - `test_full_queue_drops_the_oldest_job`: with the write hung on job 1, queue 10 more; the two oldest queued
    are never written, `lost_rows` rose by 2, the log holds kind `periscope_write_dropped`, and `sentry.exception`
    and `sentry.message` were not called for it.
  - `test_writer_ignores_the_retry_mode_of_the_code_that_queued_it`: the first job queued inside
    `db.single_attempt()` is written with `_refusal_retry` True and `_single_attempt` False.
  - `test_writer_uses_single_attempt_once_final`: with `h._writes_final = True`, the write sees both True.
  - `test_writer_sees_context_set_before_construction`: a test `ContextVar` set before `PeriscopeHandler()` is
    read inside the fake upsert.
  - `test_failed_write_counts_lost_and_the_next_job_is_written`: the first upsert raises; `lost_rows` +1, one
    `stage=periscope_write` capture, the second job written.
  - `test_a_dead_writer_is_replaced_by_the_next_job`: cancel `h._writer` and let it finish; the next job is
    written.
  - `test_writer_that_died_with_an_exception_is_reported`: `_on_writer_done` called with a finished task holding
    a `RuntimeError` sends one `stage=periscope_writer_died` capture; a cancelled task sends none.
  - `test_finalize_says_queued_and_the_writer_says_written`: the finalized line's `written` is `queued` (in the
    Neon window) or `outside`; a `periscope snapshot written` line carries `outcome`, `seconds`, `waited_s`.
  - `test_drain_writes_queued_jobs_and_in_flight_snapshots_then_stops_the_writer`: no `run()`; after `drain()`,
    every job and in-flight snapshot is written, and `h._writer.done()`.
  - `test_jobs_from_the_drain_flush_run_as_single_attempts`.
  - `test_drain_restarts_a_dead_writer_before_waiting` (Review Focus 3): the writer cancelled with two jobs
    queued; `drain()` writes both.
  - `test_drain_with_a_full_queue_and_a_hung_write_ends_at_the_deadline`: the write hung, 8 jobs queued;
    `drain(deadline_s=0.2)` returns; the writer is cancelled; the abandoned line says 9; `lost_rows` rose by 9.
  - `test_drain_line_reports_jobs_queued_when_it_began`: `queued_jobs` counts the jobs queued before the base
    drain's flush.
- [ ] **Step 3: Run them; they fail.**
- [ ] **Step 4: Implement.**
  - `_finalize` builds the header and expiry rows as today and, when gated, calls `_queue_write`; it keeps the
    archive-first order, `_alert_incomplete`, the finalized line and the `recent` bookkeeping.
  - `_queue_write`: when the queue is full, `get_nowait()` the oldest, `task_done()` for it, add 1 to
    `lost_rows`, `rate_limited_log.warning(scope="periscope", kind="periscope_write_dropped", ...)` naming the
    dropped `snapshot_ts`; then `put_nowait(job)` and `_ensure_writer()`.
  - `_ensure_writer`: when `_writer` is None or done, create it with `asyncio.create_task(self._write_loop(),
name="periscope-writer", context=self._writer_context.copy())` and add `_on_writer_done` as its done-callback
    (reports an exception other than cancellation, like `base.py`'s `_on_flush_task_done`).
  - `_write_loop`: forever `job = await self._writes.get()`; run `_write_job(job)` in `try/except Exception`,
    re-raising when the writer task is cancelling (as `_write` does today: asyncpg raises `InterfaceError`
    mid-cancel), otherwise reporting with `capture_exception` (`stage=periscope_writer`); in `finally`,
    `self._writes.task_done()`.
  - `_write_job`: today's `_write` body, in the retry modes above; `write_count` +1 on success; logs
    `periscope snapshot written`.
  - `_drain_inner`: set `_writes_final = True` first; read `queued_jobs = self._writes.qsize()`;
    `super()._drain_inner()`; finalize the in-flight snapshots (no `single_attempt()` around it now); log
    `periscope drain` with `inflight_snapshots` and `queued_jobs`; `_ensure_writer()` when jobs are queued;
    `await self._writes.join()`; cancel the idle writer.
  - `drain`: `try: return await super().drain(deadline_s)`; in `finally`, when `_writer` is not None and not done,
    count `self._writes.qsize() + 1`, add it to `lost_rows`, log `periscope writes abandoned at drain deadline`
    with the count, and `cancel()` the writer without awaiting it.
  - Update the module docstring for the writer.
- [ ] **Step 5: README,** Periscope section: the writer and its 8-job queue; drop-oldest and kind
      `periscope_write_dropped` (no Sentry event of its own: the backpressure event, rule 6347141, emails the
      `lost_rows` rise); the `periscope snapshot written` line; at a drain deadline, read the abandoned-jobs line
      beside the base's "drain deadline hit" event, whose `lost_rows` counts frames.
- [ ] **Step 6: Run the uw-stream checks; commit:** `fix(uw-stream): Write Periscope snapshots from a writer task
so Neon never stalls the fold`. Full-tier review, then push after 15:00 CT on the owner's go.

---

## Phase 3: F1

Readers searched at plan time (the spec left this open): `futures_bars` over `scripts/`, `nightly/` and
`sidecar/` finds nothing in `nightly/` or `sidecar/`. The `scripts/` readers outside the futures backfill and
repair tools are research and fire-backfill scripts (`grade-periscope-day.mjs`, `backfill-gamma-setup-fires.ts`,
`_lib/gamma-fires-backfill.ts`, `category_b_brainstorm.py`, `aggregate_framework_backtest.py`,
`_probe-research-inventory.ts`). Each queries the table when run, so a rebuilt bar reaches it on its next run.
Phase 3 touches 9 files over Tasks 4–6; each task stays within 5.

### Task 3 (controller): Measure short bars (spec, F1 step 1)

**Files:**

- Create: `docs/tmp/uw-stream-tier2-2026-12-21/measure-f1.ts` (git-ignored scratch) and its output beside it.
- Modify: the spec, an "As measured (F1)" note, made with Edit (status only).

- [ ] **Step 1:** An implementer writes the script. It is read-only: it imports no write function, and it reads
      the schedule from stored decisions (`fetchStoredFrontMonths`), not `fetchFrontMonthSchedule`, which inserts
      decisions. For the last three sessions and all six roots it reads:
  - the stored bars (`fetchFuturesBars`);
  - the 1-minute candles of each scheduled contract (the same UW call `loadCandles` makes in the cron), picked
    with `pickScheduledFront`;
  - for the flagged minutes (all, or 50 a root), the prints (`fetchContractFlow` + `toBar`), one fetch per run of
    consecutive flagged minutes on one contract (at most 60 minutes), as Task 5 will page them.

  It prints, per root and day: minutes checked, set aside (NULL or other contract), days with no stored
  decision, flagged, really short, candle-only, and pages per run and per flagged minute.

- [ ] **Step 2:** The controller runs it between 05:00 and 18:00 CT and works out each root's projected pages per
      run (runs per day × 3 × pages per run). Roots go ahead while their total stays within 200 pages (300 with a
      third spare). If ES or NQ is left out, or nearly every bar is set aside (the contract spelling differs from
      `pickScheduledFront`'s), stop and bring the numbers to the owner (AskUserQuestion).
- [ ] **Step 3:** Record the table and the roots in the spec. Those roots become `SHORT_BAR_ROOTS` in Task 5.

### Task 4: Move `toBar` and `storableContract` into `api/_lib` (3a)

**Files:**

- Create: `api/_lib/futures-bar-rules.ts`, `api/__tests__/futures-bar-rules.test.ts`
- Modify: `scripts/_lib/futures-bar-rules.ts` and every `scripts/` file that imports `toBar` or
  `storableContract` from it (find them with grep; `scripts/_lib/futures-contract-repair.ts` has its own
  unrelated `toBar(row: PgRow)`: leave it)

**Interfaces:**

- Produces from `api/_lib/futures-bar-rules.ts`: `toBar(m: FlowMinute): FuturesBarRow | null` and
  `storableContract(root: FuturesRoot, contract: string, tsIso: string): string | null`, bodies unchanged. Their
  imports (`FuturesBarRow`, `parseContract`, `FuturesRoot`, `FlowMinute`) are all in `api/_lib`. `roundTo4dp`,
  `PRICE_FIELDS` and the re-run helpers stay in `scripts/_lib/futures-bar-rules.ts`.

- [ ] **Step 1:** Move the two functions with their doc comments; importers import them from
      `api/_lib/futures-bar-rules.js` (no re-export from the scripts file, so there is one home).
- [ ] **Step 2:** `api/__tests__/futures-bar-rules.test.ts` (the app coverage run counts the new file, and the
      scripts' tests don't feed it): `toBar` returns null with `ohlc` null; copies OHLC and volume; gives NULL flow
      when `sideSeen` is false and the four flow numbers when true. `storableContract` returns the name for an
      outright of the root and null for a spread or another root's name.
- [ ] **Step 3:** `npm run review` passes; commit: `refactor(futures): Move toBar and storableContract into
api/_lib`.

### Task 5: The short-bar module (3b, part 1)

**Files:**

- Create: `api/_lib/futures-short-bars.ts`, `api/__tests__/futures-short-bars.test.ts`

**Interfaces:**

- Consumes: `fetchFuturesBars`, `StoredFuturesBar`, `updateFuturesBars`, `FuturesBarRewrite`
  (`api/_lib/futures-bars.ts`); `fetchContractFlow`, `PageBudget`, `FlowFetchStop`, `FLOW_VOLUME_TOLERANCE`
  (`api/_lib/futures-flow-repair.ts`); `r2PutObject` (`api/_lib/r2.ts`); Task 4's `toBar`, `storableContract`;
  the `{ contract, row }` minutes `pickScheduledFront` returns.
- Produces:
  - `SHORT_BAR_ROOTS: readonly FuturesRoot[]` (Task 3's list).
  - `isShort(stored: number, other: number): boolean`: `other - stored >= 1 && other > stored * (1 +
FLOW_VOLUME_TOLERANCE)`.
  - `flagShortMinutes(stored, picked): { flagged: FlaggedMinute[]; setAside: number }`, pure, where `stored` is
    `readonly StoredFuturesBar[]`, `picked` is `ReadonlyArray<{ contract: string; row: { ts: string; volume:
number } }>`, and `FlaggedMinute` is `{ bar: StoredFuturesBar; contract: string }`. A stored bar with no
    picked minute is skipped; one whose `contract` is NULL or not the picked contract counts in `setAside`.
  - `groupShortRuns(flagged: ReadonlyMap<FuturesRoot, readonly FlaggedMinute[]>): ShortRun[]`, pure: runs of
    minutes exactly 60 s apart on one contract, at most 60 minutes each, sorted oldest first across roots, ties
    in `FUTURES_ROOTS` order (as the flow pass pages). `ShortRun` is `{ root, contract, minutes: FlaggedMinute[]
}`.
  - `repairShortBars(apiKey: string, inputs: readonly ShortBarInput[], window: { startMs: number; endMs: number
}, budget: PageBudget, runStartMs: number): Promise<ShortBarRun>`, the pass. `ShortBarInput` is
    `{ root, picked }`; the cron passes `ctx.startTimeMs` as `runStartMs`.
    `ShortBarRun` is `{ roots: ShortBarRootResult[]; pages: number; stop: FlowFetchStop }`, and
    `ShortBarRootResult` is `{ root, flagged, setAside, rewritten, unchanged, unreached, guardSkipped,
backupKey: string | null, failure: { kind: 'db' | 'uw' | 'backup' | 'rewrite'; error: unknown } | null }`.
- The pass, in order:
  1. Per input, the stored bars through `fetchFuturesBars(symbol, startIso, endIso)`, one UTC day per call (its
     doc comment: callers read at most a day, about 1,440 rows, so it is not paged), then `flagShortMinutes`. A
     throw is a `db` failure for that root, which takes no further part.
  2. `groupShortRuns`, then page the runs in order with `fetchContractFlow` under `budget`. A throw from it is a
     `uw` failure for that run's root: that root pages nothing more, and the rewrites it has built so far are
     kept.
  3. A flagged minute present in the result's `minutes` is rebuilt with `toBar`. It becomes a rewrite only when
     `isShort(bar.volume, rebuilt.volume)`, with the stored open and close as `wasOpen`/`wasClose` and
     `contract: storableContract(root, contract, ts)`. A minute absent from `minutes`, or whose `toBar` is null,
     counts as `unchanged`. A minute older than `coveredFromMs`, or in a run never paged, counts as `unreached`.
  4. Per root with rewrites: write the stored rows about to be overwritten (`symbol, ts, open, high, low, close,
volume, buyVolume, sellVolume, buyPrints, sellPrints, contract`) as JSONL to R2 at
     `futures-short-bars/{UTC date of runStartMs}/{runStartMs}/{root}.jsonl` (content type
     `application/x-ndjson`, metadata `root` and `rows`), **then** `updateFuturesBars`. A failed R2 write is a
     `backup` failure: that root rewrites nothing. A rejected UPDATE is a `rewrite` failure. `rewritten` counts
     the rows the UPDATE changed, `guardSkipped` the rest.
     - No upload starts at or after `budget.deadlineMs`, and after the first `backup` failure the remaining
       roots skip R2: each is a `backup` failure with nothing rewritten. An upload can take `R2_TIMEOUT_MS`
       (120 s), so this keeps at most one root's upload and UPDATE running past the deadline. As built
       (f5b00f383, re-review 12-23): that root's UPDATE adds up to 33 s per 500 rewrites (`withDbRetry(…, 2,
10_000)`), so 120 + 33 × ⌈n / 500⌉ s; Task 6 caps n at 500 a root a run (153 s).
  - Read the `r2-storage` skill before the R2 call, and add the new prefix to its key list.

- [ ] **Step 1: Write the failing tests** (`vi.mock` the UW fetch module, `../_lib/db.js` and `../_lib/r2.js`):
  - `isShort`: (100, 102) false; (100, 103) true; (10, 11) true; (10, 10.5) false; (0, 1) true; (0, 0.5) false.
  - `flagShortMinutes`: flags a candle volume that passes `isShort`; sets aside a NULL and an other-contract
    stored bar (Review Focus 4); skips a stored bar with no candle.
  - `groupShortRuns`: two flagged minutes with an unflagged one between them make two runs (two fetches); a
    61-minute stretch makes two runs; ES and NQ runs interleave oldest first, ES first on a tie.
  - `repairShortBars`:
    - a candle-only flag (prints equal stored) is `unchanged`, with no backup and no UPDATE;
    - a short minute is backed up to R2 before the UPDATE (assert call order), and its rewrite carries the
      rebuilt OHLC, volume, flow, the scheduled contract and the stored open/close guard;
    - a budget stop reports `stop: 'budget'` and counts the rest `unreached`;
    - a `fetchContractFlow` throw on the second run of ES is a `uw` failure; the first run's rewrite is still
      backed up and written;
    - a failed R2 write is a `backup` failure with no UPDATE for that root, and the next root skips R2 (a
      `backup` failure, no UPDATE, no upload attempted);
    - past `budget.deadlineMs`, no upload starts and the root rewrites nothing;
    - stored bars are read one UTC day per `fetchFuturesBars` call, and the key is
      `futures-short-bars/{date}/{runStartMs}/{root}.jsonl`;
    - a guard-skipped row counts in `guardSkipped`, not `rewritten`;
    - a rejected UPDATE is a `rewrite` failure; a `fetchFuturesBars` throw is a `db` failure.
- [ ] **Step 2: Run them; they fail. Step 3: Implement. Step 4:** `npm run review` passes.
- [ ] **Step 5: Commit:** `feat(futures): Find and rebuild short futures bars from REST prints`.

### Task 6: Wire the pass into the gap cron (3b, part 2)

**Files:**

- Modify: `api/cron/backfill-futures-gaps.ts`, `api/__tests__/backfill-futures-gaps.test.ts`
- Modify: `docs/superpowers/specs/2026-11-06-futures-session-front-month.md` (Open question 4's answer)
- Modify (controller rulings below, 12-23; a first commit before the cron's): `api/_lib/futures-short-bars.ts`
  and its test (the 500 cap), `api/_lib/futures-bars.ts` and `api/__tests__/futures-bars-pglite.test.ts` (the
  retry-safe guards), `api/_lib/r2.ts` (stale header)

**Interfaces:**

- Consumes Task 5's `SHORT_BAR_ROOTS` and `repairShortBars`; the cron's `createRootLoaders`, `pickScheduledMinutes`
  and `ctx.startTimeMs`.
- `RootLoaders.scheduleFor` and `candlesFor`, and `pickScheduledMinutes`, take an optional `{ quiet: true }`.
  A quiet call whose UW read fails (the volume refresh, a candle load, or `assertCandleDepth`) throws a
  `QuietReadError` (a class in the cron file, holding the cause), is not reported (`reportRootFailure`), does not
  add the root to `failedRoots`, and leaves nothing in the memo, so a later pass that needs the root loads again
  and fails it as today. Any other throw (`fetchStoredFrontMonths`, `fetchFrontMonthSchedule`'s decision write,
  a corrupt decision row) propagates as it is and fails the root. A quiet call that succeeds is memoized as today.
- The pass's dates: the CME trade dates of the window's Globex-open minutes, from
  `scanOpenMinutes(windowStartMs - MINUTE_MS, windowEndMs)` (the gap pass's own helper; both its bounds are
  exclusive, so the first argument sits one minute early to count the window's first minute), with
  `firstMinuteMs` the window start. Only those dates go to the schedule, so no decision is written for a date with no session. With no open
  minute in the window (the Saturday 12:00 UTC run), the pass does nothing.
- The pass, after the OHLC pass and before `repairFlow`: for each root in `SHORT_BAR_ROOTS` (in `FUTURES_ROOTS`
  order) that is not in `failedRoots`, and only while `Date.now()` is before `ctx.startTimeMs + FLOW_DEADLINE_MS`,
  get its picked minutes through `pickScheduledMinutes(..., { quiet: true })`; then one `repairShortBars` call with
  a 300-page budget and the same deadline. `repairFlow` starts with `FLOW_PAGE_BUDGET` minus the pages used.
- Failures: a `QuietReadError`, and `uw` and `backup` results, are Sentry warnings naming the root, counted in
  `meta` (`short_read_failures`, `short_backup_failures`); any other throw, and `db` and `rewrite` results, go
  through `reportRootFailure` as `<ROOT> short: …`.
- Status: a root counts as a unit of work beside `gaps.size` and the flow symbols only once its reads succeeded
  (its picked minutes came back), so a run with no gaps and no NULL flow can no longer report `success` over a
  failed rewrite, and a UW outage that fails the other passes' roots still reports `error`, as today. The
  `no gaps` message names the short-bar counts when the pass ran.
- Update the 800 s comment above `config`: past `FLOW_DEADLINE_MS` the pass may finish one root's loads (as
  today's comment counts) or one root's R2 upload and UPDATE (`R2_TIMEOUT_MS` 120 s, plus 33 s per 500-row
  statement), not both, since uploads follow the loads and nothing starts after the deadline;
  540 + 192 s still bounds it only because of the cap below (153 s).
- Ruling (controller, 12-23, after Task 5's re-review): `repairShortBars` keeps at most 500 flagged minutes a
  root a run (one UPDATE statement), the oldest first; the rest count as `unreached` and wait for the next run.
  Without it a root's upload and UPDATE could pass 192 s above 1,000 rewrites.
- Ruling (controller, 12-23, verifier CONFIRMED): `withDbRetry` abandons a timed-out attempt without
  cancelling it, so a retry can find its rows already written and the guard skips them: `rewritten`
  undercounts and `guardSkipped` overcounts (data right). `updateFuturesBars` and `tagFuturesBars` also match
  a row that already holds the values being written, so a retry counts it; `deleteFuturesBars` documents that
  a retry after an applied delete returns fewer rows.

- [ ] **Step 1: Keep the existing tests as they are.** `vi.mock('../_lib/futures-short-bars.js')` with
      `SHORT_BAR_ROOTS` read from a `vi.hoisted` array, empty by default, and `repairShortBars` a `vi.fn` resolving
      `{ roots: [], pages: 0, stop: 'complete' }`. With no roots the cron reads no schedule and calls no UW for the
      pass, so the `no-gap run: makes no UW call…`, halt/weekend and stray-symbol tests hold unchanged.
- [ ] **Step 2: Write the failing tests** (roots set to `['ES']` or `['ES', 'NQ']`):
  - The pass runs after the OHLC pass and before the flow pass, with the picked minutes and a 300-page budget.
  - When it used 300 pages, the flow pass gets 300.
  - Past `FLOW_DEADLINE_MS` from `ctx.startTimeMs` it asks for no new root's minutes.
  - A root the OHLC pass failed is skipped.
  - A candle load failure gives one Sentry warning naming the root, `short_read_failures` 1, the root not failed,
    the run's status unchanged; when the flow pass then needs that root, it loads again and fails it as today.
    The same holds for a volume-refresh failure and a depth-check failure.
  - A `fetchStoredFrontMonths` rejection in the pass fails the root by name (R4: the database failure surfaces).
  - The pass asks the schedule only for trade dates with an open minute: a Saturday 06:00 UTC run asks no date
    after Friday's session; a Saturday 12:00 UTC run makes no schedule read and no UW call, and reports as today.
  - A full UW outage: ES has gaps, NQ has NULL flow, every short-bar read fails quietly; the run's status is
    `error`, as today (the quietly failed roots add no units).
  - A `uw` and a `backup` failure from `repairShortBars` are warnings and `meta` counts; a `rewrite` failure fails
    the root by name, and with no gaps and no NULL flow the run's status is not `success`.
  - `meta` per root: `short_flagged`, `short_rewritten`, `short_unchanged`, `short_unreached`,
    `short_guard_skipped`, `short_set_aside`, `short_backup_key`; `short_pages`, `short_stop`. No new top-level
    Axiom key.
- [ ] **Step 3: Run them; they fail. Step 4: Implement. Step 5:** `npm run review` passes.
- [ ] **Step 6:** Answer Open question 4 in the 11-06 spec: short bars are rebuilt from REST prints by the gap cron
      (this spec), backed up to R2 first, and the live insert stays DO NOTHING. Update the cron's header comment:
      every root in `SHORT_BAR_ROOTS` now loads candles each run, and the pass may decide a front month that
      nothing else had.
- [ ] **Step 7: Commit:** `feat(futures): Rebuild short futures bars in the gap cron`.
- [ ] **Step 8: Owner read.** After the Strict review of Tasks 5 and 6, show the owner `futures-short-bars.ts`
      and the cron diff with one example (a start-short minute, stored volume 40, prints 212, backed up and
      rebuilt) and hold `fix/uw-stream-tier2-f1` until yes. Push away from 06:00 and 12:00 UTC.

---

## Phase 4: P4

### Task 7 (controller): Baseline flush times

- [x] **Step 1:** From the Railway logs (railql, uw-stream service) of one full session, 08:30 to 15:00 CT, read
      every `uw-stream pipeline minute` line; leave out minutes that also carry a hold or split line. Per handler:
      median and 95th-percentile of each minute's mean flush (`flush_s / flushes`), the 95th percentile of
      `flush_max_s`, and each minute's share of `flush_s`. Estimate the round trip from the smallest flushes.
- [x] **Step 2:** Record it in the spec ("As measured (P4 baseline)"), with Edit, naming the proxy: single flushes
      are not logged, so the per-minute mean understates the tail and `flush_max_s` overstates it.

### Task 8: No pool reset; no transaction around one statement of at most 15 KiB

**Files:**

- Modify: `uw-stream/src/db.py`
- Modify: `uw-stream/tests/test_db.py` (where `init_pool` is tested) and `uw-stream/tests/test_db_bulk.py`
- Create: `uw-stream/tests/test_no_session_state.py`

**Interfaces:**

- Produces: `async def _no_reset(conn: asyncpg.Connection) -> None` in `db.py`, passed as `reset=_no_reset` to
  `asyncpg.create_pool` in `init_pool`.

- [ ] **Step 1: Write the failing tests.**
  - `test_db.py`: `test_pool_is_created_with_a_no_op_reset`: the patched `db.asyncpg.create_pool` got
    `reset=db._no_reset`.
  - `test_db_bulk.py`: `test_a_small_one_chunk_batch_runs_without_a_transaction` (the fake connection's
    `transaction()` is never entered; a statement at the cacheable limit runs bare, one character over runs in
    one transaction, and a realistic 500-row flush over it keeps its transaction; `test_db.py` checks the pool
    got `max_cacheable_statement_size=db.MAX_CACHEABLE_STATEMENT_SIZE`), and
    `test_several_chunk_batch_runs_in_one_transaction` (Review Focus 5: a batch over
    `MAX_INSERT_PARAMS` enters `transaction()` once, and a failing second chunk raises with nothing committed).
  - `test_no_session_state.py`: scans `uw-stream/src/**/*.py` and fails on `pg_advisory_lock(`,
    `pg_try_advisory_lock(`, `add_listener(`, `.cursor(`, `set_config(`, or a string literal opening with `SET `,
    `LISTEN ` or `DECLARE ` (regex `["']\s*(SET|LISTEN|DECLARE)\s`). It passes on today's tree, and a second test
    shows the matcher catches each pattern in a planted sample string.
- [ ] **Step 2: Run them; they fail. Step 3: Implement** in `_insert_chunks_with_retry`: when the rows make one
      chunk AND its statement is within the cacheable size (`len(sql) <= MAX_CACHEABLE_STATEMENT_SIZE`, asyncpg's
      15 KiB, also passed to `create_pool` as `max_cacheable_statement_size`), run it on the acquired connection
      without `conn.transaction()`; otherwise as today. A longer statement is prepared unnamed, and under Neon's
      pooler its Bind can reach another server connection outside a transaction (owner decision 2026-12-23,
      "Bare only when small"; spec, P4 step 2).
- [ ] **Step 4: Run the uw-stream checks; commit:** `perf(uw-stream): Skip the pool reset and the transaction
around a one-statement flush`. Strict-tier review and an owner read (`db.py` writes `ws_option_trades`, which
      feeds Take-It; ruled 2026-12-23), then push 16:00–16:45 CT, in the futures break, on the owner's go.

### Task 9 (controller): Measure again and decide Step 3

- [x] **Step 1:** Repeat Task 7 on a session after Task 8 is live. (Done 2026-12-29, on the 12-28 and 12-29
      sessions: spec, "P4: as measured again (Task 9, after Step 2)".)
- [x] **Step 2:** Apply the bar to the per-minute mean's 95th percentile and the share of a minute. When the
      `flush_max_s` 95th percentile lands on the other side of 250 ms from it, bring both numbers to the owner
      (AskUserQuestion) instead of deciding. Record both tables and the decision in the spec. (Done: over the bar
      on share both days; the owner chose to build Step 3, 2026-12-29.)
- [x] **Step 3:** Under the bar, P4 closes. Over it, write a plan addendum for the unnest statements (spec, P4 step
      3: catalog types, `text[]` for jsonb, `ORDER BY ord`, VALUES for the array tables, the pglite-socket probe,
      the first-flush watch and the revert) and send it through the plan review before any code. (Addendum:
      `docs/superpowers/plans/2026-12-29-uw-stream-p4-step3.md`.)

---

## After each phase

- The review tier from the spec's table; fix every finding; the owner's go for each push.
- An "As built" note per phase in the spec, with Edit.

## Review log

- **Review 1 (spec-reviewer, opus, 2026-12-21): revise.** Two owner findings changed owner answers 2 and 4 (S4
  anchors on the subscription ack; F1 backs old values up to R2 before rewriting, since 200 rows overflow Axiom's
  16,000-character `meta`). Settled here: Tasks 2 and 3 merged (neither passed the drain tests alone, and the
  writer now keeps `refusal_retry()` with `single_attempt()` on top at shutdown); the queue-order test rebuilt
  around rule 3's newest-key re-open; the cron's existing tests kept by mocking the new module with no roots by
  default; short-bar roots count toward the run's status; a print failure warns and keeps what was built; a test
  file for the moved helpers (coverage floor); a branch per phase; and the minors (runs of consecutive minutes,
  oldest first across roots, `toBar` null counted, failed OHLC roots skipped, DB failures fail the root,
  `queued_jobs` read first, a done-callback and a writer restart in the drain, the conftest import pattern).
- **Review 2 (spec-reviewer, opus, 2026-12-21): revise, all author findings, settled here.** The pass's dates
  come from `scanOpenMinutes` (no decision for a date with no session; the Saturday 12:00 UTC run does nothing);
  quiet UW failures throw a `QuietReadError` and every other throw fails the root, with a database-failure test;
  a root counts toward the status only once its reads succeed (a UW outage still reports `error`); no R2 upload
  starts past the deadline, and R2 is skipped after its first failure; the router gets a `_now()` seam (Windows'
  15.6 ms clock); the Interval B/A tests reset `state.channels`; `runStartMs` names the run; stored bars are read
  a day at a time; Phase 1's seven files are noted; the window-versus-skew assumption is written down; the P4
  measurement names its proxy. Review limit reached (two). Unchecked by review 2: Sentry rule 6347141's match on
  a `lost_rows` rise, uw-stream's contract spelling against `pickScheduledFront` (Task 3 measures it), Railway's
  log retention for Tasks 7 and 9, and derived tables (such as the futures snapshot) that keep pre-rewrite
  values, which the spec does not promise to update.
