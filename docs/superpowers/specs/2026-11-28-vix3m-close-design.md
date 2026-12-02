# Store the daily VIX3M close in `outcomes`

**Date:** 2026-11-28.

**Status:**
- The owner approved it 2026-11-28 12:41 CT ("yes you can add the VIX3M sentry warning and the vix3m_close column").
- Background: `docs/tmp/vix3m-storage-survey-2026-11-28.md` (option A) and `docs/tmp/prompt-check-backwardation-2026-11-28.md`.
- The live-read Sentry warning (`vix-term-structure.ts`) ships separately, on `fix/analyze-backwardation`.
- Review round 1 returned "revise", and this is the revised doc. Round 2 is pending. Owner points are listed under Open.

## Goal

Record each session's VIX3M close beside its VIX close, so that:
1. the prior-close VIX/VIX3M ratio can be rebuilt and backtested. That's the "Prior close" and "Shift" lines. The band rules themselves act on the *live* ratio (`analyze-prompts.ts` ~:811-813), which daily closes can't show, so this backtests the prior-close band and doesn't audit what the rules saw;
2. a missing Schwab `$VIX3M` quote shows up as a NULL on a trading day.

## Why

- Nothing stores VIX3M, the ratio, the band or the shift today. `api/_lib/vix-term-structure.ts` reads it live from Schwab `/quotes` and drops it.
- The 2026-11-28 backwardation study had to use Cboe's public CSVs.
- Whether Schwab serves `$VIX3M` was never confirmed, though the evidence leans "works" at about 70%. A daily stored value, plus a separate query, settles it.

## Approaches

1. **A `vix3m_close` column on `outcomes`, written by `fetch-outcomes` from its own `$VIX3M` quote call, and backfilled from Cboe (chosen).** No new cron.
2. **Store the exact live reading on each analysis.** It can't be backfilled, and Analyze hasn't been run since July. Deferred.
3. **A 5-minute intraday series.** Skipped for now.

## Design

### Phase 1: the migration (≤ 3 files)

- **#215, in `api/_lib/db-migrations.ts`:**
  - `SET LOCAL lock_timeout = '5s'`;
  - `ALTER TABLE outcomes ADD COLUMN IF NOT EXISTS vix3m_close DECIMAL(6,2)`. That's `vix_close`'s type, nullable, with no default. Cboe's closes are exact at 2 decimals, range 11.85–72.98.
- **`api/__tests__/db.test.ts`:** follow the CLAUDE.md "DB Migrations" checklist.
  - `SET LOCAL` counts as a statement, so `mockSql` goes up by 3 and `mockSql.transaction` by 1.
  - Add the applied id, the output line and the breakdown comments.
- **Before applying in production,** check `schema_migrations`: the top must be 214, with no other session's migration pending. The owner's 12:41 CT approval is #215's OK. #215 is free in every worktree (checked by review round 1).

### Phase 2: the writer (5 files)

`api/cron/fetch-outcomes.ts`, `api/__tests__/fetch-outcomes.test.ts`, `api/_lib/db-analyses.ts` and `api/__tests__/outcomes-fill-only-pglite.test.ts`.
- `db.test.ts` isn't needed. Its ~:557-600 only count calls.
- `fetch-outcomes.test.ts` ~:221 and ~:280 assert two `schwabFetch` calls; those become three.

**A separate quote call, in parallel.** Beside the existing `/quotes?symbols=$VIX,$VIX1D&fields=quote` call (~:170), which stays unchanged, make a second best-effort call, `/quotes?symbols=$VIX3M&fields=quote`. Run the two together with `Promise.all`, not one after the other.
- **Why separate:** how Schwab answers an unsupported symbol is unverified (a 200 with `errors`, or a 400 for the whole request). Sharing the call could null `vix_close` and `vix1d_close` every day.
- **Why parallel:** `schwabFetch` can take about 94 s per call in the worst case (30 s timeout × 3 attempts plus backoff). Run serially, a hung `$VIX3M` call could push the run past the function limit and lose the SPX, VIX and VIX1D values too.
- **The value:** `vix3mClose = data['$VIX3M']?.quote?.lastPrice`. It must be finite and > 0, **and** the quote's trade or quote time must fall on today's ET date, or it's null. That rejects a stale prior-session price. The builder confirms the time field's name from the existing Schwab quote types.

**The upsert** (`db-analyses.ts` ~:91-150):
- add `vix3m_close` to the insert;
- on conflict, `vix3m_close = COALESCE(EXCLUDED.vix3m_close, outcomes.vix3m_close)`, so a later run that misses the quote never nulls a stored value.
- **Leave `vix_close` and `vix1d_close` as they are** (`= EXCLUDED.…`). `outcomes-fill-only-pglite.test.ts` (~:230-246) pins their overwrite behaviour.
- In CDT both cron slots (16:25 and 17:25 ET) fall inside the 16:15–17:30 ET window, so a second run can re-save the row.

**Reporting:**
- **The `$VIX3M` call fails, or returns no usable close:** save the row. Then, **only if the saved row's `vix3m_close` is still NULL** (use `RETURNING vix3m_close` on the upsert; under COALESCE an earlier run's value may have survived):
  - `Sentry.captureMessage('fetch-outcomes: no $VIX3M close', 'warning')`, fingerprint `['fetch-outcomes-vix3m-missing']`. As extra, send the HTTP status, the `errors` payload, the response's top-level keys and the quote's time field, so a moved key or a stale quote can be diagnosed;
  - report the run `'partial'` with reason `vix3m_missing`.
- **A known limit:** a `?force=true` run during the day stores an intraday `$VIX3M`. If the 15:25 CT run's `$VIX3M` call then fails, COALESCE keeps the intraday value as the "close". It's rare, so it's accepted, and the live-acceptance check would show it.

  `partial` maps to an ok check-in and never pages. That's deliberate: the NULL in the table is the signal, and the warning is a record you can search. No alert rule changes, because those need their own owner OK.
- **The VIX/VIX1D call fails:** unchanged from today (a log warning, VIX and VIX1D null, status 'success'). This spec doesn't change that path. If both calls fail, the `$VIX3M` branch above still applies.

**The fill-only / backfill path** (`?backfill=true`, `insertOutcomeIfMissing`, which fetches `$VIX` daily bars at ~:459-461) leaves `vix3m_close` null. No `$VIX3M` daily-bar call, which is unverified. Phase 3 fills history.

**Tests:**
- **Fetch-outcomes:**
  - two quote calls, the second for `$VIX3M` only;
  - `$VIX3M` present → written;
  - `$VIX3M` absent from a 200, with `errors: { invalidSymbols: ['$VIX3M'] }` → null, warning, partial, and VIX and VIX1D still saved;
  - the `$VIX3M` call rejects or 400s → the same;
  - a zero, negative or NaN `lastPrice` → null.
- **Pglite** (`outcomes-fill-only-pglite.test.ts` adds #215's ALTER itself, because its table comes from `initDb()` alone):
  - a re-save with a null `vix3m_close` keeps the stored value;
  - `vix_close` and `vix1d_close` still overwrite as before;
  - a DB reject is surfaced (R4).

### Phase 3a: the backfill library (4 files)

`scripts/_lib/vix3m-backfill.ts`, its unit test, its pglite test and their `tsconfig.scripts.json` entries. `tsconfig.scripts.json` lists files by name.

**The source:**
- `https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX3M_History.csv`, which 307-redirects to `cdn-api.cboe.com`. Node's `fetch` follows it, so don't set `redirect`.
- `…/VIX_History.csv`, for the alignment check.
- Columns are `DATE,OPEN,HIGH,LOW,CLOSE`, dates are MM/DD/YYYY, and values have 6 decimals.
- Parse with the existing `parseCboeCsv` (`api/cron/refresh-vix1d.ts` ~:53), or factor it out if it isn't exported.
- Tests stub the network with `vi.stubGlobal('fetch', …)`, or put the download in its own module and `vi.mock` it. Don't add a `fetchImpl` parameter (R3). No test touches the network.

**Join and gates, per `outcomes` date:**
- Join on the VIX3M file's dates. The VIX file has 34 extra holiday dates since 2022, 2026-11-26 among them.
- No Cboe VIX3M row → skip and list.
- `outcomes.vix_close` is NULL → skip and list as "no VIX to check".
- `|Cboe VIX close − outcomes.vix_close| > 0.01` → skip and list as a mismatch. On 2026-11-28 the extract matched on every date.
- A stored `vix3m_close` that differs from Cboe by more than 0.01 → list it; don't change it.

**The cut-off:** the script takes a required `--through YYYY-MM-DD`, and only fills dates on or before it.
- **Run order removes the ambiguity:** Phase 3 runs after #215 is applied and **before Phase 2 deploys**, on the same evening and after that day's 15:25 CT outcomes run. `--through` is then the newest `outcomes` date, and no live `vix3m_close` exists yet.
- Every date after that is written by the live Phase 2 writer, so a NULL plus that date's `fetch-outcomes-vix3m-missing` warning is real evidence.
- **Guard:** the script refuses to apply when any row on or before `--through` already has a non-null `vix3m_close` that it didn't plan, so it never fills over or past live writes.
- **The signal is a NULL *plus* the warning.** A row inserted by `?backfill=true` (`insertOutcomeIfMissing`, the usual repair after a Schwab logout) is NULL by design with no warning, so a NULL alone means nothing.

**The write:** a guarded `unnest` UPDATE, `SET vix3m_close = v WHERE date = d AND vix3m_close IS NULL`.

**Safety:**
- dry run → plan file;
- `--apply --plan F` re-plans and refuses on a mismatch;
- the undo file sets the written dates back to NULL. Every written row went from NULL to a value, so no backup is needed; record that in the plan;
- the `db-host.ts` no-echo rule.

### Phase 3b: the backfill CLI (3 files)

`scripts/backfill-vix3m-close.ts`, `scripts/_lib/vix3m-backfill-cli.test.ts` (vitest collects only `scripts/_lib/**`) and their `tsconfig.scripts.json` entries.

**The production run** (main session):
- **Hand-check 2 rows against the Cboe file:**
  - 2026-11-24 → VIX3M 25.47, where the alignment gate's Cboe VIX is 26.36;
  - 2026-11-25 → VIX3M 26.29, where Cboe VIX is 28.29.

  A plan that shows 11-25 → 25.47 is shifted one session early, so stop.
- Apply one date, then `--all --through <the rule below>`.
- Report the counts.

**Live acceptance, after the first live week of Phase 2:** the script's read-only `--verify-from <first live date>` mode compares the live `vix3m_close` values with Cboe to within 0.01 and lists every mismatch. A run of mismatches means Schwab's `lastPrice` lags a session.

## Not in scope

- Switching `vix-term-structure.ts`'s prior-close read to the stored column.
- Storing the live ratio on analyses.
- A source or provenance column. The `--through` cut-off is the boundary instead.

## Data dependencies

- Migration #215.
- No new env var.
- A public HTTPS download from Cboe, used by the local script only.
- Schwab and Cboe index closes may be stored. The data-licensing rule restricts UW and GEXBot only. Every `outcomes` reader names its columns, so no endpoint starts serving the new one.

## Push and order

1. Push Phase 1, then apply #215 in production.
2. Build Phases 3a and 3b, which are local scripts that may run from the unpushed branch once gated and reviewed. **Run the backfill** after that day's 15:25 CT outcomes run, with `--through` = the newest `outcomes` date.
3. **The same evening, push Phase 2.** Its first live write is the next trading day.

Steps 2 and 3 happen on the same evening, so no trading day falls between the backfill's cut-off and the first live write.

Phases 1–2 touch `api/` only, so they deploy to Vercel, with no Railway or nightly watch path.

**As built (2026-12-02):** the backfill script differs from the text above in three ways. The push order is unchanged.
- **"Already set" is provenance, not a match with Cboe.** A stored close counts as already set only when its (date, value) pair is in this tool's own undo file for the same database. So every run of one backfill must pass the same `--backup-dir`. A close that matches Cboe but is in no undo file is a live write: the dry run lists it and the apply refuses.
- **More refusals.** The dry run and the apply refuse a `--through` later than the newest `outcomes` date, and a `--through` that either Cboe file hasn't posted yet. A file that lacks the date but has a later one has a hole there (a holiday, or a real gap), which stays an ordinary skip of that date.
- **Run it after Cboe posts both files**, not just after the 15:25 CT outcomes run. VIX3M posts about 16:30 CT, and the VIX file can be much later (20:11 CT on 2026-12-01). This supersedes "after that day's 15:25 CT outcomes run" in the Phase 3 cut-off and in step 2 above.

## Open

**Owner decisions, 2026-12-01 22:45 CT:**
1. Pre-commit to the Cboe fallback (a). It's built only if the first live week stores NULLs.
2. The 12:41 CT approval covers Phase 3's production backfill. Hand-check first, then one date.

**The questions as they were asked:**
1. **If Schwab doesn't serve `$VIX3M`** (about 30%), every trading day from Phase 2 on stores NULL and sends one grouped warning. The forward column then stays empty, which defeats goal 1. Options:
   - **(a) Pre-commit to a fallback:** if the first live week stores NULLs, add a Cboe-fed writer. `refresh-vix1d` already downloads Cboe CSVs; it would fill `vix3m_close` from `VIX3M_History.csv` after Cboe posts the day. This is the default pick, and it's built only if needed.
     - The Cboe values would then be indistinguishable from Schwab's. So the fallback records its start date in this spec, or adds a small source column. That's decided when it's built.
     - A cheaper early signal: the `vix-term-structure.ts` Sentry warning (shipping on `fix/analyze-backwardation`) fires on the first market-hours poll if Schwab lacks `$VIX3M`.
   - **(b) Accept the gap.**
2. **The backfill write:** confirm that the 12:41 CT approval also covers Phase 3's production backfill. That's about 212 rows, NULL → Cboe value, with a hand-check and one date first.

**For the builder:** none. The Cboe URLs and columns and the fill-only path are settled above.

## Review history

**Round 2 ("revise"; the last review allowed) fixed:**
- the hand-check values, which were shifted a session early; that was the blocker;
- the backfill now runs before Phase 2 deploys, with a guard against filling over live writes, instead of a fixed `--through` date;
- live acceptance against Cboe, plus a same-day quote-time check;
- the two quote calls run in parallel;
- warn and report partial only when the row ends NULL;
- the intraday `?force` limit is recorded;
- the NULL-plus-warning signal is defined;
- `db.test.ts` dropped from Phase 2, and the call-count tests updated;
- Goal 1's wording;
- the fallback's provenance note.

**Round 1 ("revise") fixed:**
- COALESCE only on `vix3m_close`, which was the blocker; `vix_close` has no COALESCE;
- the Phase 2 file list now includes the pglite test;
- a separate `$VIX3M` call, so it can't null VIX/VIX1D, with the partial/warning semantics stated;
- the `--through` cut-off protects live-NULL evidence;
- Phase 3 is split for the file cap;
- NULL `vix_close` is skipped;
- the R3-safe fetch stub and `parseCboeCsv`;
- the Cboe URLs and columns are settled;
- the warning is a record, and the NULL is the signal.
