# Sidecar: per-version SHAP, one Sentry event per failure, bounded DB probe

Date: 2026-12-20 · Source: the verified sidecar audit in
`docs/tmp/sidecar-review-2026-12-20/findings.md` (findings T2, A1, H2 and T3/H6).

## Goal

Explain each Take-It alert with the model version that scored it, and repair
the flags already stored. Get every sidecar request failure to Sentry exactly
once. Bound the `/health` database probe so a Neon stall can neither hang it
nor delay boot.

## As found (read 2026-12-20)

### T2: the sidecar explains with whatever model it loaded first

- The detect crons store the Take-It bundle's version on every scored row:
  `takeit_model_version` is set from `scoreLottery` / `scoreSilentBoom`'s
  `version`, which is `detectCtx.bundle.version` (`api/_lib/takeit-detect.ts`),
  in the INSERTs of `api/cron/detect-lottery-fires.ts` and
  `api/cron/detect-silent-boom.ts`. A scoring throw leaves prob, version and
  features all NULL together. Versions look like `v2026-05-23` (`build_bundle`
  in `ml/src/takeit/export_model.py` defaults to `v{date.today()}`).
- `scripts/backfill-takeit-scores.mjs` writes
  `takeit_model_version = <bundle.version>+backfill-strict-v1`
  (`BACKFILL_TAG_SUFFIX`) and sets only `takeit_prob`, not `takeit_features`,
  so its rows are not picked up by the fill cron in practice.
- The TS scorer (`api/_lib/takeit-bundle-loader.ts`) re-reads the manifest
  `takeit/latest.json` every 15 min (`BUNDLE_REFRESH_TTL_MS`) and switches to
  the version it names.
- The fill cron `api/cron/takeit-fill-shap.ts` (`*/2 13-21 * * 1-5` UTC,
  `maxDuration` 60 s) selects `id, takeit_features` only
  (`fillForAlertType`), and `explainBatch` POSTs
  `{alert_type, rows: [{alert_id, features}]}`. No version is sent.
- The sidecar (`sidecar/src/takeit_server.py`) `_load_bundle(alert_type)`
  reads the manifest once, loads
  `takeit/{alert_type}_joblib_{version}.joblib`, and caches it in
  `_bundle_cache` keyed by alert type, for the life of the process. Nothing
  refreshes it. Today's `_explain_rows` reads only `alert_id` and `features`
  from each row, so it ignores any extra key.
- Result: after a retrain flips the manifest, the scorer moves to the new
  model within 15 min, but the sidecar keeps explaining new alerts with the
  old model until its next restart. After a restart, alerts scored by the old
  model during the scorer's 15-min lag are explained with the new one. In both
  cases `_explain_rows` builds the matrix from the bundle's `feature_cols`
  with `feats.get(c, np.nan)`, so a feature the other version lacks becomes
  NaN without any error: the flags shown on the alert card explain a model
  that did not score that alert. Fill times are not stored, so which past
  rows are wrong can only be found by recomputing them.
- `scripts/upload_takeit_bundles.mjs` puts both the JSON bundle and the
  joblib at version-named paths with `allowOverwrite: true`, and publishes the
  manifest even when the joblib is missing (it prints a warning).
- `scripts/takeit-rollback.mjs`'s usage comment gives the example path
  `takeit/lottery-vYYYY-MM-DD.json`; real paths are
  `takeit/lottery_classifier_vYYYY-MM-DD.json`.
- `sidecar/README.md` (Take-It SHAP server bullet) describes the manifest-then-
  joblib load.

### A1: one sidecar failure files three Sentry events

- `init_sentry` (`sidecar/src/sentry_setup.py`) passes no `integrations`, so
  the SDK's default `LoggingIntegration` turns every ERROR log record into an
  event. Its dedupe only drops a repeat of the same exception object.
- `sentry_setup` logs through `logger_setup.log`, the `sidecar` logger.
  `logger_setup.get_logger(name)` attaches the JSON stdout handler to the
  logger it names and leaves `propagate` on; there is no root handler and no
  `basicConfig` under `sidecar/src`.
- `capture_exception` logs `log.error("%s", _format_for_log(exc, context))`
  and then calls `sentry_sdk.capture_exception(exc)`: two events.
- `HealthHandler._archive_500` (`sidecar/src/health.py`) first logs
  `log.error(log_msg, *log_args)` and then calls `capture_exception`: three
  events. The October DuckDB binder failures show exactly this in Sentry
  (`server_name:futures-sidecar`, last 90 days): 16 "Binder Error…" log
  events, 16 `BinderException` events and 16 "day-summary query failed…" log
  events.
- `seed_archive`'s per-file loop (`sidecar/src/archive_seeder.py`) calls
  `capture_exception` and then `log.error("Failed to seed %s: %s", path, exc)`:
  three events per failed file.
- These ERROR logs are each a deliberate, single Sentry event and must stay
  one:
  - `auth.report_mismatch` (the "Auth: wrong secret" alert rule matches its
    text; `TestReasonTag` in `sidecar/tests/test_auth.py` asserts one event);
  - `main.py`'s missing-`DATABASE_URL` and short-secret errors;
  - `health._log_unset_secret`'s first call;
  - `HealthHandler`'s "Seed request failed" in the seed route;
  - the `logger.exception` calls in `handle_explain_payload`, the only Sentry
    path for SHAP failures.
- The local sidecar venv has sentry-sdk 2.73.0; the lock
  (`sidecar/requirements.txt`) pins 2.78.0. In the SDK,
  `sentry_sdk.integrations.logging.ignore_logger(name)` adds `name` to a
  module-level set, and both the event and the breadcrumb handler skip a
  record whose logger name matches it (`fnmatch`). Confirmed in 2.77.0;
  re-check in the installed 2.78.0 before relying on it.
- Two tests (`test_forwards_to_sentry_when_enabled`,
  `test_init_registers_before_send_scrubber` in
  `sidecar/tests/test_sentry_setup.py`) put a MagicMock in
  `sys.modules["sentry_sdk"]`. Under that mock, a function-level
  `from sentry_sdk.integrations.logging import ignore_logger` fails with
  `ModuleNotFoundError`.

### H2: an unexpected exception in a request files nothing

- `HealthHandler.do_GET` and `do_POST` (`sidecar/src/health.py`) have no
  catch-all. An exception that escapes them reaches
  `socketserver.process_request_thread`, whose `handle_error` prints to
  stderr and closes the socket: the caller gets zero bytes and Sentry gets
  nothing (the SDK's threading integration never sees it, because the server
  swallows it first). `_QuietThreadingHTTPServer.handle_error` drops
  `BrokenPipeError` / `ConnectionResetError` silently and passes the rest to
  the default.
- The audit's probe got 0 bytes and 0 events for each of: a non-numeric
  `Content-Length` (`int(self.headers.get("Content-Length", …))` in the
  Take-It route); a JSON `[]` or `null` body; a malformed
  `ARCHIVE_QUERY_CONCURRENCY` (it also breaks the
  `except _aq().ArchiveBusyError` clause); `seed_is_busy` raising;
  `takeit_server.is_enabled` raising; a deeply nested body (`RecursionError`).
- The realistic trigger: a numpy or shap upgrade that makes `is_enabled` raise
  something other than `ImportError`. Every Take-It call then fails, the cron
  sees Railway's 502, classifies it as transient `partial`, and Sentry stays
  empty.
- `BaseHTTPRequestHandler` has no public "headers already sent" flag.

### T3/H6: the database probe has no time bounds, and boot waits on it

- Neon is used only by `/health` and the boot check: `db.is_db_healthy`
  (passed to `start_health_server`) and `db.verify_connection` (called by
  `main.main`) are the only users of `db.get_conn` / `get_pool` (search:
  `get_conn|get_pool|verify_connection|is_db_healthy` over `sidecar/src`).
- `get_pool` builds a `ThreadedConnectionPool` (min 1, max 5) with TCP
  keepalives but no `connect_timeout` and no `statement_timeout`. Its comment
  "Set timeout per-query instead" describes nothing the code does, and it
  strips the DSN's query string, so a URL parameter can't set one.
- psycopg2's `ThreadedConnectionPool.getconn` holds its lock during
  `_connect`. The audit's probe: a 3 s connect blocked a second borrow with a
  0.5 s timeout for 5.9 s. `HEALTH_PROBE_TIMEOUT_S` bounds only `PoolError`.
- Idle pooled connections are handed out with no liveness check, so the first
  probe after a Neon suspend can fail.
- `is_db_healthy` swallows every exception without logging, so the
  `capture_exception` branch around `self.is_db_healthy()` in `HealthHandler`
  is dead and a real outage is a silent 503. Its `PoolTimeoutError` branch
  ("saturated means healthy but busy") dates from when ingest shared the pool;
  now it reports healthy when every pooled probe is hung.
- `main.main` runs `verify_connection()` before `start_health_server()`. In
  the audit's probe, a peer that accepts TCP and never answers kept boot
  blocked indefinitely, so SHAP and the archive stayed down for as long as
  Neon stalled, against `main.py`'s own comment.
- `sidecar/Dockerfile` declares a 30 s `HEALTHCHECK`, but Railway does not
  appear to run it: Neon suspends many times a night while the sidecar is up,
  which a `SELECT 1` every 30 s would prevent (inference, `unverified`).
  Railway's own health check (`healthcheckPath` `/health`) runs at deploy.

## Global constraints

- Version strings sent to and accepted by the sidecar match
  `^[A-Za-z0-9._-]{1,64}$`.
- The sidecar's bundle cache holds at most 4 bundles (2 alert types × 2
  versions), evicting the least recently used.
- No fallback to the manifest: the sidecar never explains a row with a
  version other than the one it was sent.
- The scorer (`takeit-bundle-loader.ts`) does not change. `takeit_prob` is
  never rewritten.
- `capture_exception`'s own log line keeps its ERROR level and the JSON
  stdout format in the Railway logs, printed once.
- No test touches Vercel Blob, Neon or Sentry: Blob calls are patched at
  `_list_blob` / `_fetch_blob`, the DB at its connection, Sentry runs through
  the `sentry_events` in-memory fixture in `sidecar/tests/conftest.py`.

## Task 1: at most one Sentry event per sidecar failure (A1)

Sidecar only. Not an owner read. Ships with Tasks 2–3, ahead of the T2 tasks.

Files: `sidecar/src/sentry_setup.py`, `sidecar/src/health.py`,
`sidecar/src/archive_seeder.py`, `sidecar/tests/test_sentry_setup.py`,
`sidecar/tests/test_health.py`, `sidecar/tests/test_archive_seeder.py` (six;
the five-file rule is soft here, as the test files are the source files' own).

1. Install the locked dependencies into the sidecar venv first
   (`pip install -r requirements-dev.txt`), so tests run on sentry-sdk 2.78.0.
2. In `sentry_setup.py`, `capture_exception` logs its line through
   `get_logger("sentry_setup.capture")`. That name is not a child of
   `sidecar`, so the line is printed once, by its own JSON handler. Import
   `ignore_logger` at module level inside `try/except ImportError` (a
   function-level import fails under the tests that put a MagicMock in
   `sys.modules["sentry_sdk"]`; the guard keeps a missing SDK from blocking
   startup, as `init_sentry` promises), and have `init_sentry` call
   `ignore_logger("sentry_setup.capture")` when it imported. Sentry then gets only the
   `capture_exception` event. `capture_message` is unchanged (it logs at
   WARNING, below the event level).
3. In `HealthHandler._archive_500`, the route's log line drops to WARNING. It stays
   in the Railway logs and rides along as a breadcrumb on the exception event.
4. In `seed_archive`'s per-file `except`, delete the
   `log.error("Failed to seed …")` line: `capture_exception`'s line already
   carries the file and manifest URL through its `context`.
5. Tests, written first and seen failing:
   - `capture_exception` with Sentry on sends exactly one event, of the
     exception's type. Its logger has exactly one handler and no `sidecar`
     ancestor (so nothing prints it twice), and with that handler's stream
     swapped for a buffer inside the test, the line is JSON at level ERROR.
     (`capsys` cannot see a stdout handler built before the test.)
   - An archive route whose query raises sends exactly one event and answers
     500 `{"error": "query failed"}`.
   - A seed run with one failing file sends exactly one event.
   - The tests that patch `sentry_setup.log` to check `capture_exception`'s
     line (`TestCaptureExceptionDisabled`, `TestCaptureRedactsLogLines`) move
     to the new logger and still check redaction.
   - The existing `TestReasonTag` tests pass unchanged.

Acceptance: `make review` in `sidecar/` passes, then `npm run review`.

## Task 2: every unexpected request exception reaches Sentry (H2)

Sidecar only. Not an owner read. Builds on Task 1 (one event per
`capture_exception`) and ships with it.

Files: `sidecar/src/health.py`, `sidecar/src/takeit_server.py`,
`sidecar/tests/test_health.py`, `sidecar/tests/test_takeit_server.py`.

1. Malformed client input is a 400, not a crash:
   - a non-numeric or negative `Content-Length` on `POST /takeit/explain`
     → 400;
   - in `handle_explain_payload`, a body that parses to anything but a JSON
     object (`[]`, `null`, a number) → 400, and a body nested deeply enough to
     raise `RecursionError` while parsing → 400, like any other invalid JSON.
2. `do_GET` and `do_POST` each become a thin boundary around the current body
   (moved unchanged into `_route_get` / `_route_post`):
   - `BrokenPipeError` / `ConnectionResetError` re-raise, so
     `_QuietThreadingHTTPServer.handle_error` keeps dropping client
     disconnects silently;
   - any other `Exception` goes to `capture_exception` with tags `component`
     = `http`, `method` = `GET` or `POST`, and `route` = the path without its
     query string. Never the body, headers or query string;
   - if no response has started, the boundary answers 500
     `{"error": "internal error"}`, never the exception text. If one has
     started, it sets `close_connection = True` and writes nothing more.
3. "Response started" is a flag the handler sets in an override of
   `send_response` (after calling the parent), reset per request.
4. `_QuietThreadingHTTPServer.handle_error` becomes the backstop for an
   exception the boundary cannot see (raised in `handle()` outside the `do_*`
   methods): it calls `capture_exception` with tags `component` = `http`,
   `where` = `handle_error` instead of printing the default traceback. It
   still drops client disconnects silently.
5. Deliberate 4xx and 5xx answers are unchanged, and errors the routes already
   capture (`_archive_500`, the Take-It `logger.exception` paths, "Seed
   request failed") are caught inside the routes, so they never reach the
   boundary: still one event each.
6. Tests, written first and seen failing:
   - each input case in step 1 → 400 and no Sentry event;
   - internal faults reach the boundary: `takeit_server.is_enabled` raising,
     `seed_is_busy` raising, and an archive route whose concurrency guard
     raises (the malformed `ARCHIVE_QUERY_CONCURRENCY` case, patched rather
     than set at import) → 500 and exactly one event carrying the route tag;
   - an exception after the response started → no second status line, the
     connection closed, one event;
   - `BrokenPipeError` from a route → no event, nothing printed;
   - the 500 body never contains the exception's message.

Acceptance: `make review` in `sidecar/` passes, then `npm run review`.

## Task 3: bound the database probe, and boot without waiting on it (T3/H6)

Sidecar only. Not an owner read. Ships with Tasks 1–2.

Files: `sidecar/src/db.py`, `sidecar/src/main.py`, `sidecar/src/health.py`,
`sidecar/conftest.py` (docstring and failure message),
`sidecar/tests/test_db.py`, `sidecar/tests/test_main.py`,
`sidecar/tests/test_health.py`, `sidecar/tests/test_no_database_guard.py`,
`sidecar/README.md`. Nine, over the soft five-file rule: one source change
and the tests and docs that name what it deletes.

1. The pool goes. One probe opens a fresh connection and closes it in
   `finally`: `psycopg2.connect(dsn, sslmode="require", connect_timeout=3,
keepalives=1, keepalives_idle=30, keepalives_interval=10,
keepalives_count=5, tcp_user_timeout=5000)`, then
   `SET LOCAL statement_timeout = '2s'` and `SELECT 1` in one transaction.
   `SET LOCAL` works with or without Neon's transaction pooler, which rejects
   startup options. The DSN is still taken without its query string.
2. A wall-clock bound covers what those settings cannot: a server that
   accepted the connection and then stopped answering, and `connect_timeout`
   applying per resolved address. The probe runs on a worker thread, and
   `is_db_healthy` waits at most 6 s (`PROBE_WALL_S`) for it.
3. One probe at a time (no connection flood from unauthenticated `/health`
   calls). Module state, under one lock: the probe in flight, if any, and the
   last result with its time.
   - A result less than 5 s old is returned without probing.
   - A caller that finds a probe in flight waits on that one, within its own
     6 s bound, instead of starting another.
   - A probe still running past 6 s counts as a failure. No new probe starts
     until it ends, so at most one stuck connection exists.
4. `is_db_healthy` catches `Exception` only, never `BaseException`, so the
   test suite's no-database guard (a `BaseException`) still surfaces. On a
   failure or a timeout it returns False and reports through
   `capture_exception`, at most once per 10 minutes; the first failure after
   a success is always reported.
5. `get_conn`, `get_pool`, `_getconn_with_timeout`, `PoolTimeoutError`,
   `verify_connection`, `drain_pool` and the pool constants are deleted, and
   `main.shutdown` stops calling `drain_pool`. The dead `except` around
   `self.is_db_healthy()` in `HealthHandler` goes too. `conftest.py` and
   `test_no_database_guard.py` now name `is_db_healthy` → `psycopg2.connect`
   as the sidecar's one database connection, and the guard test proves that
   path is blocked.
6. `main.main` starts the HTTP server and registers the signal handlers
   before touching Neon. It then runs one `is_db_healthy()` probe (bounded by
   step 2, so SIGTERM is handled within 6 s) and logs "Database reachable" or
   a WARNING (the probe has already reported the failure). The
   `boot_verify_connection` capture goes.
7. `/health` still answers 503 when the probe fails (owner decision
   2026-12-20, open question 5: keep Neon in `/health`).
8. Tests, written first and seen failing (psycopg2 mocked):
   - a connect that raises → False and one event; a second failure within
     10 minutes files none; a failure after a success files one;
   - the connect gets `connect_timeout` and `tcp_user_timeout`, and
     `SET LOCAL statement_timeout` runs before `SELECT 1`;
   - the connection is closed on success and on failure;
   - a connect that blocks → False within the wall bound, and a second call
     while it is still blocked makes no new connect;
   - ten concurrent calls make one connect; a call within 5 s of a result
     makes none;
   - boot order: the server is started and the signals registered before the
     first probe, and a blocking probe does not delay the server start;
   - `/health` answers 503 with `checks.db = false` on a failed probe and 200
     on a good one.

Acceptance: `make review` in `sidecar/` passes, then `npm run review`.

## Task 4: the cron sends each row's version (T2, cron side)

Owner read (it decides which model's flags appear on the alert card). Ships
before Task 5: today's sidecar ignores the extra `version` key, so the new
cron works against the old sidecar. The reverse does not.

Files: `api/cron/takeit-fill-shap.ts`, `api/__tests__/takeit-fill-shap.test.ts`,
`scripts/takeit-rollback.mjs` (comment only).

1. Both SELECTs in `fillForAlertType` also read `takeit_model_version` and
   add `AND takeit_model_version IS NOT NULL`.
2. Each row's version is the stored value up to its first `+` (so
   `v2026-05-23+backfill-strict-v1` becomes `v2026-05-23`). A row whose
   version then fails the version pattern is not sent: it counts as `failed`
   with reason `invalid_version`, and the cron files one error-level Sentry
   message `takeit.shap_fill.invalid_version` per run with the ids. The other
   rows are still sent. Each sent `SidecarRequestRow` gains `version`. When
   every selected row is invalid, no request is made and the leg still reports
   `error` / `invalid_version`: the early `success` return for an empty
   request covers only a batch with nothing to send and nothing invalid.
3. `sidecarResponseSchema` accepts `unexplained` as an optional array of
   `{alert_id, version, reason}`. Optional so that today's sidecar (which
   omits it) is not "malformed".
4. Unexplained rows count as `failed` and stay `IS NULL` for the next tick.
   By reason:
   - `unknown_version` (the model file is missing: an upload went wrong and
     someone must fix it): leg status `error`, Sentry message
     `takeit.shap_fill.unknown_version` at level error with the versions in
     `extra`;
   - `load_failed` (the model file exists but would not load; the sidecar has
     already filed the exception, and caches the failure per Task 5 step 4):
     leg status `partial`, no extra message.

   The leg's status is the worst of these and of today's outcomes
   (`worstStatus`). The existing `takeit.shap_fill.rows_missing` warning stays
   for rows that appear in neither list.

5. Fix the example paths in `takeit-rollback.mjs`'s usage comment to
   `takeit/{feed}_classifier_vYYYY-MM-DD.json`.
6. Tests, written first: the request body carries each row's version with the
   `+` suffix stripped; the SELECT text has the `IS NOT NULL` filter; an
   invalid version is not sent and gives `error` / `invalid_version` while the
   other rows still fill; a batch where every row is invalid makes no sidecar
   call and gives `error` / `invalid_version`; `unknown_version` gives `error` and `load_failed`
   gives `partial`, each writing only the explained rows; a response without
   `unexplained` still parses.

Acceptance: `npm run review`.

As built (2026-12-21): the `takeit.shap_fill.invalid_version` Sentry message is
filed once per leg (alert type) per run, not once per run: each leg, in
`fillForAlertType`, reports its own invalid ids.

## Task 5: the sidecar loads the version each row names (T2, sidecar side)

Owner read, approved together with Task 4, shipped after it.

Files: `sidecar/src/takeit_server.py`, `sidecar/tests/test_takeit_server.py`,
`sidecar/tests/test_takeit_routes.py`, `sidecar/README.md`.

1. Request contract: each row carries `version`:
   `{"alert_type", "rows": [{"alert_id", "features", "version"}]}`. A row with
   no `version`, or one that fails the version pattern, makes the whole
   request a 400 (the cron never sends one, per Task 4 step 2).
2. `_load_bundle(alert_type, version)` loads
   `takeit/{alert_type}_joblib_{version}.joblib` directly. It no longer reads
   the manifest; `MANIFEST_PATH` goes. If the list call finds no blob with
   that exact pathname, it raises a new `BundleNotFoundError`.
3. `_bundle_cache` becomes an `OrderedDict` keyed by `(alert_type, version)`,
   capped at 4 entries, least recently used evicted on insert. A hit moves
   the key to the end. The module lock guards only reads and writes of the
   cache; a per-key lock serializes loads of the same key, so a slow load of
   one version never holds up a cache hit or a load of another.
4. `_explain_rows` groups the rows by version, loads each group's bundle, and
   explains each group with its own bundle. A group whose bundle cannot be
   loaded does not fail the others: its rows are left out of `results` and
   listed in a new response field `unexplained: [{"alert_id", "version",
"reason"}]`, where `reason` is
   - `unknown_version` for `BundleNotFoundError`, logged once per version per
     request at WARNING (the cron reports it as an error);
   - `load_failed` for any other load exception, logged with
     `logger.exception`.

   Both failures are cached per `(alert_type, version)` for 30 minutes, in a
   dict capped at 8 entries: within that time the version's rows go straight
   to `unexplained` with the cached reason, with no Blob call and no new log
   or event. So a joblib that will not unpickle costs one download and one
   Sentry event per 30 minutes, not one every 2 minutes.

   An exception while explaining a loaded group still fails the whole request
   as today (RuntimeError → 503, other → 500, each through
   `logger.exception`).

5. The response is always `{"results": [...], "unexplained": [...]}`, both
   present, both possibly empty.
6. `handle_health_payload`'s `bundles_loaded` lists cache keys as
   `"{alert_type}@{version}"`, sorted.
7. The module docstring, `is_enabled`'s docstring (which wrongly says the
   result is cached) and the README's Take-It bullet match the code.
8. Tests, written first:
   - two versions in one request load two bundles, and each row's SHAP comes
     from its own bundle (distinguishable fakes);
   - a second request for a cached version makes no Blob call;
   - a fifth distinct key evicts the least recently used one;
   - an unknown version: 200, its rows in `unexplained` as `unknown_version`,
     the other rows still explained, one WARNING, no Sentry event;
   - a version whose load raises: 200, its rows `load_failed`, the other rows
     explained, one Sentry event; a second request within 30 minutes makes no
     Blob call and files no event; after 30 minutes it retries;
   - a load blocked on one key does not block a cache hit on another key;
   - missing or malformed `version`: 400;
   - `bundles_loaded` shows `alert_type@version`.

Acceptance: `make review` in `sidecar/` passes, then `npm run review`.

As built (2026-12-21):

- Only `load_failed` is remembered, for 30 minutes in a dict capped at 8.
  `unknown_version` is not remembered: each request re-checks Blob, with one
  WARNING per version and no event. That follows open question 1's owner-decided
  text ("every 2 minutes for a missing file") over step 4's "Both failures are
  cached".
- A bundle without a `model`, or without a non-empty `feature_cols` list of
  str, is `load_failed` and is never cached.
- Each eviction from the bundle cache or the failure memory logs one WARNING
  naming the `alert_type@version`.
- The loader, the cache, the per-key slot locks and the failure memory live in
  `sidecar/src/takeit_bundles.py` (`load_bundle`). `takeit_server.py` keeps
  request validation, grouping by version and SHAP.

## Task 6: repair the flags already stored (T2 history)

Runs after Task 5 is live. A one-off script, not a service change.

Files: `sidecar/src/repair_top_features.py`,
`sidecar/tests/test_repair_top_features.py`. It lives in `src/` so
`make review` lints it and measures its coverage, and its test imports it
like the other modules.

It reuses `takeit_server`'s loader and `_explain_rows`, so a repaired row is
computed by the same code as a live fill. It reads the stored
`takeit_features` and never the re-derived ETF columns. It writes only
`takeit_top_features`, never `takeit_prob`, so the owner's blanket block on
`scripts/backfill_takeit.py` (which re-scores `takeit_prob`) does not apply.

As built, note for this task (2026-12-21): the loader is now
`takeit_bundles.load_bundle(alert_type, version)` in
`sidecar/src/takeit_bundles.py`. It raises `BundleNotFoundError` for a version
with no model file and `CachedFailureError` for one whose load failed within the
last 30 minutes (any other exception is a fresh load failure). The group-explain
function in `sidecar/src/takeit_server.py` is `_explain_group(bundle, rows)`;
`_explain_rows(alert_type, rows)` still groups rows by version and loads each
bundle, returning `(results, unexplained)`.

1. Rows: both tables, `takeit_top_features IS NOT NULL AND takeit_features IS
NOT NULL AND takeit_model_version IS NOT NULL`, read in keyset pages by
   `id` (5,000 rows a page), version taken as in Task 4 step 2.
2. Pairing check first. `scripts/backfill_takeit.py` once rewrote `takeit_prob`
   and the version on some rows from re-derived features, without touching
   `takeit_features`. On such a row the stored features did not produce the
   stored prob, so explaining them would explain the wrong vector. For each
   row the script recomputes the calibrated prob from the stored features with
   the row's version, as `explain_row` in `ml/src/takeit/shap_explainer.py`
   does (`model.predict_proba`, then `calibrator.transform`). A row whose
   result differs from the stored `takeit_prob` by more than 1e-4 is skipped
   and counted as `unpaired`, never rewritten.
3. A paired row is rewritten when its recomputed flags differ from the stored
   ones in substance: a different name list or order in `positive` or
   `negative`, or any `shap_value` off by more than 1e-3. Smaller differences
   are package or platform drift (flags were filled over months, on Linux, by
   earlier package versions) and are left alone.
4. Dry run (default): writes a plan file to
   `docs/tmp/takeit-top-features-repair-<date>/plan.jsonl` with
   `{table, id, version, old, new}` per row to rewrite, and prints per table
   and version: rows read, `unpaired`, rows whose names or order changed,
   rows with value-only changes above 1e-3, the largest value difference
   among the rest, and rows skipped because their version has no model file
   or fails to load.
5. `--apply --plan-file <path>` writes exactly the plan's rows, 500 per
   `UPDATE … FROM unnest(…)`, each guarded by
   `takeit_top_features = <old>::jsonb` so a row changed since the dry run is
   left alone and counted. The plan file is the backup; `--undo-file <path>`
   writes `old` back under the mirror guard.
6. Limits model threads to 4 (the CPU-load rule).
7. Tests (DB connection and Blob mocked): unpaired rows skipped and counted;
   names-changed vs. drift-only rows; the plan file's contents; apply's guard
   skips a changed row; undo restores; a version with no model file is
   skipped and counted.
8. Run: the dry run (read-only, but it reads every flagged row's features) and
   the apply both run on a weekday 15:30–18:00 CT or a weekend day 05:00–18:00
   CT, never in market hours or while Neon sleeps. Hand-check two rewritten
   rows against a fresh explain. The apply waits on open question 7.

Acceptance: `make review` in `sidecar/` passes, then `npm run review`.

As built (2026-12-21): the repair also requires each stored flag's `feature_value`
to match the stored features; it catches `backfill_takeit.py` rows that pair by
prob through isotonic flat stretches. That script stores the plain version, so the
version string can't identify them; those rows are counted as `other vector` and
never rewritten. The check cannot see a backfilled row whose re-derived vector and
stored features differ only in features no flag names, or a row with no flagged
entries: such rows pass it, and `sidecar/README.md` says the same.
The script enforces step 8's window in code: all three commands exit 2 outside it,
with no override (start inclusive, 18:00 exclusive, Chicago time).

As built: the dry run on 2026-12-21 found no damaged flag (one planned row, an exact SHAP tie, left unapplied by the owner), and the script was deleted on 2026-12-21 (2026-12-21-takeit-sidecar-json-model-design.md, Phase 1).

## Rollout

1. Tasks 1–3 land on `main` by themselves after their reviews and are pushed
   after 15:00 CT (sidecar rule). Check: the Railway deploy succeeds, the boot
   log shows the server listening before the database probe, and `/health`
   answers 200.
2. Tasks 4–5 wait on the worktree branch until the owner approves both diffs.
   Before Task 5 ships, a read-only check (05:00–18:00 CT): count the rows the
   cron would select, by version, and confirm each version's joblib exists in
   Blob and loads in the sidecar venv. A version that fails goes to the owner
   with the count before anything ships. Then Task 4 is pushed alone; once
   its Vercel deploy is READY, Task 5 is pushed after 15:00 CT. If Task 5's deploy fails or is rolled back, the
   cron still works against the old sidecar. Once Task 5 is live, never roll
   Vercel back past Task 4 alone: roll the sidecar back first, or every tick's
   request is a 400.
3. On the first trading morning after Task 5: the first `takeit-fill-shap`
   runs report `success`, and `/takeit/health` lists `lottery@<v>` and
   `silentboom@<v>` matching the versions on the rows filled.
4. Task 6 is pushed after 15:00 CT (`sidecar/` redeploys the sidecar), then
   run as in its step 8.

## Data dependencies

- No migration: `takeit_model_version` exists on both tables (migration in
  `api/_lib/db-migrations.ts`).
- No new env var. Task 6 reads `DATABASE_URL` and `BLOB_READ_WRITE_TOKEN`
  from the environment of the operator's shell.
- Blob: reads versioned joblib paths that already exist.

## Open questions (default picks)

1. **Owner: rows that can never be explained — retry or give up?** A row
   whose model file is missing (`unknown_version`) or will not load
   (`load_failed`) stays without flags and is retried: every 2 minutes for a
   missing file (paging), every 30 minutes for a load failure (Task 5's
   cache). Default: keep retrying, because bundles are never deleted, so
   either case means something to fix. Alternative: after a day, mark the
   rows done with an empty flag set, so the alert card shows no flags for
   good and the alerts stop.
   **Decided by the owner, 2026-12-20 18:34 CT: keep retrying (the default).**
2. **Make versioned uploads write-once.** `upload_takeit_bundles.mjs` could
   refuse to overwrite an existing version path and refuse to publish the
   manifest when the joblib is missing. Today a same-day re-export silently
   replaces the bytes behind a version that rows already reference, and the
   scorer keeps its cached copy too. Default: not in this change; raise with
   the owner, because it changes the retrain workflow (a same-day re-export
   would need a new version string).
3. **Load the JSON bundle instead of the joblib** (audit T5: the joblibs were
   pickled on xgboost 3.2.0, the sidecar runs 3.4.1; a Booster built from the
   JSON gave identical SHAP in a probe). Default: out of scope. Task 5's
   `load_failed` reason keeps an unloadable old joblib from blocking current
   rows meanwhile.
4. **Cache size 4.** Default 4: both alert types across one version change.
   An older version's rows needing explanation after two retrains is rare and
   costs one reload.
5. **Should `/health` depend on Neon at all?** No sidecar route uses Neon,
   but Railway's deploy health check is `/health`, so a Neon outage can block
   a sidecar deploy. Commit `1e8c6fc7a` (09-29) made Neon the readiness signal
   on purpose. Dropping it would also retire `DATABASE_URL`, psycopg2, the
   gcc build stage and `libpq5`. **Decided by the owner, 2026-12-20 18:19
   CT: keep it as is.** Task 3 only bounds the probe.
6. **Can Task 5 ship if the pre-ship check (Rollout step 2) finds a version
   that will not load?** Default: no; bring the count to the owner first.
   **Decided by the owner, 2026-12-20 18:34 CT: the default.**
7. **Owner: does Task 6's apply wait for a yes?** It rewrites the flags on
   past alert cards. Default: yes. The owner sees the dry run's counts and
   the two hand-checked rows, then says go.
   **Decided by the owner, 2026-12-20 18:34 CT: the default.**
