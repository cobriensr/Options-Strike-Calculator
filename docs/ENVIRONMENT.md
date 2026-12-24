# Environment Variables

The variables the app needs, and where each comes from. Pull the Vercel ones with `vercel env pull .env.local`; the `DATABASE_URL` it writes is the production database.

A new variable goes in the code that reads it, `api/_lib/env.ts`, this table and `.env.example`, all in one commit.

| Variable                                                 | Source                                                      |
| -------------------------------------------------------- | ----------------------------------------------------------- |
| `DATABASE_URL`                                           | Neon Postgres (Vercel Marketplace)                          |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN`                   | Upstash Redis (Vercel Marketplace)                          |
| `SCHWAB_CLIENT_ID`, `SCHWAB_CLIENT_SECRET`               | Schwab developer portal                                     |
| `OWNER_SCHWAB_ACCOUNT_SHA256`                            | sha256 of owner's Schwab acct number                        |
| `OWNER_SECRET`                                           | Owner session cookie value                                  |
| `APP_URL`                                                | Public origin (OAuth redirect URI)                          |
| `ANTHROPIC_API_KEY`                                      | Anthropic                                                   |
| `OPENAI_API_KEY`                                         | OpenAI                                                      |
| `SENTRY_DSN`, `SENTRY_AUTH_TOKEN`                        | Sentry                                                      |
| `CRON_SECRET`                                            | Vercel (cron job auth)                                      |
| `UW_API_KEY`                                             | Unusual Whales                                              |
| `GEXBOT_API_KEY`                                         | GEXBot (Orderflow tier key; Periscope + GEXBot crons)       |
| `TASTYTRADE_CLIENT_SECRET`                               | tastytrade OAuth (local probe script only)                  |
| `TASTYTRADE_REFRESH_TOKEN`                               | tastytrade OAuth (local probe script only)                  |
| `TASTYTRADE_CLIENT_ID`                                   | tastytrade OAuth client id (opt.; local probe script only)  |
| `GUEST_ACCESS_KEYS`                                      | Comma-separated guest keys (opt.)                           |
| `AXIOM_API_KEY`                                          | Axiom (opt.; cron-run events)                               |
| `AXIOM_DATASET`                                          | Axiom dataset name (opt.)                                   |
| `UW_PER_MINUTE_CAP`                                      | UW limiter override (opt., def 2000)                        |
| `SIDECAR_URL`                                            | Railway sidecar (archive queries)                           |
| `SIDECAR_TAKEIT_URL`, `SIDECAR_TAKEIT_SECRET`            | SHAP + /archive/* bearer (= `TAKEIT_SIDECAR_SHARED_SECRET`) |
| `INTERNAL_NOTIFY_SECRET`                                 | uw-stream → `/api/push/notify` (also on Railway)            |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Web Push (opt.)                                             |
| `VITE_VAPID_PUBLIC_KEY`, `VITE_SENTRY_DSN`               | Frontend build-time (opt.)                                  |
| `SENTRY_ORG`, `SENTRY_PROJECT`                           | Source-map upload at build (opt.)                           |
| `FRED_API_KEY`, `FINNHUB_API_KEY`                        | Event calendar (opt.)                                       |
| `FMP_API_KEY`                                            | Stocks view (Vercel; Railway `nightly` from Phase 2)        |
| `SEC_USER_AGENT`                                         | SEC User-Agent: name+email (Vercel; `nightly` from Phase 2) |
| `DAY_ANALOG_BACKEND`                                     | Analog-day backend (opt.; `features`, else text embeddings) |
| `LOG_LEVEL`                                              | pino log level (opt.)                                       |
| `WS_CHANNELS`, `VERCEL_NOTIFY_URL`                       | uw-stream (Railway only)                                    |
| `INTERNAL_METRICS_TOKEN`                                 | uw-stream `/metrics` header token (Railway only)            |
| `R2_ACCOUNT_ID`                                          | Cloudflare R2 account ID; no code reads it                  |
| `R2_ACCESS_KEY_ID`                                       | R2 (Vercel; Railway nightly, uw-stream; local tape scripts) |
| `R2_SECRET_ACCESS_KEY`                                   | R2 (Vercel; Railway nightly, uw-stream; local tape scripts) |
| `R2_ENDPOINT_URL`                                        | R2 (Vercel; Railway nightly, uw-stream; local tape scripts) |
| `R2_BUCKET_FULLTAPE`                                     | R2 (Vercel; Railway nightly, uw-stream; local tape scripts) |
| `BLOB_READ_WRITE_TOKEN`                                  | Vercel Blob (also on Railway)                               |
| `ARCHIVE_MANIFEST_URL`                                   | Archive manifest (Railway only)                             |
| `ARCHIVE_SEED_TOKEN`                                     | Gates seed POST (Railway only)                              |
| `ARCHIVE_ROOT`                                           | Volume path; default /data/archive                          |
| `RAILWAY_RUN_UID`                                        | `0` on Railway for volume write                             |
| `RESEARCH_LEDGER_PARENT_RUN`, `RESEARCH_LEDGER_CHILD_SUMMARY` | Internal: set only by nightly's report step for its child; never set by hand |

The `ARCHIVE_*` and `BLOB_READ_WRITE_TOKEN` vars wire up the frozen
historical archive (Parquet queried by DuckDB, originally built from
Databento and no longer updated) on the Railway sidecar's `/data` volume.
`POST /admin/seed-archive` is a one-shot, SHA-resumable pull from Blob —
see `docs/superpowers/specs/archive-volume-seed-2026-04-18.md`.

Each Railway service's README lists its own variables: [sidecar](../sidecar/README.md), [uw-stream](../uw-stream/README.md), [nightly](../nightly/README.md).
