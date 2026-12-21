# Railway Sidecar (SHAP + Archive)

Python service deployed to **Railway** (not Vercel). Serves the Take-It SHAP explainer and read-only DuckDB queries over the frozen historical futures archive.

> **Databento ingestion removed (2026-09-29).** The sidecar used to stream futures OHLCV-1m bars, top-of-book, trade ticks, and ES options trades/statistics from Databento into Neon. The Databento subscription was cancelled, so that path (and the `databento` dependency and `DATABENTO_API_KEY`) is gone. Live futures data now comes from the `uw-stream` Railway service. The `/data/archive` Parquet archive (originally sourced from Databento) is frozen but still served read-only.
>
> **Theta Data Terminal and multileg-classify fallback removed (2026-10-02).** The co-resident Theta Data Terminal (Java jar, nightly SPX EOD fetch into `theta_option_eod`) never ran in production and is gone, along with its JRE and `THETA_*` env vars. `POST /takeit/multileg-classify` is gone too. The standalone classifier that replaced it has since been retired: multi-leg trades are now flagged from the exchange's trade code on the anchor print (`api/_lib/anchor-legs.ts`).

## Why a separate service?

The DuckDB archive needs a persistent `/data` volume, and the SHAP explainer keeps heavy ML deps and loaded model bundles warm. Neither fits Vercel's stateless function model. Railway lets us run a real process with a `/data` volume.

## What it does

- **Archive volume**: persistent `/data/archive` on Railway, seeded from Vercel Blob by a one-shot, SHA-resumable `POST /admin/seed-archive`. Frozen: the last archived session is 2026-04-17 and nothing appends to it, so the `embed-yesterday` and `fetch-day-ohlc` crons read Postgres directly (`api/_lib/postgres-day-summary.ts`) and make no sidecar call. See `docs/superpowers/specs/archive-volume-seed-2026-04-18.md`.
- **Take-It SHAP server**: `src/takeit_server.py` serves `/takeit/explain` and `/takeit/health` for the `takeit-fill-shap` cron. It explains each row with the model version that row names, never with whichever it loaded first.
  - **Request.** Each row is `{"alert_id", "features", "version"}`. `version` is 1 to 64 characters from `A-Za-z0-9._-` (the cron checks the same pattern); a row without one, or with a malformed one, makes the whole request a 400. A `features` value that is not a finite number or null is a 400 too.
  - **Loading.** The first request that names a version downloads `takeit/{alert_type}_joblib_{version}.joblib` from private Vercel Blob and keeps it loaded, at most 4 bundles, least recently used dropped. The sidecar reads no manifest and has no fallback: a row is explained by its own version or not at all. A slow download of one version never holds up a cached version or the download of another.
  - **Response.** Always `{"results": [...], "unexplained": [{"alert_id", "version", "reason"}]}`, both keys present. A version that cannot be loaded does not fail the request: its rows go to `unexplained` and the rest are explained. `reason` is `unknown_version` (no such file in Blob; one WARNING per version per request, no Sentry event) or `load_failed` (the model file could not be loaded: Blob unreachable, or the file would not unpickle or lacks its model or feature list; one Sentry event). The cron's response schema accepts exactly those two strings, so the cron must change before the sidecar sends any new reason.
  - **Failure memory.** A load that fails is remembered per alert type and version for 30 minutes (at most 8 entries): within that time its rows go straight to `unexplained` as `load_failed` with no Blob call, no log line and no event. A joblib that will not unpickle costs one download and one event per 30 minutes, not one per cron run. A missing file (`unknown_version`) is not remembered: every request that names the version asks Blob again, so a model file uploaded after the cron sent its version is used by the next request. Each bundle dropped from the cache of 4, and each failure dropped from the memory of 8, logs one WARNING naming its `alert_type@version`.
  - **Health.** `/takeit/health` lists the loaded bundles as `alert_type@version`, sorted.
- **Archive reads**: `src/archive_query.py` runs DuckDB over the Parquet archive for the read-only `/archive/*` routes, with a cap on concurrent queries. Every `/archive/*` request must carry `Authorization: Bearer <TAKEIT_SIDECAR_SHARED_SECRET>`, checked before a query slot is taken; with the variable unset the routes answer 503. `/health` and `/takeit/health` need no header.
- **Failed secret checks**: each rejected `/archive/*` bearer, `/takeit/explain` bearer and `X-Admin-Token` logs one WARNING with the check, the reason (`missing` when the request sent no credential, `wrong` when it sent one that did not match) and the client address (`X-Real-IP`, else the raw `X-Forwarded-For`, else the socket peer; cut at 200 characters and only logged, never trusted). At most once per check and reason per 10 minutes it also logs an ERROR, which Sentry reports as an event tagged `reason` with the same two values; each reason has its own window, so a caller that sends nothing cannot hide a wrong secret. The response is still the same 401. A log line never holds a secret, a presented value or a length.
- **Short secrets**: at boot, a set `TAKEIT_SIDECAR_SHARED_SECRET` or `ARCHIVE_SEED_TOKEN` under 32 characters logs one ERROR naming the variable. The sidecar still starts and still accepts that secret.

The running sidecar writes nothing to Postgres; the one-off repair script (see "Repairing stored SHAP flags" below), run by hand, is the only code here that does. Its callers are [`api/_lib/archive-sidecar.ts`](../api/_lib/archive-sidecar.ts) (via `SIDECAR_URL`) and [`api/cron/takeit-fill-shap.ts`](../api/cron/takeit-fill-shap.ts) (via `SIDECAR_TAKEIT_URL`).

## Local development

```bash
cd sidecar
python3.12 -m venv .venv            # Windows: py -3.12 -m venv .venv
source .venv/bin/activate           # Windows (Git Bash): source .venv/Scripts/activate
pip install -r requirements-dev.txt # runtime deps + pytest/ruff; the image installs requirements.txt only
cp .env.example .env                # fill in DATABASE_URL at minimum
set -a; source .env; set +a         # export it: main.py checks the process environment, not .env
python -m src.main
```

`config.py` reads `.env` for its own fields (`DATABASE_URL`, `PORT`, `LOG_LEVEL`), but the boot check for `DATABASE_URL` and every other variable below read the process environment, so the file has to be exported. Keep values that contain `&` in quotes before sourcing.

Health check: `curl http://localhost:8080/health` returns `{"status": "ok", "checks": {"db": true}}` (200) when the DB is reachable, `degraded` (503) otherwise (owner decision 2026-12-20: Neon stays in `/health`). Boot starts the HTTP server and registers the signal handlers first, then runs one database probe. The probe is non-fatal and bounded: during a Neon outage the SHAP and `/archive/*` routes stay up while `/health` reports 503, and SIGTERM is handled within 6 s.

### Tests

```bash
pytest tests/
# or
make test        # Windows: make test PYTHON=.venv/Scripts/python
```

The Makefile defaults to `PYTHON ?= .venv/Scripts/python` on Windows and `.venv/bin/python` elsewhere. `make lint` auto-fixes with ruff (`ruff check --fix` plus `ruff format`), and `make review` runs lint, then the tests with coverage. CI runs `make review PYTHON=python`, so format drift is fixed in CI rather than failing it (the uw-stream gate only checks).

## Environment variables

Sidecar is the canonical owner of these in **Railway**, not Vercel. `.env.example` holds every variable below except the ignored `LOG_LEVEL` and the Railway-set ones, with empty or placeholder values. Only `DATABASE_URL` is required to boot; the rest switch features on.

| Variable                                       | Required?                          | Purpose                                                                                                             |
| ---------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                 | yes (boot exits without it)        | Neon connection, used only by the `/health` db probe and the boot probe (psycopg2; see "Database probe")            |
| `SENTRY_DSN`                                   | optional                           | Error tracking; empty disables Sentry. Events carry `server_name=futures-sidecar`                                   |
| `TAKEIT_SERVER_ENABLED`                        | optional, default `0`              | `1` enables `POST /takeit/explain`; otherwise it returns 503                                                        |
| `TAKEIT_SIDECAR_SHARED_SECRET`                 | for `/archive/*` and Take-It       | Bearer for `/archive/*` and `/takeit/explain`; unset: both 503. Must equal Vercel's `SIDECAR_TAKEIT_SECRET`         |
| `BLOB_READ_WRITE_TOKEN`                        | when Take-It or seeding is enabled | Reads the Take-It model bundles and the archive files the seeder pulls                                              |
| `ARCHIVE_MANIFEST_URL`                         | to enable seeding                  | Manifest of archive files in Blob. Without it (or the Blob token), `POST /admin/seed-archive` returns 401           |
| `ARCHIVE_SEED_TOKEN`                           | to enable seeding                  | Must match the `X-Admin-Token` header on `POST /admin/seed-archive`                                                 |
| `ARCHIVE_BLOB_ALLOWED_HOSTS`                   | optional                           | Comma-separated extra hosts the seeder may download from (the manifest's own host is always allowed)                |
| `ARCHIVE_ROOT`                                 | optional                           | Volume path; default `/data/archive`                                                                                |
| `ARCHIVE_QUERY_CONCURRENCY`                    | optional                           | Concurrent `/archive/*` DuckDB queries; default 2 (503 when all slots are busy)                                     |
| `TAKEIT_MAX_BODY_BYTES`                        | optional                           | `/takeit/explain` body cap; default 1 MiB (413 above it)                                                            |
| `PORT`                                         | optional                           | Default 8080                                                                                                        |
| `LOG_LEVEL`                                    | ignored                            | Parsed by `config.py` but not applied; logs are always INFO                                                         |
| `RAILWAY_RUN_UID`                              | Railway setting                    | `0` on Railway so the container can write to the volume. Not read by sidecar code                                   |
| `RAILWAY_ENVIRONMENT`, `RAILWAY_DEPLOYMENT_ID` | set by Railway                     | Sentry `environment` and `release`                                                                                  |

`DATABASE_URL` now exists only for the `/health` db probe: since Theta was removed, no sidecar route reads or writes Neon. It is still required at boot; removing it is a separate decision.

## Database probe

`src/db.py` holds the only Neon connection, `is_db_healthy()`, which `/health` and boot call. There is no pool: each probe opens a fresh connection with `connect_timeout=3`, `tcp_user_timeout=5000` (ms) and TCP keepalives, runs `SET LOCAL statement_timeout = '2s'` and `SELECT 1` in one transaction, and closes it. `SET LOCAL` replaces a startup option, which Neon's transaction pooler rejects; the DSN is still used without its query string.

- **Wall bound.** The probe runs on a worker thread and a caller waits for it at most 6 s (`PROBE_WALL_S`). That covers a server that accepted the connection and then stopped answering, and `connect_timeout` applying per resolved address. A probe still running at 6 s counts as a failure (`/health` answers 503).
- **One probe at a time.** Callers that find a probe in flight wait on it, within what is left of the probe's 6 s (counted from when it started), instead of connecting again, so unauthenticated `/health` calls cannot open a flood of connections. A stuck probe is never replaced: no new connection starts until it ends, so at most one exists.
- **Result reuse.** A result under 5 s old (`RESULT_TTL_S`) is returned without probing.
- **Reporting.** A failure or timeout goes to Sentry through `capture_exception` at most once per 10 minutes (`REPORT_INTERVAL_S`); the first failure after a success is always reported, and a probe that stays stuck is reported again when `/health` is called, at most once every 10 minutes (under one fixed message, with the time stuck as an event extra, so Sentry keeps one issue). The probe catches `Exception` only, so the test suite's no-database guard (a `BaseException`) still surfaces.

## Repairing stored SHAP flags (one-off)

`src/repair_top_features.py` recomputes the `takeit_top_features` already stored on past alert rows, each with the model version the row names, and rewrites the ones that differ in substance. It exists because, before the per-version fix, the sidecar explained every row with whichever model it had loaded first. It writes `takeit_top_features` and nothing else, never `takeit_prob`, and it computes the flags with the code a live fill runs (`takeit_server._explain_group`). It is not part of the service: nothing imports it, and it makes no change until `--apply`.

Run it by hand from the repo root, with `DATABASE_URL` and `BLOB_READ_WRITE_TOKEN` exported in your shell (they name production: never put them in a file in the repo). Run it on a weekday 15:30–18:00 CT or a weekend day 05:00–18:00 CT, never in market hours or while Neon sleeps. The script enforces this: all three commands below (the dry run, `--apply` and `--undo-file`) refuse with exit 2 outside the window, checked once at the start, before the environment is read or anything connects. The start is inclusive and 18:00 is not, and there is no override (market holidays on a weekday count as weekdays).

```bash
# 1. Dry run: reads every flagged row, writes the plan, changes nothing in the database.
sidecar/.venv/Scripts/python sidecar/src/repair_top_features.py

# 2. Apply, after the owner's go: writes exactly the plan's rows.
sidecar/.venv/Scripts/python sidecar/src/repair_top_features.py --apply --plan-file docs/tmp/takeit-top-features-repair-<date>/plan.jsonl

# 3. Undo: puts the plan's `old` flags back (the plan file is the backup).
sidecar/.venv/Scripts/python sidecar/src/repair_top_features.py --undo-file docs/tmp/takeit-top-features-repair-<date>/plan.jsonl
```

- **Dry run.** Reads both alert tables in keyset pages of 5,000 rows by id, on a read-only connection, and writes `docs/tmp/takeit-top-features-repair-<date>/plan.jsonl` (gitignored): one `{table, id, version, old, new}` line per row to rewrite. It refuses to start when that file exists, because the plan is what an undo restores from, and it will not replace one that appears while it runs: each run writes its own `plan.jsonl.<pid>.partial` and publishes it with a hard link, which fails where the target exists (on a volume without hard links, an exclusive create claims the name first). When that happens it prints its counts, exits 2 and names the partial it kept, which holds the plan. A dry run that fails (a database error, a crash) deletes its partial, so the only `plan.jsonl.*.partial` that can be left in the folder is one a lost race kept on purpose; and a move that fails on a volume without hard links removes its empty claim, says where the partial is, and leaves no `plan.jsonl`. The version of a row is its `takeit_model_version` up to the first `+`. Each version's model is loaded once per run.
- **Keep the plan.** It is the only undo, and it sits in a gitignored folder of whichever checkout ran the script: `git worktree remove` deletes ignored files with the checkout. Copy `plan.jsonl` outside the repo right after the dry run (the last line of the dry run says so) and keep the copy until the owner has signed off on the result. Neon's 7-day point-in-time restore is the only other backup.
- **The report**, per table and version: rows read; `unpaired` (the calibrated prob recomputed from the stored features is more than 1e-4 from the stored `takeit_prob`, or there is no stored prob, or the features are ones the live endpoint would refuse: such a row is never rewritten, because explaining it would explain the wrong vector); `other vector` (see below); `stored value not flags` (the stored value is not an object with `positive` and `negative` lists of entries that each have a name and a finite numeric `shap_value`, so NaN, Infinity and an integer no float holds do not count: never rewritten, because the plan could not hold it, and one such row does not take its version down with it); rows whose names or order changed; rows with value-only changes above 1e-3; the rest as `unchanged` with the largest drift seen; and rows skipped because the version has no model file, fails to load, or is not a valid version string.
- **`other vector`.** The prob check alone cannot tell a row that `scripts/backfill_takeit.py` rewrote: that script stored the prob and the flags of a re-derived vector and the plain bundle version (no suffix, so the version string cannot identify the row), and left the stored features alone. Isotonic calibration has flat stretches, so the stored features and that vector can give the same prob. The cron stores, for each flagged entry, `feature_value == float(V[name])` for the stored features V (null when V's value is null or absent), so a paired row whose flags carry any other `feature_value` (numbers compared to a relative 1e-9, an int equal to the same float) is counted as `other vector` and never rewritten. The check cannot see a backfilled row whose vector and stored features differ only in features no flag names, or a row with no flagged entries.
- **Apply and undo** read the plan file, refuse a malformed one before connecting (the message names the line; a `new` is malformed when an entry has no name or no finite numeric `shap_value` (NaN, Infinity and integers no float holds are refused), when a `feature_value` is neither a finite number nor null, and a row id outside a bigint is malformed too: the write would refuse each of them only after earlier batches had committed), and write it in batches of 500 rows, one `UPDATE … FROM unnest(…)` and one transaction each, guarded by `takeit_top_features = <expected>::jsonb`. A row that changed since the dry run (since the apply, for an undo) is left alone and counted as skipped. A database error stops the run: it prints how many rows were written, and the failed batch is rolled back and every earlier batch is committed. If the error comes from `COMMIT` itself, the batch may already be committed (the connection can drop after the server has committed), so the report says that batch's outcome is unknown, not that it was rolled back. In every case, run the same command again with the same plan file: rows already written are skipped, the rest are written. Whatever stops a run, even an unreadable plan or Ctrl-C, the report of what was committed is printed first.
- **Exit code.** 0 done, 1 a database or other failure, 2 refused (bad flags, outside the run window, a missing variable, a bad plan file, an existing plan).
- **CPU.** Model threads are limited to 4: `OMP_NUM_THREADS` is set before numpy and xgboost load, and each loaded model's booster gets `nthread=4`, because the pickled bundles carry `nthread=-1`.

## Dependencies

`requirements.in` is the file to edit: the ranges, the caps and the pins, each with the reason on its line. `requirements.txt` is generated from it and pins every package, transitive ones included, so a Railway build installs exactly what the file names and only a commit changes a version. Do not edit it by hand.

- To change a range, edit `requirements.in`, then run the command in the first lines of `requirements.txt` (`uv pip compile --universal --python-version 3.12 requirements.in -o requirements.txt`, from `sidecar/`). Every other pin stays. To move one package within its range, add `-P <package>` to that command.
- Run the tests (`make test-cov`). The Dockerfile installs the file with `--no-deps`, and a `pip check` step fails the build when the file is missing a dependency or holds a pair that does not fit, in which case Railway keeps the current deployment.
- `requirements-dev.txt` keeps plain ranges: it affects only CI and local tests.
- A push redeploys the service and briefly takes Take-It scoring down, so land a change on main after 15:00 CT. That holds for an applied Dependabot PR too: this repo applies those on main rather than merging them on GitHub, and the pre-push hook guards only local pushes.

## Deployment

Railway auto-deploys on push to `main` for this service. `vercel.json`'s `ignoreCommand` skips Vercel deploys for changes confined to `sidecar/`, so Vercel and Railway are independent.

```bash
# View Railway logs
railway logs --service sidecar

# Redeploy the latest deployment (railway up would upload the local directory instead)
railway redeploy --service sidecar -y
```

The Railway service sets the watch path (`/sidecar/**`) and the health check (`healthcheckPath` = `/health`) itself; there is no `railway.toml` (removed 2026-12-20, because Railway stops reading config-as-code files for existing services on 2027-01-01). The image's Docker `HEALTHCHECK` also curls `/health`, with an 8 s timeout so it agrees with the probe's 6 s bound; Railway uses `healthcheckPath` instead, so the `HEALTHCHECK` matters only for a local `docker run`. Leave Railway's Liveness Checks off for this service: they would run the Neon probe continuously, keeping Neon awake overnight, and restart the sidecar on a Neon outage. The [Dockerfile](Dockerfile) is the source of truth for the build.

## Source layout

```text
src/
  main.py             # Entry point: env check, HTTP server, signal handlers, then one database probe
  auth.py             # Shared-secret checks (bearer, admin token) compared as bytes; short-secret list and failed-check report
  config.py           # Env vars + settings
  db.py               # The /health database probe (fresh connection, timeouts, wall bound, one at a time)
  front_month.py      # Front-month CTE SQL for archive queries
  takeit_server.py    # /takeit/explain + /takeit/health (SHAP)
  takeit_bundles.py   # Take-It model bundles: Blob download per version, LRU cache, failure memory
  repair_top_features.py  # One-off script (not the service): recompute stored SHAP flags per version
  archive_seeder.py   # /admin/seed-archive
  archive_query.py    # Read-side of /data/archive
  health.py           # HTTP server + /health and route dispatch
  sentry_setup.py     # Sentry tagging
  logger_setup.py     # Pino-style structured logs
```

## Related specs

- `docs/superpowers/specs/sidecar-refactor-2026-05-02.md` — modular split
- `docs/superpowers/specs/archive-volume-seed-2026-04-18.md` — archive volume contract
- `docs/superpowers/specs/databento-removal-2026-09-29.md` — Databento removal, the UW futures substitution, and the F4 strip (Theta, multileg-classify fallback)
- `docs/superpowers/specs/multileg-classifier-service-split-2026-05-28.md` — why the classifier left the sidecar (superseded: the classifier is retired)
- Historical: `theta-railway-sidecar-2026-04-18.md` (Theta design, removed), `max-leverage-databento-uw-2026-04-18.md` (data sourcing), `phase2a-sidecar-l1-ingest-2026-04-18.md` (L1 ingest, removed)

## Operational notes

- `psycopg2` (one short-lived connection per probe in `db.py`) backs the `/health` DB probe, and the one-off `repair_top_features.py`.
- The `uw-stream` Railway service uses **asyncpg** instead — different access pattern (concurrent, fan-in from websocket).
