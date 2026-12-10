# UW Periscope Capture, Phase 2 (Raw Board in R2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Archive every finalized `periscope:SPX` snapshot (all expiries, around the clock, complete or not) as one write-once gzip'd JSONL object in R2, so nothing UW publishes on the channel is lost after the Neon slice is cut.

**Architecture:** A new `uw-stream/src/archive.py` owns a bounded drop-oldest queue and one daemon worker thread with its own boto3 client; the thread gzips, puts, heads and verifies each object, retrying a failed upload with the same key and the same bytes. The Periscope handler serializes each accepted frame with orjson when it arrives, keeps the lines on the snapshot, and hands a frozen copy to the archive at every finalize. `main.py` builds the archive from the four `R2_*` variables (all set: on; none: off with an INFO line; some: off with a Sentry error naming them), binds it to the handler before the sockets open, and stops it after the handler drains.

**Tech Stack:** Python 3.12 asyncio + threading, boto3/botocore (`Stubber` in tests), orjson, gzip; pytest (`asyncio_mode = "auto"`), ruff.

**Spec:** `docs/superpowers/specs/2026-12-07-uw-periscope-capture-design.md`, section "Phase 2: the raw board in R2", the `ARCHIVE_*` rows of "Thresholds and constants", "Files by phase" item 2 and open question 5 (answered: the same bucket and key as `nightly`). Read the phase 1 handler (`uw-stream/src/handlers/periscope.py`) before Task 2.

## Global Constraints

- Worktree `f:\dev\strike-calculator\.worktrees\periscope-capture`, branch `periscope-capture`, synced to origin/main at `7c296a85c`.
- Key, write-once: `periscope/raw/{YYYY-MM-DD}/SPX/{snapshot_ms}-{writer_id}-{n}.jsonl.gz`; the date is the **UTC** date of `snapshot_ts`; `writer_id = f"{boot_epoch_ms}_{secrets.token_hex(2)}"` (13 digits, `_`, 4 hex); `n` is the archive's counter, taken at `submit` (= at finalize), starting at 0. Prefix `periscope/` only; never a key under `fulltape/`. Nothing in this plan deletes or overwrites an R2 object, except a retry re-putting its own key with identical bytes.
- Body: each accepted frame payload (as built: the snapshot's newest 256, `MAX_ARCHIVE_LINES`) re-serialized with `orjson.dumps`, in arrival order, each line ending `\n`, gzip'd once with `gzip.compress(body, compresslevel=6, mtime=0)`. `ContentType="application/gzip"`, no `ContentEncoding`.
- Metadata (all values ASCII strings): `ticker`, `snapshot-ms`, `total-rows`, `received-rows`, `invalid-rows`, `repeated-rows`, `frames`, `complete` (`"true"`/`"false"`), `finalize-reason`, `received-at` (ISO 8601 UTC), `writer-id` (added by the archive).
- Constants in `archive.py`, no env vars (R7): `ARCHIVE_QUEUE_MAX = 20` snapshots (the one being uploaded included), `ARCHIVE_RETRIES = 3`, `_BACKOFF_FIRST_S = 1.0`, `_BACKOFF_CAP_S = 60.0`, `DROP_ALERT_WINDOW_S = 900`, `CONNECT_TIMEOUT_S = 5`, `READ_TIMEOUT_S = 15`, `GZIP_LEVEL = 6`, `R2_VARIABLES = ("R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_ENDPOINT_URL", "R2_BUCKET_FULLTAPE")`.
- **Retries** (spec review, 2026-12-09; the queue is sized for "20 minutes of R2 outage", so an outage must fill it, not drain it into drops). The item being uploaded stays at the head of the queue until it lands. Waits double from `_BACKOFF_FIRST_S` to at most `_BACKOFF_CAP_S`, through the stop event.
  - **Transient failure** (no response: `EndpointConnectionError`, `ConnectTimeoutError`, `ReadTimeoutError`, `ConnectionClosedError`, and as built `SSLError`; or an HTTP 5xx, 408 or 429, or the codes `SlowDown`, `RequestTimeout`, `InternalError`, `ServiceUnavailable`): retried with no count limit, until it lands, `stop()` is called, or a full queue evicts it.
  - **Any other failure** (another 4xx such as `AccessDenied` or `NoSuchBucket`, a verify mismatch, an unexpected exception): retried `ARCHIVE_RETRIES` times, then dropped and counted in `upload_drops`.
  - **Overflow:** a `submit` that finds `ARCHIVE_QUEUE_MAX` items evicts the oldest, the head, even mid-upload: it sets that item's `evicted` flag, counts `overflow_drops`, and the worker, checking the flag before each attempt, moves on. A put that lands after its item was evicted still counts as `uploaded`.
- boto3 client, built inside the worker thread and used by no other thread: `boto3.client("s3", endpoint_url=…, aws_access_key_id=…, aws_secret_access_key=…, region_name="auto", verify=True, config=Config(signature_version="s3v4", connect_timeout=CONNECT_TIMEOUT_S, read_timeout=READ_TIMEOUT_S, retries={"mode": "standard"}, request_checksum_calculation="when_required", response_checksum_validation="when_required"))`. The checksum settings match `api/_lib/r2.ts` (R2 and the SDKs' default checksums). `start()` calls `warnings.simplefilter("error", urllib3.exceptions.InsecureRequestWarning)` (r2-storage TLS rule).
- Verify after every put: `head_object` `ContentLength == len(body)` and the ETag, quotes stripped, `== hashlib.md5(body, usedforsecurity=False).hexdigest()`. A mismatch is a failed attempt of the "any other" kind.
- Memory: boto3 adds about 30 MB to the process (import ≈ 19 MB, client ≈ 12 MB; tracemalloc, spec review 2026-12-09), on top of the spec's handler figures and the queue's ≈ 60 MB worst case.
- Config never refuses boot. Logs and Sentry events carry variable names, keys and counts, never a credential or row data.
- The archive must never stop or slow the Neon capture: `submit` never blocks and never raises; the handler still wraps it (Task 2).
- No new `HandlerMetrics` fields (the two new memory gauges do appear in `/metrics`' gauges, as every gauge does); no new shutdown step in `_SHUTDOWN_STEP_TIMEOUTS_S` (`stop()` is synchronous and returns at once, so `test_drain_deadline_fits_railway_draining_seconds` is unchanged).
- No test touches R2, a database or the network (uw-stream's conftest blocks non-loopback sockets); boto3 is replaced through a patched `boto3.client` returning a `botocore.stub.Stubber`-wrapped client or a small fake.
- uw-stream gates, from `uw-stream/` with the main checkout's venv (`F:/dev/strike-calculator/uw-stream/.venv/Scripts/python.exe`): `-m pytest`, `-m ruff check src/ tests/ conftest.py`, `-m ruff format --check src/ tests/ conftest.py`. Never open a UW websocket.
- Commits: conventional (`type(scope): Capitalized subject`), staged by explicit path, chained `git add … && git commit …`. Never push (the main session pushes, after 15:00 CT and before 08:30 CT).

## Review Focus

1. **A re-opened snapshot (rule 3) appending to lines that an earlier version already queued:** the queued item must keep the lines it had at its finalize. `submit` gets `tuple(snap.lines)`, never the list. Test in Task 2.
2. **A retry that uploads different bytes under the same key** (gzip stamps the time into its header): compress once per item, with `mtime=0`, and re-put those exact bytes. Test in Task 1.
3. **The worker dying silently** (a bad endpoint makes `boto3.client` raise; an unexpected exception mid-upload): client creation failure → one Sentry error, the archive marks itself dead, drops and counts what is queued (`upload_drops`), and later `submit`s return None, counted in `refused`; an unexpected exception during one upload → retried as "any other" failure, then counted as an upload drop, and the loop continues. Tests in Task 1. Starting the archive at all is guarded in `main` (Task 2).
4. **The UTC date at the CT evening:** a snapshot at 18:30 CT on 2026-12-09 is 00:30 UTC on 12-10, so its key's date is `2026-12-10`. Test in Task 1.
5. **SIGTERM during a put:** `stop()` returns without waiting for the put (daemon thread, stop flag checked between objects and during backoff waits). Test in Task 1 with a put that blocks on an `Event`.

---

### Task 1: The archive module and its dependency (commit 2a, wired to nothing)

**Files:**
- Modify: `uw-stream/requirements.in` (add `boto3>=1.44.12,<2`, with a one-line comment: the Periscope R2 archive; same floor as `nightly`)
- Modify: `uw-stream/requirements.txt` (regenerate with `uv pip compile --universal --python-version 3.12 requirements.in -o requirements.txt` from `uw-stream/`; every other pin unchanged)
- Create: `uw-stream/src/archive.py`
- Test: `uw-stream/tests/test_archive.py`

**Interfaces (produces, for Task 2):**
- `R2_VARIABLES: tuple[str, str, str, str]` (above).
- `@dataclass(frozen=True, slots=True) class ArchiveConfig: access_key_id: str; secret_access_key: str = field(repr=False); endpoint_url: str; bucket: str`.
- `def archive_config(values: Mapping[str, str]) -> tuple[ArchiveConfig | None, list[str]]`, `values` keyed by `R2_VARIABLES`: `(config, [])` when all four are non-blank (after `.strip()`) and the endpoint starts with `https://`; `(None, [])` when all four are blank; otherwise `(None, problems)`, `problems` = the blank names in `R2_VARIABLES` order, plus `"R2_ENDPOINT_URL"` when it is set without `https://`.
- `@dataclass(frozen=True, slots=True) class ArchiveSnapshot: ticker: str; snapshot_ms: int; lines: tuple[bytes, ...]; metadata: dict[str, str]` (metadata without `writer-id`).
- `def archive_key(ticker: str, snapshot_ms: int, writer_id: str, n: int) -> str`.
- `class PeriscopeArchive(config: ArchiveConfig)` with `writer_id: str`; `start() -> None` (installs the TLS filter, starts one daemon thread named `periscope-archive`); `submit(snap: ArchiveSnapshot) -> str | None` (the key when queued; None when stopped or dead); `stop() -> int` (sets the stop flag, wakes the worker, empties the queue, logs one INFO line `periscope archive stopped` with `dropped_queued`, `uploaded`, `upload_drops`, `overflow_drops`, `refused`; returns the number dropped; a second call returns 0 and logs nothing); `queued_bytes() -> int` (sum of the queued items' line lengths, for the memory gauge); counters `uploaded`, `upload_drops`, `overflow_drops`, `refused` (ints, mutated under the archive's lock).
- Internal, tested directly: `_is_transient(exc: BaseException) -> bool` (the transient list in Global Constraints; a `ClientError` is read from `exc.response["Error"]["Code"]` and `exc.response["ResponseMetadata"]["HTTPStatusCode"]`); `_upload(self, client: Any, item: _Queued) -> bool` (put, head, verify, retried per Global Constraints "Retries"; returns True on a verified upload, False when it gives up, is evicted or is stopped), where `_Queued` is a small mutable dataclass: `key: str`, `snap: ArchiveSnapshot`, `size: int` (line bytes), `evicted: bool = False`.

Queue: a `collections.deque[_Queued]` plus a `threading.Condition`. `submit` appends under the lock; when the deque already holds `ARCHIVE_QUEUE_MAX`, it pops the head first, sets its `evicted` and counts `overflow_drops`. The worker takes the head without popping it, joins the lines (`b"".join(line + b"\n" …)`) and gzips them once, outside the lock, uploads, then pops the item under the lock if it is still the head.

Drops: an upload drop or an overflow drop logs a WARNING naming the key, and sends `capture_message(…, level="warning", tags={"component": "archive", "alert": "periscope_archive_drop", "kind": "upload" | "overflow"}, context={"key": …, "counts": …})` at most once per `DROP_ALERT_WINDOW_S` per kind. Sentry rule 6476937 matches any `alert` tag starting `periscope_` at every level (checked 2026-12-09), so these warnings email the owner, throttled to one per 30 minutes per issue. Client creation failure: `capture_exception(exc, tags={"component": "archive", "stage": "client"})` once; the archive is dead: what is queued is dropped and counted in `upload_drops` (one WARNING line with the count), and later submits are refused.

- [x] **Step 1: Dependency.** Edit `requirements.in`, run the uv compile from `uw-stream/`, then install into the main checkout's uw-stream venv, which uv made and which has no pip: `uv pip install --python F:/dev/strike-calculator/uw-stream/.venv/Scripts/python.exe -r requirements-dev.txt` (from `uw-stream/`). That venv is shared with the main checkout; adding boto3 to it is expected. Expected: `requirements.txt` gains `boto3`, `botocore`, `jmespath`, `s3transfer`, `python-dateutil` and `six`, and no other pin changes (check `git diff requirements.txt`).
- [x] **Step 2: Write the failing tests** in `tests/test_archive.py`:
  - `test_archive_key_uses_the_utc_date`: `archive_key("SPX", ms(2026-12-09 12:00 UTC), "1765280000000_ab12", 0) == "periscope/raw/2026-12-09/SPX/<ms>-1765280000000_ab12-0.jsonl.gz"`, and a snapshot at 18:30 CT on 2026-12-09 lands under `periscope/raw/2026-12-10/`.
  - `test_writer_id_is_boot_ms_and_four_hex`: with `time.time` patched to a fixed value and `secrets.token_hex` patched to return `"ab12"`, `writer_id == f"{fixed_ms}_ab12"`; unpatched, it matches `r"[0-9]{13}_[0-9a-f]{4}"`.
  - `test_each_submit_takes_a_new_n`: two submits of the same `snapshot_ms` return keys ending `-0.jsonl.gz` and `-1.jsonl.gz`.
  - `test_a_restart_never_reuses_a_key`: two archives built with different patched boot times (a second boot) give different keys for the same `snapshot_ms` and the same `n`.
  - `test_archive_config_states`: all blank → `(None, [])`; all set with `https://` → a config and `[]`; bucket blank → `(None, ["R2_BUCKET_FULLTAPE"])`; endpoint `http://…` → `(None, ["R2_ENDPOINT_URL"])`; whitespace-only counts as blank; `repr(config)` does not contain the secret.
  - `test_full_queue_drops_the_oldest`: 21 submits without a worker → `overflow_drops == 1`, the first key is no longer queued, 20 remain, one Sentry warning with `kind="overflow"`; a 22nd submit adds no second Sentry event.
  - `test_upload_puts_heads_and_verifies` (Stubber): `put_object` expects `Bucket`, `Key`, `Body` (bytes that `gzip.decompress` to the joined lines), `ContentType="application/gzip"`, `Metadata` including `writer-id`; `head_object` answers `ContentLength=len(body)`, `ETag='"<md5>"'` → `_upload` returns True.
  - `test_retry_reuses_the_key_and_the_bytes`: a fake client whose `put_object` raises `EndpointConnectionError` twice, then succeeds → 3 put calls with the same `Key` and identical `Body`; backoff constants patched to zero.
  - `test_an_outage_longer_than_the_retry_count_loses_nothing`: three items queued while `put_object` raises `EndpointConnectionError` for its first 12 calls, then a `ClientError` with HTTP 503 for 3 more, then succeeds → all three land, `upload_drops == 0`, `overflow_drops == 0`, keys and bodies unchanged across attempts.
  - `test_transient_classification`: `_is_transient` is True for `EndpointConnectionError`, `ConnectTimeoutError`, `ReadTimeoutError`, `ConnectionClosedError`, and `ClientError`s with status 500, 503, 408, 429 or code `SlowDown`; False for `ClientError` 403 `AccessDenied`, 404 `NoSuchBucket`, and `TypeError`.
  - `test_backoff_doubles_to_the_cap`: the waits passed to the stop event during a long transient run are 1, 2, 4, 8, 16, 32, 60, 60 (with the real constants, the event's `wait` patched to record and return False).
  - `test_verify_mismatch_retries_then_drops`: `head_object` always returns a wrong ETag → 4 put calls (1 + `ARCHIVE_RETRIES`), `_upload` returns False; through the worker, `upload_drops == 1` and one Sentry warning `kind="upload"`. Same for a `ClientError` 403.
  - `test_overflow_evicts_the_item_being_retried`: the head item retries a transient error while 20 more are submitted → the head's `evicted` is set, `overflow_drops == 1`, the worker stops retrying it and moves on, `upload_drops == 0`.
  - `test_client_failure_marks_the_archive_dead`: patched `boto3.client` raises `ValueError` with two items queued → one `capture_exception` with `stage="client"`, the thread ends, `upload_drops == 2`, the next `submit` returns None and `refused == 1`.
  - `test_unexpected_upload_error_is_counted_and_the_worker_continues`: the first item's put always raises `TypeError`, the second succeeds → `upload_drops == 1`, `uploaded == 1`.
  - `test_worker_uploads_off_the_loop_then_stops`: `start()`, two submits, wait (deadline 5 s, polling) for `uploaded == 2`; `boto3.client` was called once, from the worker thread (not the test's thread), with `region_name="auto"`, `verify=True`, `endpoint_url` and a `Config` whose `connect_timeout == 5`, `read_timeout == 15`, `signature_version == "s3v4"`, `retries["mode"] == "standard"`, `request_checksum_calculation == "when_required"`, `response_checksum_validation == "when_required"`; the thread is a daemon; after `stop()` it exits within 1 s.
  - `test_start_turns_insecure_tls_into_an_error`: after `start()`, `warnings.filters` holds an `"error"` entry for `urllib3.exceptions.InsecureRequestWarning`.
  - `test_stop_does_not_wait_for_a_put_in_progress`: a put blocked on a `threading.Event`, one more item queued → `stop()` returns 1 in under 0.5 s and logs one `periscope archive stopped` line (`service_log_records` fixture); then set the event and join the thread so it does not leak.
  - `test_submit_after_stop_is_refused`: `stop()` then `submit` → None, `refused == 1`; a second `stop()` returns 0 and logs nothing.
  - `test_queued_bytes_tracks_the_queue`: two queued items of 10 and 20 line bytes → `queued_bytes() == 30`; after an overflow drop it falls by the dropped item's size.
- [x] **Step 3:** Run `python -m pytest tests/test_archive.py`. Expected: FAIL (no module `archive`).
- [x] **Step 4:** Implement `uw-stream/src/archive.py` to the interfaces above. Module docstring: what it archives, the key layout, why one thread owns the client (r2-storage TLS rule), the drop rules, the spec path.
- [x] **Step 5:** Run the three uw-stream gates. Expected: all pass, the whole suite included.
- [x] **Step 6: Commit** `requirements.in`, `requirements.txt`, `src/archive.py`, `tests/test_archive.py`: `feat(uw-stream): Add the Periscope R2 archive writer, not yet wired`.

Skills: `r2-storage`, `python-packaging`, `test-master`.

### Task 2: Wire the archive into config, the handler and main (commit 2b)

**Files:**
- Modify: `uw-stream/src/config.py` (four `Settings` fields)
- Modify: `uw-stream/src/handlers/periscope.py`
- Modify: `uw-stream/src/main.py`
- Test: `uw-stream/tests/test_periscope.py`, `uw-stream/tests/test_main.py`, `uw-stream/tests/test_config_r2.py` (new)

Six files, one over the five-per-phase rule (soft, per the owner): config, handler and main are one feature that ships behind one test run.

**Interfaces:**
- Consumes (Task 1): `R2_VARIABLES`, `archive_config`, `ArchiveSnapshot`, `PeriscopeArchive` (`start`, `submit`, `stop`, `queued_bytes`).
- Produces: `Settings.r2_access_key_id: SecretStr = SecretStr("")`, `r2_secret_access_key: SecretStr = SecretStr("")`, `r2_endpoint_url: str = ""`, `r2_bucket_fulltape: str = ""` (no validator). `PeriscopeHandler.archive: PeriscopeArchive | None` (None until bound). `_Snapshot.lines: list[bytes]`. `main._start_archive(handlers: dict[str, Handler]) -> PeriscopeArchive | None`. `main._shutdown(..., archive: PeriscopeArchive | None = None)`.

Handler:
- `_transform` returns a 7-tuple, the last element `orjson.dumps(payload)` when `self.archive` is bound, else None. `_fold` appends it to `snap.lines` for frames that rules 1–3 accept; a frame rule 4 drops is not archived.
- `_finalize`, for every reason (`closed`, `superseded`, `stale`, `drain`) and inside or outside the Neon window, when `self.archive` is bound: build `ArchiveSnapshot(ticker, snapshot_ms, tuple(snap.lines), metadata)` with the metadata keys of the Global Constraints (`received-at` = `snap.received_at.isoformat()`), call `submit` inside `try/except Exception` (on an exception: `capture_exception(exc, tags={"component": "handler", "channel": self.name, "stage": "periscope_archive"})`, key None), and add `"archive_key": key` to the finalized log line. The submit comes **before** the gated `_write`: `_write` re-raises when its task is being cancelled, and a submit after it would then be skipped. The Neon write and the alerts are otherwise unchanged and happen whatever the archive does.
- New gauge `memory_stats.register_gauge(f"{self.name}.inflight_frame_bytes", …)`: the line bytes held in flight plus in the kept snapshot.

Main:
- `_start_archive` reads the four values from `settings` (`.get_secret_value()` for the two keys) into `archive_config`. Not configured → one INFO line `periscope archive off: R2 not configured`, None. Problems → `capture_message("uw-stream periscope archive off: R2 variables missing or invalid", level="error", tags={"component": "main", "alert": "periscope_archive_config"}, context={"problems": problems})`, None. Configured but no `PeriscopeHandler` among `handlers` → INFO `periscope archive off: no periscope channel`, None. Otherwise construct, `start()`, set `handler.archive` on every `PeriscopeHandler`, register the gauge `periscope_archive.queued_bytes` → `queued_bytes`, log INFO `periscope archive on` with `writer_id` and the bucket name, return it. The whole body runs inside `try/except Exception`: on an exception, `capture_exception(exc, tags={"component": "main", "stage": "archive_start"})`, unbind any handler it bound, return None. The archive must never stop the other feeds from booting.
- `_run` calls it right after `_bind_periscope_reconnect`, before any connector task starts, and passes the result to `_shutdown`.
- `_shutdown` calls `archive.stop()` (when not None) after the handler drains (step 2) and before step 3, so the snapshots the drain finalizes are counted in its line.

- [x] **Step 1: Write the failing tests.**
  - `tests/test_config_r2.py::test_r2_variables_are_optional_and_secret`: `Settings()` with none set has blank values; with all four set (monkeypatched env) it reads them, and `repr(settings)` contains neither key value.
  - `tests/test_periscope.py` (bind a recording fake with `submit` returning `f"key-{n}"`):
    - `test_every_finalized_snapshot_is_archived_inside_and_outside_the_window`: a closed snapshot at 03:00 CT → one submit, `lines` equal `tuple(orjson.dumps(p) for p in payloads)`, metadata exactly the ten keys other than `writer-id`, with `complete="true"`, `finalize-reason="closed"`; no Neon write. A stale in-window snapshot → submitted with `complete="false"`, `finalize-reason="stale"`, and still written to Neon.
    - `test_reopened_snapshot_does_not_change_the_queued_version`: stale finalize, then a replay re-opens it and closes it → two submits; the first `ArchiveSnapshot.lines` is unchanged after the re-open; the second holds the first's lines followed by the replayed ones; `frames` metadata differs.
    - `test_dropped_frames_are_not_archived`: late frames of a superseded snapshot (rule 4) add nothing to any submitted `lines`.
    - `test_drain_archives_what_is_in_flight`: `_drain_inner` with one snapshot in flight → one submit with `finalize-reason="drain"`.
    - `test_archive_error_never_blocks_the_neon_write`: `submit` raises `RuntimeError` → one `capture_exception` with `stage="periscope_archive"`, the Neon upsert still called once, the finalized line has `archive_key` None.
    - `test_no_archive_bound_holds_no_frame_bytes`: no archive → `_transform`'s last element is None, the `periscope.inflight_frame_bytes` gauge reads 0, and finalize works as in phase 1.
    - `test_finalized_line_names_the_archive_key`: the line's `archive_key == "key-0"`.
    - `test_submit_comes_before_the_neon_write`: with the upsert mock recording whether `submit` had already been called, the gated write sees it called.
    - Two existing assertions change with the new tuple element and gauge, and are updated in this task: the 6-tuple equality on `_transform`'s result (near line 1044, `("SPX", TS, 36, True, rows, _T0)`) gains a trailing `None`; the exact `read_gauges()` dict (near lines 1219–1237) gains `"periscope.inflight_frame_bytes": 0`.
  - `tests/test_main.py`:
    - `test_start_archive_off_when_unconfigured`: no R2 values → None, one INFO line, no Sentry call, the handler's `archive` stays None.
    - `test_start_archive_reports_partial_config_by_name`: bucket blank, keys set → None, one `capture_message` with `alert="periscope_archive_config"` and `problems == ["R2_BUCKET_FULLTAPE"]`; neither key value appears anywhere in the call's args or kwargs.
    - `test_start_archive_binds_and_starts`: all set and a `PeriscopeHandler` present (patch `main.PeriscopeArchive` with a recording class) → started once, bound to the handler, the `periscope_archive.queued_bytes` gauge registered.
    - `test_start_archive_skips_without_a_periscope_channel`: all set, no Periscope handler → None, not constructed.
    - `test_start_archive_survives_a_start_failure`: the recording class's `start` raises `RuntimeError` → None, one `capture_exception` with `stage="archive_start"`, the handler's `archive` is None.
    - `test_shutdown_stops_the_archive_after_the_drains`: a recorded call order shows every handler `drain` before `archive.stop`; `_shutdown` without `archive` behaves as before.
- [x] **Step 2:** Run `python -m pytest tests/test_config_r2.py tests/test_periscope.py tests/test_main.py`. Expected: the new tests FAIL.
- [x] **Step 3:** Implement config, handler and main to the interfaces above. Update the handler's module docstring (frames kept as orjson lines for the archive; every finalize archives) and `_shutdown`'s docstring (the archive stop after step 2).
- [x] **Step 4:** Run the three uw-stream gates. Expected: all pass, the whole suite included (the shutdown-budget test unchanged).
- [x] **Step 5: Commit** the six files: `feat(uw-stream): Archive every finalized Periscope snapshot to R2`.

Skills: `unusual-whales-websocket`, `pydantic-models-py`, `r2-storage`, `test-master`.

### Task 3: Docs (own commit)

**Files:**
- Modify: `uw-stream/README.md`: the env table gains the four `R2_*` rows (optional; all four or none; Railway reference variables to `nightly`'s copies); a short "Periscope R2 archive" section (key layout, body, metadata, queue and drop rules, the log lines `periscope archive on|off|stopped` and the `archive_key` field, the Sentry tags `periscope_archive_drop` and `periscope_archive_config`, and that rule 6476937 emails both, how to check that objects land); the README's memory figures gain boto3's ≈ 30 MB and the archive queue's ≈ 60 MB worst case.
- Modify: `CLAUDE.md`: the uw-stream architecture line, after `ws_periscope_snapshots + ws_periscope_expiries (api migration #217)`, adds `, and every finalized snapshot to R2 periscope/raw/`; the four `R2_*` env rows' source cell becomes exactly `R2 (Vercel; Railway nightly, uw-stream; local tape scripts)` (59 characters, the column's width, so Prettier re-pads nothing).
- Modify: `.env.example`: comments only. The R2 block's header mentions the Periscope archive (uw-stream); the `uw-stream:` line in the Railway block gains `R2_* (optional; Periscope archive)`.

- [x] **Step 1:** Make the three edits. Run `npx prettier --check CLAUDE.md` from the worktree root. Expected: clean.
- [x] **Step 2: Commit** the three files: `docs(uw-stream): Document the Periscope R2 archive and its variables`. If the commit gate asks for a seal because of `.env.example`, run `npm run review` from PowerShell at `F:\dev\strike-calculator\.worktrees\periscope-capture` and commit again.

### Task 4 (main session): Ship and turn on

Not for a subagent. After 15:00 CT and before 08:30 CT.

- [x] **Step 1:** Fast-forward main to the branch, push once (both code commits redeploy uw-stream). Watch the Railway deployment to SUCCESS; logs show `periscope archive off: R2 not configured`, every shard connected, Periscope snapshots finalizing, no restarts.
- [x] **Step 2:** Checked 2026-12-09: the service is named `nightly` (project Theta-Options), and Railway CLI 5.71.0 takes `railway variable set KEY=VALUE --service uw-stream --skip-deploys`. Set each of uw-stream's four `R2_*` variables to the reference `${{nightly.R2_…}}` (single-quoted so the shell leaves it alone), from the scratch-linked dir; the references hold no secret and nothing prints a value. Then redeploy once.
- [x] **Step 3:** Verify: logs show `periscope archive on` and finalized lines with an `archive_key`; no `periscope_archive_*` Sentry events; a read-only listing of `periscope/raw/<UTC date>/SPX/` (ml/.venv, one single-threaded client, `grep -c InsecureRequestWarning` = 0) shows about one object a minute; download one, check that it decompresses to `frames` lines whose rows add up to `received-rows` + `repeated-rows` + `invalid-rows`. (As built: UW sends no snapshots from about 16:00 to 19:15 CT, so the check waited until 19:24 CT, and from 18:00 CT in winter the folder is the next day's UTC date. A board replayed past the 256-line cap has fewer lines than `frames`.)
- [x] **Step 4:** Record "As built" for phase 2 in the spec (commits, deploy ids, first object, sizes); update the local `r2-storage` skill (the `periscope/raw/` prefix and its writer) and the local `unusual-whales-websocket` skill; update memory `periscope-ws-capture`.
