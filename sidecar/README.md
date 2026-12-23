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
  - **Loading.** The first request that names a version downloads `takeit/{alert_type}_classifier_{version}.json` from private Vercel Blob, the classifier JSON that Vercel scores from. It checks the file (the `version`, `alert_type` and `xgb_json_schema` it carries, a non-empty list of str `feature_cols`, and an `xgb_model`), loads the `xgb_model` into an XGBoost Booster whose feature names must equal `feature_cols`, builds the SHAP explainer once, and keeps the bundle loaded, at most 4 bundles, least recently used dropped. The sidecar never uses the manifest to choose a row's model and has no fallback: a row is explained by its own version or not at all. A slow download of one version never holds up a cached version or the download of another.
  - **Warm-up.** At boot, on a daemon thread that holds up neither the HTTP server nor the database probe, the sidecar reads `takeit/latest.json` and, for each alert type it names, loads that version and explains one empty row (`{"alert_id": "warm-up", "features": {}}`). Each version that works logs one `takeit bundle warmed: alert_type@version` line (INFO, on the `sidecar` logger). A failure is one Sentry event at deploy time instead of at the cron's next tick: a model that will not load (the same event and failure memory as a request, so the cron's first request for it files no second event), a model that loads but cannot explain (`takeit warm-up explain failed`), a manifest that is missing, not JSON or malformed (`takeit warm-up: manifest unreadable`; nothing is warmed), or an `is_enabled` check that raises, as when a library binary will not load (`takeit warm-up: is_enabled check failed`; nothing is warmed). A version the manifest names with no file in Blob logs the usual `takeit bundle not found` WARNING and no event. It does nothing, and makes no Blob call, unless `TAKEIT_SERVER_ENABLED=1`. The manifest only picks what to warm: a request's rows are still explained by the version each names.
  - **Response.** Always `{"results": [...], "unexplained": [{"alert_id", "version", "reason"}]}`, both keys present. A version that cannot be loaded does not fail the request: its rows go to `unexplained` and the rest are explained. `reason` is `unknown_version` (no such file in Blob; one WARNING per version per request, no Sentry event) or `load_failed` (the model file could not be used: Blob unreachable, or the file could not be loaded or parsed, or fails its checks; one Sentry event). The cron's response schema accepts exactly those two strings, so the cron must change before the sidecar sends any new reason.
  - **Failure memory.** A load that fails is remembered per alert type and version for 30 minutes (at most 8 entries): within that time its rows go straight to `unexplained` as `load_failed` with no Blob call, no log line and no event. A model file that cannot be loaded or parsed, or fails its checks, costs one download and one event per 30 minutes, not one per cron run. A missing file (`unknown_version`) is not remembered: every request that names the version asks Blob again, so a model file uploaded after the cron sent its version is used by the next request. Each bundle dropped from the cache of 4, and each failure dropped from the memory of 8, logs one WARNING naming its `alert_type@version`.
  - **Health.** `/takeit/health` lists the loaded bundles as `alert_type@version`, sorted.
- **Archive reads**: `src/archive_query.py` runs DuckDB over the Parquet archive for the read-only `/archive/*` routes, with a cap on concurrent queries. Every `/archive/*` request must carry `Authorization: Bearer <TAKEIT_SIDECAR_SHARED_SECRET>`, checked before a query slot is taken; with the variable unset the routes answer 503. `/health` and `/takeit/health` need no header.
- **Failed secret checks**: each rejected `/archive/*` bearer, `/takeit/explain` bearer and `X-Admin-Token` logs one WARNING with the check, the reason (`missing` when the request sent no credential, `wrong` when it sent one that did not match) and the client address (`X-Real-IP`, else the raw `X-Forwarded-For`, else the socket peer; cut at 200 characters and only logged, never trusted). At most once per check and reason per 10 minutes it also logs an ERROR, which Sentry reports as an event tagged `reason` with the same two values; each reason has its own window, so a caller that sends nothing cannot hide a wrong secret. The response is still the same 401. A log line never holds a secret, a presented value or a length.
- **Short secrets**: at boot, a set `TAKEIT_SIDECAR_SHARED_SECRET` or `ARCHIVE_SEED_TOKEN` under 32 characters logs one ERROR naming the variable. The sidecar still starts and still accepts that secret.

Nothing in `sidecar/` writes to Postgres. Its callers are [`api/_lib/archive-sidecar.ts`](../api/_lib/archive-sidecar.ts) (via `SIDECAR_URL`) and [`api/cron/takeit-fill-shap.ts`](../api/cron/takeit-fill-shap.ts) (via `SIDECAR_TAKEIT_URL`).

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

Health check: `curl http://localhost:8080/health` returns `{"status": "ok", "checks": {"db": true}}` (200) when the DB is reachable, `degraded` (503) otherwise (owner decision 2026-12-20: Neon stays in `/health`). Boot starts the HTTP server and registers the signal handlers first, then starts the Take-It warm-up thread, then runs one database probe. The probe is non-fatal and bounded: during a Neon outage the SHAP and `/archive/*` routes stay up while `/health` reports 503, and SIGTERM is handled within 6 s.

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

## Dependencies

`requirements.in` is the file to edit: the ranges, the caps and the pins, each with the reason on its line. `requirements.txt` is generated from it and pins every package, transitive ones included, so a Railway build installs exactly what the file names and only a commit changes a version. Do not edit it by hand.

- To change a range, edit `requirements.in`, then run the command in the first lines of `requirements.txt` (`uv pip compile --universal --python-version 3.12 requirements.in -o requirements.txt`, from `sidecar/`). Every other pin stays. To move one package within its range, add `-P <package>` to that command.
- Run the tests (`make test-cov`). The Dockerfile installs the file with `--no-deps`, and a `pip check` step fails the build when the file is missing a dependency or holds a pair that does not fit, in which case Railway keeps the current deployment.
- `requirements-dev.txt` keeps plain ranges: it affects only CI and local tests.
- Apply a Dependabot PR for this folder only after its CI on GitHub is green: a local gate on a venv that was not reinstalled tests the old versions.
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
  main.py             # Entry point: env check, HTTP server, signal handlers, the Take-It warm-up thread, then one database probe
  auth.py             # Shared-secret checks (bearer, admin token) compared as bytes; short-secret list and failed-check report
  config.py           # Env vars + settings
  db.py               # The /health database probe (fresh connection, timeouts, wall bound, one at a time)
  front_month.py      # Front-month CTE SQL for archive queries
  takeit_server.py    # /takeit/explain + /takeit/health (SHAP) + the boot warm-up
  takeit_bundles.py   # Take-It model bundles: Blob download per version, LRU cache, failure memory, manifest read for the warm-up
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

- `psycopg2` (one short-lived connection per probe in `db.py`) backs the `/health` DB probe.
- The `uw-stream` Railway service uses **asyncpg** instead — different access pattern (concurrent, fan-in from websocket).
