# UW Periscope capture

Raw market readings in this document are illustrative; aggregate statistics are real.

**Date:** 2026-12-07. **Status:** Phase 1 live since 2026-12-08 00:25 CT, phase 2 since
2026-12-09 17:21 CT (both under As built, below).

**As built (phase 1, 2026-12-08):**
- Migration #217 applied to production on 2026-12-07 (`b33c20b66`).
- The uw-stream code reached main as `16e6a9686..d07680598`. Railway deployment
  `42f70322` went live at 00:23 CT on the old 8-socket layout. Every shard joined fully
  acked, with no errors.
- `WS_CHANNELS` gained `,periscope:SPX` at 00:24 CT (11 tokens to 12). Deployment `fed5c3cc`
  booted 9 shards `[45,45,45,43,45,41,1,45,41]`, with `periscope:SPX` alone on conn6
  (joined 1/1 acked) and the option_trades mirrors on conn7/conn8. No
  `periscope_shared_shard` event fired.
- First snapshots, 00:24–00:27 CT, outside the window, so logged only:
  - every 60 s, 17 frames, 17,242 rows over 303 expiries;
  - `complete=true`, `repeated=0`, `invalid=0`, `frame_problems=0`;
  - `lag_s` about 72 throughout. UW stamps a snapshot with the minute it covers and
    finishes sending it about 72 s later, so the 08:30 board lands around 08:31:10 CT.
- Refinements made in review, recorded in the sections above:
  - the stale reaper counts from `inflight_since`;
  - the self-heal binds only to a Periscope-only shard (open question 9);
  - an in-window snapshot that stores no rows alerts (open question 8);
  - tick and router error reports are throttled.
- Not checked: `/metrics`, which needs the `INTERNAL_METRICS_TOKEN` header. The
  pipeline-minute log line shows the same counters (conn6 17 frames/min, `dropped` 0,
  `filtered` 0).
- First session's acceptance, checked at 10:25 CT:
  - 146 headers from 08:00 to 10:25 CT, one per minute with no gap;
  - all `complete`, finalized `closed`, with 2 expiry rows each and `stored_rows`
    386–473;
  - `repeated` and `invalid` 0, and no Periscope alert in Sentry;
  - delivery lag averaged 74.6 s (max 80.6 s);
  - the 08:30 board landed at 08:31:12 CT. It holds 12-08 (154 strikes, 6790–7555) and
    12-09 (246 strikes, 5950–7925).
- Open question 7 answered (owner, 2026-12-08 10:25 CT): Sentry rule 6476937 ("uw-stream:
  Periscope feed alerts (every event)") emails the owner on every event whose `alert` tag
  starts with `periscope_`, at most once per 30 minutes. It covers the shared-shard event
  too.
- **Parity check passed** (owner screenshots, recorded 2026-12-09):
  - 08:30 CT, 0DTE: all 28 strikes from 7170 to 7305 match the stored 08:30 gamma. The
    signs agree, and the magnitudes agree within pixel-reading precision (e.g. 7260
    +940 read vs +941.5 stored, 7280 −640 vs −638.7). The scale factor is 1: UW's chart
    and the feed use the same units.
  - 15:00 CT, set to "Expiry All", so only approximate: near spot, where the 0DTE
    dominates, the bars match the stored 0DTE (7260 gamma ≈ −36,000 vs −36,250; charm
    ≈ −740M vs −738M). Each dot matches the stored 14:59 value (7260 ≈ −46,000 vs
    −45,800). UW's minute label is our `snapshot_ts`, and in the UI's 1m mode a dot is
    the previous minute.
- Found in the parity data (one day; check against later sessions):
  - The 08:28, 08:29 and 08:30 boards are identical, and 08:31 is the first that
    differs. The 08:30 board is the pre-open board; the first to reflect trading is
    stamped 08:31 and lands about 08:32:15 CT.
  - Charm and vanna are 0 at every strike of both expiries until 09:07 CT, then
    non-zero on every board. UW's chart shows a blank Charm panel at 08:30 too.
- Positions (owner's required notes, read from the 08:30 chart). Each strike has two
  bars: their direction is the sign, and their colour is a fixed pair, most likely calls
  (green) and puts (red). Gamma follows the net of the two at every strike read. The
  ratio gamma ÷ net position is a smooth bell, from 0.20 at 7170 to about 0.60 at
  7240–7255 to 0.35 at 7300. It centres near 7245–7250, not the 7234 open.
  - Net positions can therefore be derived from gamma, given the right spot and an IV
    per strike.
  - The call/put split can't be derived: a call and a put at one strike have the same
    gamma. At 7205, about +520 calls and −340 puts show only as net +180 and gamma +80.
  - The first study's spec decides both the derivation and whether the split matters.

**As built (phase 2, 2026-12-09):**
- The code reached main as `a54d24e3d..858304a1f`, with CI green. Railway deployment
  `3e79d835` booted it at 17:20 CT with the archive off. The four `R2_*` variables were
  set as references to `nightly`'s with deploys skipped, and deployment `4739319c` turned
  it on at 17:20:49 CT: `periscope archive on`, 9 of 9 shards connected.
- The first snapshot after that is stamped 19:16 CT. Its object,
  `periscope/raw/2026-12-10/SPX/1796865360000-1796858449461_b20e-0.jsonl.gz`, landed at
  19:17:27 CT, half a second after the snapshot finalized.
- Checked at 19:24 CT:
  - each of the 7 snapshots finalized so far, 19:16 to 19:22 CT, has its object;
  - the newest object, downloaded: 17 lines, 17,289 rows (= `received-rows`, with
    `repeated-rows` and `invalid-rows` 0), 1.57 MB of JSON in 288 KB, and the ETag is
    the body's MD5;
  - no Periscope alert and no other uw-stream issue in Sentry;
  - `periscope_archive.queued_bytes` 0 on every pipeline-minute line; process RSS 127 MB,
    up from 115 MB before the first upload.
- Refinements made in review, recorded in the phase 2 section:
  - a failed TLS handshake (`SSLError`) is a transient failure;
  - a snapshot keeps its newest 256 lines (`MAX_ARCHIVE_LINES`);
  - a third drop kind, `refused`, and a `periscope_archive_dead` alert.
- UW sent no snapshot between 17:21 and 19:16 CT. The self-heal reconnected Periscope's
  socket every 15 minutes through that gap, as designed. Any off-hours stale alert (open
  question 4) has to leave it out.
- Not measured yet: an in-session object's size, and the retry and drop paths against a
  real R2 outage.

**Builds on:** `docs/superpowers/specs/uw-periscope-ws-capture-2026-10-29.md` (status
Plan, never built). That spec's capture phases (P1 migration, P2a plumbing, P2b handler,
P3 enable) are **superseded by this one**. Its read side (P4 reader, P5 side-by-side
panel, P6 study) stands, with the adjustments listed under "Read side" below. Its owner
decisions are kept except where the table under "Decisions" says otherwise.

**Owner decisions behind this doc:**
- 2026-10-02: compact array storage with all-zero rows dropped; SPX only.
- 2026-10-29: keep UW and GEXBot separate and compare them live (10-29 spec Goal, P5);
  keep UW-tuned rules paused until the 1-minute UW data is studied (10-29 Q4).
- 2026-12-07: approach B, a Neon slice plus the full raw board in R2 (below).
- 2026-12-07: Neon should sleep overnight (memory `neon-overnight-sleep`), so nothing
  here writes to Neon outside the session window.
- 2026-12-07 (21:24 CT): build the 10-29 design's capture with the changes in
  "Decisions"; Claude may apply the migration to production with
  `scripts/run-pending-migrations.mts`.

## Goal

Capture Unusual Whales' market-maker Periscope exposures (gamma, charm and vanna per
strike and expiry, websocket `periscope:SPX`) starting before the next session, so they
exist for live reads next to GEXBot and for the first real ML study: does the 08:30 CT
0DTE Periscope snapshot predict where SPX closes?

## Why now

- The channel has no REST endpoint, no history and no backfill (UW docs index, checked
  2026-12-07). Every session not captured is lost for good.
- Nothing captures it today: `uw-stream/src/channel_registry.py` has no `periscope`
  entry, no ref in git history ever had a Periscope handler, and no Neon table holds it.
  `periscope_snapshots` holds the retired scraper's UW data (2025-11-10 to 2026-05-26,
  132 sessions with an 08:25–08:45 CT 0DTE slice) and GEXBot data after that, a different
  measurement (per-strike Spearman with UW ≈ 0.04).
- About 136 sessions have been lost since the scraper stopped.

## The feed (UW docs and UW's example, checked 2026-12-07)

Sources: `https://api.unusualwhales.com/docs/websocket/periscope.md`, and
`github.com/unusual-whales/api-examples/tree/main/examples/ws-stream-periscope-greek-exposure`
(README, log and `raw_sample.jsonl` from a real run on 2026-08-20, outside market hours).
The 10-29 spec's "Known" table has the full list; the facts this design rests on:

- Join `{"channel":"periscope:SPX","msg_type":"join"}`. Frames are
  `["periscope:SPX", {ticker, timestamp, total_rows, has_more, rows}]`.
- `timestamp` is ms epoch, minute-aligned, shared by every frame of one snapshot.
- Up to 1,024 rows per frame; `has_more` is false on the last frame; Σ`rows` =
  `total_rows`. Rows within a frame are unsorted.
- Row: `{"strike": "<decimal string>", "expiry": "YYYY-MM-DD", "gamma", "charm",
  "vanna"}`. UW's sample has the greeks as JSON numbers; accept decimal strings too.
- One snapshot every 60 s **around the clock**, delivered ≈ 71 s after its `timestamp`,
  all frames within ≈ 0.1 s.
- After a fresh join the server restarts the current snapshot from its first frame, so
  rows already received arrive again.
- SPX: 16,375–16,388 rows off-hours; UW engineering puts the in-session ceiling near
  30,000. About 46% are exactly 0/0/0 (far strikes, distant expiries).
- Values are **net** MM exposure (calls and puts combined). No Positions panel. A
  different scale from REST spot-exposures ("do not compare them directly").
- The front two expiries carry ≈ 87% of |charm| and ≈ 38% of |gamma| (31 SPX snapshots,
  pre-market).
- Advanced (personal) plan; not available on Enterprise plans (a refused join returns an
  error frame).

Unknowns that don't block capture (settled after the first session, see Acceptance): the
units and sign against UW's web Periscope; whether a 1-minute snapshot equals the web
UI's 10-minute slice; in-session row counts; weekend and holiday publishing; whether one
(expiry, strike) ever repeats inside a single delivery.

## Decisions

| Topic | 10-29 design | This design | Why |
|---|---|---|---|
| Storage format | `ws_periscope_snapshots` header + `ws_periscope_expiries` rows of `REAL[]` arrays, all-zero rows dropped (10-02) | **Same** | Owner decision; compact |
| Channel | `periscope:SPX` on its own shard (ADR-3) | **Same** | SPX only (10-02). The globals' shard is full (41 + 4 = 45 since `futures_blocks`, `2026-10-28-uw-futures-orderflow-design.md` l.449), so the global `periscope` would move all five globals to a new socket. A per-ticker channel is one new shard, `conn6`, making 9 of the 10 sockets. The two mirror sockets move from `conn6`/`conn7` to `conn7`/`conn8`; the code pairs twins by channel set (`socket_stats.twin_map`), so only docs and comments change |
| Hours written to Neon | Every minute 08:00–15:15 CT weekdays, every 10 min otherwise (Q1 option A, never confirmed) | **08:00–15:15 CT weekdays only** | Neon sleeps overnight (12-07). A write every 10 minutes against a 5-minute suspend would wake it about 144 times a night, each billed at least 5 minutes: the whole night |
| Expiries written to Neon | Every expiry | **The front two** | 87% of charm, about 10× smaller. The full board goes to R2 (phase 2) |
| Identical-snapshot dedupe (`content_hash`, `duplicate_of`) | Yes | **Dropped** | It targeted quiet overnight minutes, which no longer reach Neon; in session the values change every minute |
| Full raw board | Later, its own spec (10-29 Q2) | **Phase 2: every finalized snapshot to R2** | 12-07 approach B: nothing irreplaceable is thrown away |
| Read side | P4 reader, P5 side-by-side panel, P6 study | **Unchanged, later phases** | Owner goal (10-29); scoped out of tonight only |

Approaches considered for where the data lives (12-07): A, a Neon slice only (fastest;
everything else lost); **B, a Neon slice plus the full raw board in R2 (chosen)**; C, R2
only (complete and cheap, but nothing in the app or quick SQL can use it without new
readers). B because the data can never be recovered and R2 storage is cheap.

## Goals

1. From the first session after deploy: SPX's front two expiries, every minute
   08:00–15:15 CT, in Neon (phase 1).
2. A header row per stored snapshot that says whether it arrived complete, so a study
   excludes bad minutes instead of guessing.
3. The "known at" time of every snapshot, so a study never uses one before it arrived.
4. Every finalized SPX snapshot, all expiries, around the clock, kept losslessly in R2
   (phase 2).
5. On trading days, someone is told before the session when the feed has stopped, and
   the same day when it stops or arrives broken during the session. Off-hours alerting
   is open question 4.

## Non-goals

- No reader, panel, analyze-prompt input or rule here (10-29 P4–P6; rules stay paused
  per 10-29 Q4).
- No ML study here; the 08:30 → close study gets its own spec.
- No XSP, VIX or NANOS (10-02: SPX only). Adding them later is a `WS_CHANNELS` entry plus
  a constant, from that day forward.
- No backfill (none exists).

## Anti-goals

- Anything that can take down the other uw-stream feeds (flow alerts, option trades,
  Interval B/A, futures): a crash loop on config, an event-loop stall, unbounded memory.
- Any Neon write outside the window: 08:00–15:15 CT on trading days (to 15 minutes after
  the close on early-close days).
- Silently storing a partial snapshot as if it were whole, or overwriting a complete one
  with a partial one.
- Opening a UW websocket from anywhere but production uw-stream (one token; a second
  connection drops production: memory `project_uw_ws_token_single_machine`).
- Overwriting or deleting any R2 object (r2-storage rule: owner approval).

## Constraints

- uw-stream: Python 3.12, asyncio, asyncpg, Railway. Handlers subclass
  `handlers/base.Handler`: `_transform(payload) -> tuple | None` per payload, then
  `async _flush(rows)` per batch (size 500 or every `ws_batch_interval_ms`, 2 s).
  `run()` calls nothing while the queue is empty and the batch is empty
  (`base.py` 213–218).
- `Settings()` runs at import (`config.py`) and rejects any `WS_CHANNELS` token not in
  `channel_registry.py`; Railway restarts `ON_FAILURE` up to 10 times; a variable change
  redeploys the current build. So the handler deploys before `periscope:SPX` is added
  (memory `uw-stream-ws-channels-deploy-order`), and no new config may refuse boot.
- Railway pushes and variable changes only after 15:00 CT and before 08:30 CT.
- New tables come from a numbered migration in `api/_lib/db-migrations.ts` plus the
  `db.test.ts` updates (CLAUDE.md "DB Migrations"). Main tops out at #216 (2026-12-07),
  so this is **#217**; re-check at build time.
- Shutdown: `_SHUTDOWN_STEP_TIMEOUTS_S` already uses 36.5 s of Railway's 40 s
  `drainingSeconds`, pinned by `test_drain_deadline_fits_railway_draining_seconds`.
  `Handler.drain` bounds `_drain_inner` with `run_bounded`; `_drain_inner` stops the
  consumer, waits for it, then does the final flush under `db.single_attempt()`.
- Trading days: `uw-stream/src/market_calendar.py` has `MARKET_CLOSED_DATES` and
  `EARLY_CLOSE_DATES` (2025–2028), kept in step with `src/data/marketHours.ts` by
  `tests/test_market_calendar.py`. Everything "weekday" below means a trading day by
  that calendar.
- The Neon-sleep design written the same evening
  (`docs/superpowers/specs/2026-12-07-neon-overnight-sleep-design.md`) needs the same
  base hook as phase 1b: a no-op called on every batch-interval timeout and after every
  flush. Phase 1b's `_on_tick` is that hook; that design reuses it rather than adding a
  second one.
- R2 (phase 2): the one private bucket `R2_BUCKET_FULLTAPE`, own prefix, one boto3 client
  per thread, verify every upload, never overwrite or delete (skill `r2-storage`).
- Tests never touch a real database, R2 or the network (uw-stream's conftest blocks
  non-loopback sockets).

## Phase 1a: migration #217

```sql
CREATE TABLE IF NOT EXISTS ws_periscope_snapshots (
  ticker           TEXT        NOT NULL,
  snapshot_ts      TIMESTAMPTZ NOT NULL,  -- UW payload timestamp (minute-aligned)
  total_rows       INTEGER     NOT NULL,  -- UW total_rows
  received_rows    INTEGER     NOT NULL,  -- unique valid (expiry, strike) rows assembled
  invalid_rows     INTEGER     NOT NULL,  -- rows skipped as unparseable
  repeated_rows    INTEGER     NOT NULL,  -- same (expiry, strike) again within one delivery
  nonzero_rows     INTEGER     NOT NULL,  -- rows in the snapshot not all three 0
  stored_rows      INTEGER     NOT NULL,  -- non-zero rows written to the expiry arrays
  expiries_total   SMALLINT    NOT NULL,  -- distinct expiries in the snapshot
  frames           SMALLINT    NOT NULL,
  complete         BOOLEAN     NOT NULL,  -- last frame seen AND received_rows = total_rows
  finalize_reason  TEXT        NOT NULL,  -- closed | superseded | stale | drain
  first_frame_at   TIMESTAMPTZ NOT NULL,  -- receipt wall time of the first frame
  received_at      TIMESTAMPTZ NOT NULL,  -- receipt wall time of the finalizing frame ("known at")
  PRIMARY KEY (ticker, snapshot_ts)
);

CREATE TABLE IF NOT EXISTS ws_periscope_expiries (
  ticker       TEXT        NOT NULL,
  snapshot_ts  TIMESTAMPTZ NOT NULL,
  expiry       DATE        NOT NULL,
  strikes      REAL[]      NOT NULL,  -- ascending
  gamma        REAL[]      NOT NULL,  -- same length and order as strikes
  charm        REAL[]      NOT NULL,
  vanna        REAL[]      NOT NULL,
  PRIMARY KEY (ticker, snapshot_ts, expiry),
  FOREIGN KEY (ticker, snapshot_ts)
    REFERENCES ws_periscope_snapshots (ticker, snapshot_ts) ON DELETE CASCADE
);
```

- Keys are source-derived (UW's `timestamp`), never `NOW()`. The primary keys serve every
  planned read, so no extra index.
- Float4 keeps about 7 significant digits: enough for ranking, sign and correlation.
  SPX strikes (multiples of 5, below 16,777,216) are exact in float4.
- Rollout of 1a: gate, push, then Claude applies it from the **main checkout**
  (`f:\dev\strike-calculator`, the only folder with `.env.local`) once its post-push
  fast-forward has brought in #217, with
  `npx tsx --env-file=.env.local scripts/run-pending-migrations.mts` after checking that
  the ids in `MIGRATIONS` missing from production's `schema_migrations` are exactly
  {217}. `migrateDb` applies every missing id, not only those above the max
  (`api/_lib/db.ts`). Then confirm both tables exist.

## Phase 1b: uw-stream plumbing (10-29 P2a, unchanged in substance)

**Idle tick.** Add `async def _on_tick(self) -> None` to `Handler` (default no-op),
awaited on the consumer task on every batch-interval timeout in `run()` (even when the
batch is empty) and after every flush `run()` performs. Guard it like `_safe_flush`: an
exception is captured (log + Sentry with the repo's tags, `component`, `channel`,
`stage="on_tick"`), never kills `run()`; a `CancelledError` propagates. No existing
handler overrides it, so their behaviour and tests don't change. The Neon-sleep design
reuses this hook (Constraints). Amended after the Task 2 review: a tick runs every 2 s
per handler, so a tick that fails on every call would send about 43,000 Sentry events a
day. Every failure is logged, but Sentry gets the first per handler and then at most one
per 10 minutes. The timed flush and the tick run after the `except TimeoutError` block,
not inside it, so their errors don't carry the timeout as context.

**Error frames.** Two shapes, handled differently:

- **Enveloped** `[channel, {"error": …}]`: unchanged. The router keeps dispatching it to
  the channel's handler, which owns its alert. `futures_blocks` already does
  (`futures_blocks.py` `_reject_error_frame`: an error-level Sentry event once per
  process), and `PeriscopeHandler` does the same (phase 1c).
- **Bare** `{"error": …}` (no channel, so nothing to dispatch to). Today it lands in
  `malformed_envelope`. The router checks for it before that branch and:
  - logs a `rate_limited_log` warning (`kind="uw_error_frame"`) with the text, cut to
    200 characters;
  - sends `capture_message(..., level="error", tags={"component": "router"})` once per
    distinct text per hour, at most 5 such events per hour in all (a text that carries a
    per-frame id can't flood Sentry). The text cache is capped at 100 keys, oldest out
    (R1);
  - doesn't count it as `malformed_envelope`.

The subscription watchdog's "stuck unsubscribed" alert stays as the backstop.

Tests: a tick fires with an empty queue; a tick fires after a size-triggered flush; a
raising `_on_tick` is captured and the loop continues; a bare error frame is logged,
reported at error level once per text per hour and at most 5 times an hour, and not
counted as malformed; an enveloped error frame still reaches its handler (the existing
`futures_blocks` path, now pinned through the router); a non-dict, non-list frame is
still `malformed_envelope`.

## Phase 1c: `PeriscopeHandler`

`uw-stream/src/handlers/periscope.py`, registered under the `periscope:` prefix in
`channel_registry.py` **in the same commit** (a registry entry without its class raises
at boot). Patterns: `gex_strike_expiry.py` for parsing and `rate_limited_log`;
`futures_trades.py` for stateful handling where a newer key closes an older one.

### Per frame

- **Before the queue (`enqueue` override):** a payload whose `ticker` is a string not in
  `PERISCOPE_TICKERS` (`{"SPX"}`) is counted in `filtered`, gets a rate-limited log line
  naming the ticker, and is never queued (`state.py` `HandlerMetrics.filtered`). Every
  other payload goes to `super().enqueue`, including one with an `error` key or with no
  `ticker` at all, so `_transform` can report it. This is the `gex_strike_expiry.py`
  `enqueue` pattern (lines 130–141): filter only a value that parses and differs. A
  refused join arrives as `["periscope:SPX", {"error": …}]` with no `ticker`
  (`uw-stream/README.md` line 398).
- **Error payload:** `_transform` returns `None`, logs a `rate_limited_log` warning with
  the text (cut to 200 characters), and sends one `capture_message(..., level="error")`
  per process, the `futures_blocks` `_reject_error_frame` pattern.
- **`_transform`** validates the rest: `timestamp` through
  `utils/timestamps.parse_timestamp` (epoch ms inside [2000-01-01, now + 5 min]; its
  docstring's reason applies here: one far-future key would become the newest and make
  rule 4 below drop every real frame until a restart), a string `ticker` in the set,
  integer `total_rows`, boolean `has_more`, list `rows`. A bad frame returns `None` with
  a rate-limited log.
- It returns `(ticker, snapshot_ms, total_rows, has_more, rows, received_at)`, where
  `received_at` is the wall-clock UTC time the frame was taken off the queue (from a
  module-level `_now()` that tests patch; no constructor seam, R3).
- `queue_size` class attribute: `PERISCOPE_QUEUE_SIZE` (64 frames: ≈ 3.8 snapshots at
  the off-hours 17 frames, ≈ 2.1 at the 30,000-row in-session ceiling of 30 frames), not
  the 50,000-payload default, so the queue bound is also a memory bound:
  a parsed 1,024-row frame is ≈ 0.37 MB of Python objects, so ≈ 24 MB at the bound
  (measured with `tracemalloc`, 2026-12-07). The service's backpressure policy applies
  when it fills.

### Assembly (`_flush`, in frame order)

In-flight state is keyed by `(ticker, snapshot_ms)`; each holds the rows keyed by
`(expiry, strike)`, `total_rows`, frame count, `first_frame_at`, the receipt time of its
latest frame, invalid and repeated counts, and whether the last frame was seen. Per
ticker the handler also keeps the newest `snapshot_ms` it has seen.

`flush_concurrency` stays 1 (the default): assembly state is not safe under concurrent
flushes. `_flush`, `_on_tick` and the drain all run one at a time, so no lock is needed.

- **Rows.** Strike: decimal string or number, parsed to float. Expiry: ISO date. Greeks:
  number or decimal string; `None`, NaN, infinities or unparseable text make the row
  invalid. An invalid row is skipped and counted in `invalid_rows`; the snapshot can then
  not be complete. One bad row never drops a snapshot.
- **Repeats.** A row whose `(expiry, strike)` is already in this delivery: the last one
  wins, counted in `repeated_rows`. Repeats are normal after a rejoin mid-snapshot (UW
  restarts the snapshot from its first frame), so they don't by themselves make a
  snapshot incomplete. If UW ever listed two roots (AM and PM settlement) at one expiry
  and strike, the unique count would fall short of `total_rows`: incomplete, with
  `repeated_rows` naming the cause, and last-wins would keep one root's values. UW's
  sample can't settle this (it keeps 5 rows per frame), but the 2026-12-18 monthly is
  on every board now, so the first snapshots after enabling show it (Phase 1 ops step 4)
  the evening before the session. If they do, capture keeps running (nothing missed can
  be fetched later), and the owner picks how the roots combine, so the fix can ship
  before the open.
- **Which frames are taken** (per ticker, in order):
  1. Key in flight: add the rows.
  2. Key newer than the newest seen: start a new in-flight snapshot, finalize every
     older in-flight one as `superseded`, and record the new newest key.
  3. Key equal to the newest, finalized *incomplete*, not in flight: re-open it with the
     rows it already held and add the new ones (a replay after a rejoin, or the tail of a
     replay the reaper cut short). The handler keeps the rows of the newest key when it
     finalizes incomplete, until a newer key arrives, so the union of both passes can
     complete it. The write's header guard (below) decides whether the new version
     replaces the stored one, so a merge can never downgrade it.
  4. Anything else (a key finalized complete, or any key older than the newest that is
     not in flight): drop the frame and count it in `dupes_dropped`, with a rate-limited
     log line. Without this rule, late frames of an old snapshot interleaved with a newer
     one would re-open it again and again and write a string of partial versions.
- **Finalize** a snapshot:
  - `closed`: its `has_more = false` frame arrives;
  - `superseded`: rule 2 above;
  - `stale`: in flight longer than `INFLIGHT_STALE_S`, counted from when it went in
    flight (its first frame, or the frame that re-opened it under rule 3; as built,
    `inflight_since`), checked by the reaper in `_on_tick` and at the start of every
    `_flush`. Counting a re-opened snapshot from its original first frame would cut it
    again at the next tick. `first_frame_at` keeps the original first receipt;
  - `drain`: shutdown (below).
  - Rules 1–4 keep at most one snapshot in flight per ticker (rule 2 finalizes every
    older one; rules 1 and 3 only touch the newest key), so no separate cap is needed;
    a test asserts it.
- `complete` = last frame seen AND the unique valid `(expiry, strike)` count equals
  `total_rows`. `received_rows` is that unique count.
- `received_at` = the receipt time of the snapshot's latest frame, which for a closed
  snapshot is the `has_more = false` frame: the "known at" time.
- **Recent keys.** Keep the last `RECENT_FINALIZED_PER_TICKER` finalized keys with their
  `complete` flag, for rules 3 and 4.
- **Drain.** Override `_drain_inner`, not `drain`: call `super()._drain_inner()` first
  (it stops the consumer, waits for it and does the final flush of queued frames), then
  finalize everything still in flight with reason `drain` and write the gated ones under
  `db.single_attempt()`. `drain()`'s `run_bounded` deadline then covers both, and no write
  can race the consumer. Return the base count. Before writing, log the number of
  in-flight snapshots: if the deadline hits mid-write, the base class's deadline event
  counts only the batch and the queue (`base.py` 380–389), so this line is what shows the
  at most one snapshot lost. (The Neon-sleep design's `held_rows` closes that gap for
  every handler.)
- Memory, measured with `tracemalloc` (2026-12-07): a 30,000-row assembled snapshot is
  ≈ 8 MB of Python objects, plus its frames if kept for phase 2 (≈ 11 MB). One snapshot
  in flight plus the newest incomplete one kept for rule 3: ≈ 40 MB at worst, usually
  half that, plus the queue's ≈ 24 MB. A memory
  gauge `f"{self.name}.inflight_rows"` (`memory_stats.register_gauge`, the
  `option_trades.py` and `interval_ba.py` naming) reports the rows held in flight.

### What reaches Neon (the gate)

A finalized snapshot is written only when all hold:

- its `snapshot_ts`, in America/Chicago, falls on a trading day (a weekday not in
  `market_calendar.MARKET_CLOSED_DATES`) and within `NEON_WINDOW_CT`: 08:00 to 15:15
  inclusive, or on a day in `EARLY_CLOSE_DATES` 08:00 to 15 minutes after that day's
  close (13:00 ET is 12:00 CT, so 12:15 CT). The gate is a small pure function in the
  handler module built on the calendar's two tables, so Neon stays asleep on holidays.
- Expiry rows: the snapshot's distinct expiries on or after `snapshot_ts`'s CT date,
  ascending; the first `FRONT_EXPIRY_RANKS` (2) of them. Within each, rows with
  gamma = charm = vanna = 0 are dropped and the rest sorted by strike into the four
  arrays. An expiry with no non-zero row writes no expiry row.
- A snapshot outside the gate is still assembled, logged and alerted on; it writes
  nothing to Neon. (Phase 2 archives every one.)

### Write path

A new `db.py` helper, one transaction inside `_with_db_retry`:

1. `INSERT INTO ws_periscope_snapshots … ON CONFLICT (ticker, snapshot_ts) DO UPDATE SET
   <every non-key column> = EXCLUDED.… WHERE <guard> RETURNING 1`, where the guard is
   `(EXCLUDED.complete AND NOT ws_periscope_snapshots.complete) OR (EXCLUDED.complete =
   ws_periscope_snapshots.complete AND EXCLUDED.received_rows >
   ws_periscope_snapshots.received_rows)`.
2. **Only if a row came back:** `DELETE FROM ws_periscope_expiries WHERE ticker = $1 AND
   snapshot_ts = $2`, then one multi-row `INSERT` of the (at most two) expiry rows.

A complete version always replaces an incomplete one, an incomplete one never replaces a
complete one, and otherwise only a version with more rows wins; an equal replay never
touches stored rows (R6: conditional upsert on a source-derived key). The existing
`bulk_upsert_if_newer` is not used: it updates on `>=`.

Writes happen in three places: `_flush` (closed and superseded), `_on_tick` (the stale
reaper) and the drain. One handler method does the write and its bookkeeping for all
three, because only `_flush`'s writes pass through the base class's `_safe_flush`:

- Success adds 1 to `write_count` (snapshots written to Neon; `_flush` returns its count
  to `_safe_flush`, the other two add it directly). A helper result of `False` (the guard
  kept the stored version, e.g. an equal replay or a retry of an attempt that had
  committed) adds 0, and the log line says `written=no (guard)`.
- A DB failure is logged, reported to Sentry (`stage="periscope_write"`), adds 1 to
  `lost_rows` (here: gated snapshots not written) and is **not** counted as written
  (R4). It never raises out of the method, so one failed snapshot can't stop the others
  in the same batch, except when the task is being cancelled (`task.cancelling()`): then
  it re-raises, as `_safe_flush` does.
- The snapshot is not retried: the next minute's snapshot is independent, and a gap
  shows in the header table.

### Logs, alerts, metrics

- One INFO line per finalized snapshot (inside or outside the gate): ticker,
  `snapshot_ts`, reason, total, received, invalid, repeated, non-zero, stored, expiries,
  frames, complete, delivery lag (`received_at − snapshot_ts`), written to Neon yes/no.
  Never one line per frame.
- **Self-heal** (in `_on_tick`, around the clock): when no SPX snapshot has *closed*
  (its `has_more = false` frame seen) for `STALE_ALERT_MIN`, the handler forces its
  shard to reconnect, at most once per `RECONNECT_COOLDOWN_S`. A rejoin makes UW restart
  the current snapshot, so a socket that is connected but silent costs a few minutes,
  not the session. `main.py` binds each Periscope handler to its shard's
  `Connector.force_reconnect` after building the connectors, but only when every
  channel on that shard starts with `periscope:`, so nothing else reconnects. A shard
  that also holds another channel (one more Lottery ticker or global would fold the
  four globals onto Periscope's shard) is left unbound and sends one Sentry event at
  level `error` at boot, tagged `alert=periscope_shared_shard`, with the shard index and
  the other channels (open question 9). The `stuck_sockets` watchdog can't do this: it
  only acts on trade shards with a twin. A reconnect logs one line with the reason
  `periscope_silent`; a `False` return (no live socket) is logged too.
- **Stale feed** (in `_on_tick`): on trading days (the gate's calendar) from 07:00 CT
  until 5 minutes after the day's Neon window ends (15:20 CT, 12:20 CT on an early
  close), when no SPX snapshot has *closed* for `STALE_ALERT_MIN`, a Sentry event
  `uw-stream periscope stale` at level `error`, at most once per `STALE_ALERT_REPEAT_S`.
  It is keyed on "closed", not "complete", so a feed that flows but never completes
  raises the incomplete alert below and not this one. The baseline is the handler's
  construction time (and each forced reconnect's time for the self-heal), so a boot
  inside the hours doesn't fire at once, and a feed that never delivers fires
  `STALE_ALERT_MIN` after boot. The 07:00 start gives an hour to fix a feed that died
  overnight before the 08:30 snapshot.
- **Routing:** in this Sentry project a new event emails only when its issue first
  opens, and a warning emails nobody, so a repeat of either alert would reach no one
  (memory `sentry-cron-alert-routing`). Both alerts carry the tag
  `alert=periscope_stale` or `alert=periscope_incomplete`, and the rollout adds an
  `every_event` issue-alert rule on those tags, like rule 6345239 ("uw-stream:
  reconnect storm"). Creating the rule needs the owner's OK (open question 7).
- **Incomplete snapshot:** a gated SPX snapshot that finalizes incomplete for any reason
  but `drain`, or that stores no rows (`stored_rows` 0, complete or not), gets a Sentry
  event at level `error` with the reason and counts (`stored_rows` and `nonzero_rows`
  among them), at most once per `INCOMPLETE_ALERT_WINDOW_S` for both causes together.
  `complete` keeps its meaning (open question 8). (`drain` is excluded: every
  after-hours deploy before 15:16 CT would otherwise fire it.)
- `/metrics`: no new fields. The existing `HandlerMetrics` carry it: `queue_depth`,
  `drop_count`, `filtered` (non-SPX payloads), `dupes_dropped` (frames dropped by rule 4),
  `write_count` (snapshots written to Neon), `lost_rows` (gated snapshots whose write
  failed), `flushes`. `write_attempted` counts frames, because the base class adds each
  batch's length. The log lines hold the rest.

### Tests

Inline fixtures built by hand from the documented frame and UW's sample shapes:
17 frames summing to `total_rows` → one complete snapshot, two expiry rows with sorted
arrays and zeros dropped, `received_at` the last frame's time; a newer timestamp → the
older written incomplete (`superseded`); the reaper via patched `_now()` + 181 s and a
tick → `stale`; a replay of a complete snapshot → dropped and counted; a replay of an
incomplete newest snapshot → merged with the rows it held and upgraded (including the
reaper cutting a replay short, then its tail completing it); never more than one
snapshot in flight; a far-future `timestamp` → rejected, the next real snapshot still
written; the self-heal forces one reconnect after `STALE_ALERT_MIN` with no closed
snapshot, not again inside the cooldown, and resets its baseline; late frames of an older,
superseded snapshot interleaved with the newer one → dropped, written once; a rejoin
mid-snapshot (frames 1–6, then 1–17 again) → one complete snapshot, `repeated_rows`
counted; a genuine duplicate `(expiry, strike)` → incomplete, counted; the helper's guard
(complete beats incomplete, incomplete never beats complete, equal counts don't write);
null / NaN / string greeks; string and number strikes; a snapshot at 07:59, 08:00, 15:15,
15:16 CT, on a Saturday, on a `MARKET_CLOSED_DATES` holiday and at 12:15 / 12:16 CT on an
early-close day → gate respected; front-two ranking on a Friday (next expiry Monday) and
with an expiry before the CT date present; drain: queued frames are flushed first, then
in-flight snapshots are written with `drain` and don't alert; the stale alert fires
inside its hours and not outside or on a holiday, not at once after boot, once per
repeat window, keyed on closed (an incomplete but flowing feed doesn't fire it), with the
`alert` tag; an error payload with no `ticker`, sent through `enqueue` and `run()` → not
filtered, one error-level Sentry event per process, no row; DB
failure → Sentry, `lost_rows` + 1, not counted, the next snapshot in the batch still
written (R4); a write from the reaper updates `write_count`; a non-SPX ticker → `filtered`
and never queued; the registry resolves `periscope:SPX` and accepts the token; the shard
map with `periscope:SPX` appended to production's channel list puts it alone in `conn6`
(`tests/test_channel_shards.py`).

## Phase 1 ops: enable the channel

Preconditions: #217 applied on production, the 1b + 1c deploy at SUCCESS, shards
connected, no restarts. Also check that no other session has pending uw-stream changes
about to deploy (the Neon-sleep batching work touches uw-stream).

1. Read `WS_CHANNELS` back (only that variable; the service also holds `UW_API_KEY`).
2. **Pre-flight, locally, no network:** build `Settings` in the uw-stream venv with dummy
   values for the required variables and the new `WS_CHANNELS` (the value read back plus
   `,periscope:SPX`), and print `channel_shards`. Expect 9 shards, `periscope:SPX` alone
   in `conn6`, the mirrors in `conn7`/`conn8`, every other shard unchanged. Then check
   the Sentry alert rules and dashboards for any that name `conn6` or `conn7` (the mirror
   sockets' old names) and list what has to change.
3. Append `,periscope:SPX` at the **end** and set it. The change redeploys the service:
   after 15:00 CT, before 08:30 CT.
4. Verify: the boot log's shard map matches the pre-flight; `shard joined` for `conn6`;
   `/metrics` shows the channel `subscribed` and `filtered` at 0; no error frames;
   finalized-snapshot log lines within about 2 minutes (UW publishes around the clock),
   and the first few say `complete=true`, `repeated=0`, `invalid=0`. A repeat count above
   0 on every snapshot is the AM/PM roots case ("Repeats" above): tell the owner that
   evening.
5. With the owner's OK (open question 7), create the `every_event` Sentry rule on the
   `alert` tags (see "Routing"), the way rule 6345239 was made.
6. Rollback: remove `periscope:SPX` from `WS_CHANNELS`, same time window. Never remove the
   handler or registry entry while the token is configured: boot validation would reject
   it and crash-loop every channel.

## Phase 2: the raw board in R2

Every finalized SPX snapshot (all expiries, every hour, complete or not) becomes one R2
object.

- **Key, write-once:**
  `periscope/raw/{YYYY-MM-DD}/SPX/{snapshot_ms}-{writer_id}-{n}.jsonl.gz`, where the date
  is `snapshot_ts`'s UTC date, `writer_id` is fixed per process (boot epoch ms plus 4
  random hex digits) and `n` is a process-wide counter, taken when the snapshot is
  finalized. Each finalized version gets its own key, so a replay after a restart or an
  upgrade never lands on an earlier object, and phase 3 keeps the most complete version
  per `snapshot_ms`. An upload retry reuses its key with identical bytes, the one case
  where a key is written twice, and it can't change what is stored.
- **Body:** the snapshot's frame payloads in arrival order, one per line, re-serialized
  with orjson (value-identical to what was received, not byte-identical: the router has
  already parsed them), gzip'd. A snapshot keeps its newest 256 lines, about 15
  deliveries, so a board UW replays over and over can't grow without bound.
- **Metadata:** `ticker`, `snapshot-ms`, `total-rows`, `received-rows`, `invalid-rows`,
  `repeated-rows`, `frames`, `complete`, `finalize-reason`, `received-at`, `writer-id`.
- **Off the event loop:** on finalize, the handler serializes the frames with orjson (a
  few ms; ≈ 3 MB of JSON for a 30,000-row snapshot, 124 KB per 1,024-row frame measured
  2026-12-07) and puts the bytes on a bounded queue of `ARCHIVE_QUEUE_MAX` snapshots
  (≈ 60 MB at in-session size), with a memory gauge for its depth. One worker thread owns its own boto3 client
  (`verify=True`, standard retries) and does gzip, `put_object`, then `head_object`:
  `ContentLength` equals the body length and the ETag equals the body's MD5 (single-part
  put). The snapshot being uploaded stays at the head of the queue until it lands, so an
  R2 outage fills the queue instead of draining it into drops (plan review, 2026-12-09).
  A transient failure (no response, a failed TLS handshake, an HTTP 5xx, 408 or 429)
  retries with a backoff that doubles to 60 s and no count limit; any other failure
  (another 4xx, a verify mismatch) retries `ARCHIVE_RETRIES` times, then is dropped and
  counted. A full queue drops the oldest, the one being retried included, counted. Either
  drop, or a snapshot the archive refuses as malformed, sends a Sentry warning at most
  once per 15 minutes per kind. If the boto3 client can't be built, or the worker loop
  itself fails, the archive stops for that process and sends one Sentry error
  (`alert=periscope_archive_dead`). boto3 adds ≈ 30 MB to the process (import and one
  client, tracemalloc 2026-12-09). The archive module turns urllib3's `InsecureRequestWarning`
  into an error with `warnings.simplefilter` (r2-storage TLS rule); that filter applies
  to the whole process. The Sentry SDK's transport also uses urllib3, with verified TLS,
  so the filter changes nothing there unless some request would go out unverified, and
  then refusing it is the point.
- **Worker thread:** a daemon thread, with a stop flag checked between objects, and a
  boto3 client with short timeouts (`connect_timeout` 5 s, `read_timeout` 15 s), so a
  put in progress at SIGTERM can't hold the interpreter past Railway's 40 s
  `drainingSeconds` the way a non-daemon thread on boto3's 60 s defaults would.
- **Config:** the four `R2_*` variables on the uw-stream service. All four set: archive
  on. None set: archive off, one INFO line at boot. **Some set: archive off, a Sentry
  error naming the missing variables (names only), Neon capture unaffected.** Config
  never refuses boot.
- **Lifecycle:** `main.py` starts the worker after config and stops it at shutdown. At
  SIGTERM the archive takes no time from the 40 s budget: snapshots still queued are
  dropped and counted in one log line. Deploys happen after hours; the new process's
  replay re-delivers the current snapshot.
- **Dependency:** `boto3` in `uw-stream/requirements.in`, re-locked with uv.
- **Two commits:** 2a adds the dependency, `archive.py` and its tests, wired to nothing;
  2b wires it into the handler, `config.py` and `main.py`. Both follow the Railway push
  window: `uw-stream/railway.toml` watches `uw-stream/**`, so even 2a rebuilds and
  redeploys every feed.
- **Rollout:** push after 15:00 CT; deploy SUCCESS; then set the four variables with
  deploys skipped and redeploy once, so the service never runs with a partial set.
  Prefer Railway reference variables pointing at the `nightly` service's copies
  (`${{nightly.R2_ACCESS_KEY_ID}}` style), so no secret passes through Claude; otherwise
  values via the CLI's stdin, never printed (memory `railway-cli-sets-secrets`). The
  builder confirms the exact CLI flags and reference syntax in Railway's docs.
- **Prefix rule:** only `periscope/`; never a key under `fulltape/`.
- **Tests:** a new version never reuses a key, across versions and restarts, and a retry
  reuses its own; partial config → off + one
  Sentry error, boot continues; upload verify failure → retried then dropped and
  counted; queue overflow drops the oldest; serialization round-trips the frames; boto3
  stubbed, no network.

## Phase 3: compaction to Parquet (its own spec, later)

Not built here. Requirements the later spec must meet:
- A backlog planner: compact every `periscope/raw/` UTC date that has no Parquet yet
  (nightly runs Tue–Sat; raw days exist seven days a week).
- A `min_seconds` budget in nightly's `STEPS` that keeps
  `test_pipeline_order_and_reserve` and `test_deadline_constants_bound_the_run` true.
- Memory: one SPX day is 23–43 million rows; process per hour or stream.
- Keep the most complete version per `snapshot_ms`; verify row counts and the upload;
  write-once keys (no overwrite without the owner).
- A DuckDB reader in `ml/src/utils/` (`hive_partitioning`, `union_by_name`).

## Read side (10-29 P4–P6, later)

Stands as designed in the 10-29 spec, with these adjustments:

- The reader serves the two stored expiries (0DTE and the next); every expiry beyond
  that is in R2 only.
- No `duplicate_of` handling (no header-only rows).
- Columns differ from the 10-29 DDL (its lines 725–740), and two names changed meaning:
  - its `last_frame_at` is `received_at` here;
  - its `nonzero_rows` meant rows stored, which is `stored_rows` here; `nonzero_rows` here
    counts non-zero rows in the whole snapshot, most of which are not stored;
  - its `expiries` meant expiry rows written, which here is the count of
    `ws_periscope_expiries` rows (at most 2); `expiries_total` counts every expiry in the
    snapshot.

  Anything in P4–P6 that names the old columns uses these.
- The P6 study reads Neon for 08:00–15:15 CT and R2 for everything else.
- The P3 owner screenshot parity check moves into this doc's Acceptance.
- **Scale.** The stored `gamma`, `charm` and `vanna` are UW's net Market Maker exposure,
  not the dollarized `*_per_one_percent_move_oi` values of UW's REST spot-exposure
  endpoints (`spot_exposures`, `strike_exposures`, `greek_exposure_strike`), and not
  GEXBot's values (`periscope_snapshots`). No chart, panel, prompt or study puts them on
  a shared axis, or adds or subtracts one from another. A comparison uses sign, rank or
  correlation. The side-by-side panel against GEXBot follows the same rule.

## Thresholds and constants

| Name | Value | Why |
|---|---|---|
| `PERISCOPE_TICKERS` | `{"SPX"}` | Owner, 2026-10-02 |
| `NEON_WINDOW_CT` | 08:00–15:15 inclusive on trading days (to the close + 15 min on early closes), by `snapshot_ts` | Pre-open build-up through settlement; the 08:30 snapshot is the study's input; Neon sleeps outside it |
| `FRONT_EXPIRY_RANKS` | 2 | 87% of charm; 0DTE plus the next expiry |
| Zero row | gamma = charm = vanna = 0 → not stored | ≈ 46% of rows |
| `PERISCOPE_QUEUE_SIZE` | 64 frames | ≈ 3.8 in-session snapshots, ≈ 24 MB parsed; makes the queue a memory bound |
| `INFLIGHT_STALE_S` | 180 | Frames of one snapshot land within ≈ 0.1 s; three missed minutes is a lost tail |
| In flight per ticker | 1 (by the frame rules, asserted in tests) | R1 bound, ≈ 40 MB worst case with the kept rule-3 snapshot |
| `RECONNECT_COOLDOWN_S` | 900 | One forced reconnect per 15 minutes at most; a rejoin restarts the current snapshot |
| `RECENT_FINALIZED_PER_TICKER` | 4 | Remembers recent keys for the replay rules |
| `STALE_ALERT_MIN` | 5 | Five missed publishes (no snapshot closed); triggers the self-heal around the clock and the alert in its hours |
| Stale-alert hours | 07:00 CT to the Neon window's end + 5 min, trading days | An hour's warning before 08:00; covers the window plus delivery lag |
| Alert level and tags | `error`; `alert=periscope_stale` / `alert=periscope_incomplete` / `alert=periscope_shared_shard` | The first two routed by an `every_event` rule (open question 7); the shared-shard event fires once per boot |
| Error-frame Sentry cap (router) | 1 per text per hour, 5 per hour in all | A text with a per-frame id can't flood Sentry |
| `STALE_ALERT_REPEAT_S` | 1,800 | One alert per 30 minutes at most |
| `INCOMPLETE_ALERT_WINDOW_S` | 900 | One alert per 15 minutes at most |
| Error-text cache | 100 keys; one Sentry message per text per hour | R1 |
| `ARCHIVE_QUEUE_MAX` | 20 snapshots | 20 minutes of R2 outage, ≈ 60 MB of serialized JSON in session |
| `ARCHIVE_RETRIES` | 3 | For a non-transient failure, then drop and count; a transient one retries until it lands, is evicted or the process stops |

All are module constants: no env vars (R7). The only config changes are the
`WS_CHANNELS` value (phase 1) and the four `R2_*` variables (phase 2).

## Volume and cost

- **Neon:** per gated snapshot, one header row and at most two expiry rows. UW's sample
  had about 730 front-two rows including zeros; at 16 bytes per non-zero strike (four
  float4 arrays) plus overhead, roughly 10–15 KB per snapshot, × 436 snapshots ≈ 5–7 MB a
  day, about 1.5–2 GB a year. Measured after the first week.
- **R2:** a gzip'd 16,386-row synthetic snapshot built from UW's sample shapes was 252 KB
  (spec review, 2026-12-07); in session it should be up to about 460 KB. 1,440 objects a
  day ≈ 0.4–0.6 GB a day, 150–220 GB after a year, about $2–3.50 a month of storage at
  R2's $0.015/GB-month. About 43k puts and 43k heads a month: within R2's free operation
  tiers.

## Files by phase

- **1a:** `api/_lib/db-migrations.ts`, `api/__tests__/db.test.ts`.
- **1b:** `uw-stream/src/handlers/base.py`, `uw-stream/src/router.py`, their tests.
- **1c:** `uw-stream/src/handlers/periscope.py` (new), `uw-stream/src/channel_registry.py`,
  `uw-stream/src/db.py`, `uw-stream/src/main.py` (the self-heal binding) and its test in
  `tests/test_main.py`, `uw-stream/tests/test_periscope.py` (new), the db helper's tests in
  `tests/test_db_bulk.py`, the shard-layout test in `tests/test_channel_shards.py`
  (whose `PRODUCTION` list, dated 2026-10-29, gains `futures_blocks`, so the new test
  exercises the 41 + 4 = 45 globals shard; the existing expectations it changes are
  updated with it). The plan splits 1c into the db helper, the handler with its
  registry entry, and the docs, each its own commit. Docs and comments:
  - `uw-stream/README.md`: the channel table (which also still says 3 globals); line 40's
    "8 sockets: 6, plus 2 mirror" becomes 9 (7 plus 2); line 43's "`futures_blocks` is
    registered but not in production" is stale (it is in production since the globals
    shard went to 41 + 4); every mirror reference from `conn6`/`conn7` to
    `conn7`/`conn8` (lines 82–87, 144, 603, 795, 820, 941, 1053, 1380 as of
    2026-12-07); the table list near line 218.
  - Comments naming the mirrors: `src/config.py` (lines 189, 495),
    `src/socket_stats.py` (line 4) and `src/stuck_sockets.py` (lines 3–4).
  - CLAUDE.md (uw-stream line).
  - The `unusual-whales-websocket` skill ("periscope captured"). It is a local file in
    the main checkout (`.claude/skills/` is not tracked for it), so it's edited there,
    not committed.
- **2:** `uw-stream/src/archive.py` (new), the handler hand-off, `uw-stream/src/config.py`,
  `uw-stream/src/main.py`, `uw-stream/requirements.in` + `requirements.txt`, tests. Docs:
  CLAUDE.md (env table, uw-stream R2), `.env.example` if it lists uw-stream variables, the
  `r2-storage` skill (new prefix and writer).

## Rollout tonight (phase 1)

Pushes and variable changes after 15:00 CT and before 08:30 CT.
1. 1a: gate, review, commit, push. Apply #217 with the migration script after checking
   that the ids missing from production's `schema_migrations` are exactly {217};
   confirm the tables.
2. 1b and 1c: uw-stream tests and ruff, review, commit each; one push for both. Wait for
   the Railway deployment SUCCESS, shards connected, no restarts.
3. Ops: append `periscope:SPX`; verify as above.

Order matters: the tables before `WS_CHANNELS` (or every flush fails); the handler deploy
before `WS_CHANNELS` (or uw-stream crash-loops).

## Acceptance after the first session

- 436 SPX header rows for the day (08:00–15:15 CT), at least 99% `complete`.
- The 08:30 CT snapshot present and complete; `received_at − snapshot_ts` 60–90 s.
- Two expiry rows per header (fewer only when an expiry has no non-zero row); array
  lengths equal and equal to the header's `stored_rows` summed.
- About 1,440 finalized-snapshot log lines for the 24 hours, almost all complete.
- No Neon write outside the window (header `snapshot_ts` range).
- **Owner screenshot parity check** (from 10-29 P3): at one :x0 minute in session, the
  owner notes UW web Periscope 0DTE gamma for 5 strikes near spot. Pass = the same sign at
  all 5 and magnitudes within ±2%. A constant scale factor is recorded here, not failed.
  An inverted sign blocks any reader from labelling values "MMs long gamma". Also record
  whether the web UI's 10-minute slice equals the 1-minute snapshot at that minute.
  **Positions notes are required** (owner, 2026-12-08). At the same minute, the owner
  notes the Positions bars for 2 of the 5 near-spot strikes, plus Positions and Gamma for
  3 strikes away from spot where the position is large but the gamma is small. The owner
  reads Positions first, and has seen days where a large position mattered while its
  gamma was small. The far strikes test exactly that case: per-contract gamma shrinks
  away from spot, so gamma alone understates them. The stream carries no positions, so
  these notes test whether positions can be derived as gamma ÷ (per-contract
  Black-Scholes gamma × a constant). They are data for the first study's spec, which
  decides the derivation, not a pass/fail line here.
- No new Sentry errors from the other handlers; no `drop_count` growth on any handler.

## Open questions (defaults in use)

1. Neon retention: keep everything; it is about 2 GB a year.
2. Raw R2 objects after phase 3: keep; any delete is an owner decision.
3. `FRONT_EXPIRY_RANKS` 2 is enough for the first study (it needs 0DTE). R2 holds every
   expiry from phase 2 on; between phase 1 and phase 2 the far expiries are not kept.
4. **Answered 2026-12-09: no off-hours or weekend stale alerts** (owner: "leave it off").
   Phase 1's alert covers trading days 07:00 to the window's end.
5. **Answered 2026-12-09: the same bucket and the same key as `nightly`** (owner: "none of
   this stuff is sensitive data"). Phase 2 sets uw-stream's four `R2_*` variables as
   reference variables to `nightly`'s copies. Was: R2 credentials for uw-stream. Default:
   the same bucket-wide key the `nightly` service uses (reference variables). The
   alternative was a separate key scoped to a new bucket, which keeps a uw-stream leak
   from reaching the Full Tape and GEXBot objects.
6. **Answered 2026-12-09: start after 15:00 CT that day.** Was: when phase 2 follows.
   Default: Tuesday 2026-12-08 after 15:00 CT.
7. **Answered 2026-12-08: yes, rule 6476937 (As built).** Was: may Claude create the `every_event` Sentry rule for the two Periscope
   alerts (tags `alert=periscope_stale`, `alert=periscope_incomplete`, email to the
   owner, throttled to once per 30 minutes)? Without it a repeat alert reaches no one.
   The boot-time `alert=periscope_shared_shard` event could join the same rule; left
   out, only its first boot emails, which is enough for a layout that lasts until a
   deploy changes it.
   Default until answered: the alerts fire at level `error` and only the first one of
   each issue emails.
8. **Owner:** should `complete` also require `total_rows > 0`? Default: no. A snapshot
   inside the window with no stored rows raises the incomplete alert instead (Task 4
   review).
9. **Owner:** keep the four global channels off Periscope's socket in the shard layout
   itself? They fold onto the first family shard with room, which today is option_trades
   (41 + 4 = 45). One more Lottery ticker or one more global would put them on
   Periscope's shard. Default: the self-heal binds only to a Periscope-only shard, and
   otherwise stays off and reports at boot. Changing the layout instead could add a 10th
   socket, at UW's cap.

## Left to the builder

- Test layout and fixture construction.
- The exact SQL text of the write helper, within the rules above.
- How frames are kept for the phase 2 archive (the handler already holds them during
  assembly).
