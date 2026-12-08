# Index Candles on Schwab's Bars: Live Switch and Nightly Settle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Store Schwab's own 1-minute `$SPX`/`$NDX` bars in `index_candles_1m` a few seconds after each minute closes, with a guarded ETF fallback, a revision log and a nightly settle (spec Phases 1–4).

**Architecture:** Pure rule modules in `api/_lib` (session windowing, closed-bar and trust rules, fallback ratio, write decisions, settle planning) are tested by tables. Two thin cron handlers do the I/O: the rewritten `fetch-spx-candles-1m` and the new `settle-index-candles`. Every write goes through `bulkUpsert` with a revision log and, where the spec asks, a fence on `source`.

**Status (as built / released):** All 13 tasks are done. Each had a task review, then there was a final whole-branch review and one fix wave.
- Tasks 1–2 and #216 went live on 2026-12-07.
- Tasks 3–13 and the fix wave were pushed on 2026-12-08 at 15:07 CT (`f399e90f5..28899052f`).
- Release step 4 is done: Sentry rule 6474579.
- Release step 6 (connecting the settle monitor to 6262822) waits for the settle's first check-in.
- Release step 7 runs after the 2026-12-09 session.

**Tech Stack:** TypeScript on Vercel Functions (Node 24, Fluid Compute), Neon Postgres via `@neondatabase/serverless`, Upstash Redis, Sentry, Vitest (pglite for SQL behavior).

**Spec:** `docs/superpowers/specs/2026-12-05-index-candles-schwab-design.md` (approved 2026-12-07). This plan covers its Phases 1–4 and decisions 6 and 9. The closed-bar rule and §7's remaining fixes (Phases 5–6) and the history tools and runbooks (Phases 7–8) get their own plans.

**Rulings this plan makes** (the spec leaves them open or the plan review changed them):
- The settle's floor is read from the revision log, not a hand-set constant (Task 12).
- `bulkUpsert` gets a `conflictWhere` fence, since the spec's fenced writes need one (Task 3).
- `get_spx_candles` moves here from the spec's Phase 6 (Task 13).
- `maxDuration` is 120, not the spec's 60, and every upstream call has a deadline taken from a 30 s budget. A 30 s Schwab timeout with retries would otherwise outlast a 60 s function and lose both symbols' bars in the very outage the fallback is for (plan review finding 1).
- In the live cron, a Schwab failure outside a lapse is counted in Axiom and logged, not filed in Sentry: it runs every minute, and the fallback-streak alert and the monitor catch a persistent failure. A rejected write or an unexpected throw is still captured. The once-a-day settle captures its Schwab failures as the internals settle does.
- The live cron skips its runs before the first regular minute has closed (Task 10).

## Global Constraints

- Work in the worktree `.worktrees/index-candles-schwab` (branch `fix/index-candles-schwab`, based on origin/main 6f4a83afc). Line numbers below are from that commit.
- Regular-session minutes only: 09:30 ET to the last minute before the close (`sessionWindowIso`, half days end 13:00 ET). New code writes no `pr` or `po` rows and leaves `spx_schwab_price` / `ndx_schwab_price` NULL.
- `source` values: `'schwab'`, `'etf_live'`, `'etf_fit'`; NULL means written before migration #216.
- Revision-log writers: `'fetch-spx-candles-1m'`, `'settle-index-candles'`, `'seed'`.
- Stored symbols `'SPX'`/`'NDX'`; Schwab symbols `'$SPX'`/`'$NDX'`; ETFs `'SPY'`/`'QQQ'`.
- Constants (spec Thresholds): `REWRITE_MINUTES = 10`; flat-run distrust at 3 consecutive flat bars at one price while the ETF moved; fallback reference = median of `close ÷ ETF close` over the last 30 trusted `schwab` minutes, at least 5; quote ratio only when the index `tradeTime` is within 30 s of the run and the run is before the close; `BOUNDARY_WAIT_CAP_MS = 20_000`, `BOUNDARY_MARGIN_MS = 2_000`, jitter 0–3 s; `maxDuration` 120 for `fetch-spx-candles-1m`, and its upstream calls (Schwab and UW) end by `LIVE_UPSTREAM_BUDGET_MS = 30_000` after the wait, each call at most `UPSTREAM_CALL_MAX_MS = 10_000`; settle at `10 21 * * 1-5`; alert marker `index-candles:alert:{kind}:{symbol}:{date}`, `SET NX` on `limiterRedis`, expiry 172800 s for the live kinds and 864000 s for the settle kinds.
- An ETF volume that is NULL (`etf_candles_1m.volume` is nullable) or missing means "no ETF volume": the stored row's volume is kept, else 0.
- Owner alerts are `Sentry.captureMessage(..., { level: 'error', tags: { cron, component: 'index_candles', kind, symbol } })`, sent once per symbol, kind and session. The owner creates the matching every-event Sentry rule at release (Release steps).
- No new env vars. No new Axiom top-level keys: per-run detail rides in `reportCronRun`'s `meta`.
- No test touches a real database or host: `vi.mock`, or pglite through `api/__tests__/pglite-migrations.ts` `applyMigration`.
- `src/` files imported by `api/` keep explicit `.js` extensions on relative imports.
- Every task ends green on `npm run review` (run from PowerShell at `F:\`), then commits by explicit path with the `commit` skill's format. Nothing is pushed by an implementer.

## Review Focus

1. **A half day** (close 13:00 ET, 210 minutes): the 12:59 bar is released after 13:00, the settle counts 210 minutes, and nothing after 12:59 is written. Tests: Task 5 (`closedSchwabBars` half day), Task 11 (`planSettleSession` half day).
2. **The run's ET date at 21:10 UTC in both DST regimes** (16:10 ET in EST, 17:10 ET in EDT): the fill pass takes the same ET date, and the 5 prior sessions skip holidays. Test: Task 12 (`settle sessions in EST and EDT`).
3. **A messy Schwab answer:** bars from the day before, after-close bars, a repeated timestamp, out-of-order bars, an all-zero bar. Tests: Task 4 (`sessionBars`), Task 5 (`closedSchwabBars` drops all-zero).
4. **Redis down when an alert fires:** the alert is still sent. Test: Task 8 (`sends when the marker write throws`).
5. **A pre-switch row (`source` NULL) on the switch day or inside the settle window:** never rewritten by the live cron or the settle. Tests: Task 3 (pglite fence), Task 9 (`leaves a NULL-source row alone`), Task 11 (`never plans a NULL-source minute`).

## File Structure

| File | Responsibility | Task |
|---|---|---|
| `api/_lib/db-migrations.ts` | migration #216 | 1 |
| `api/cron/backup-tables.ts` | back up the new log | 2 |
| `api/_lib/bulk-upsert.ts` | `conflictWhere` fence option | 3 |
| `api/_lib/schwab-minute-bars.ts` (new) | Schwab `/pricehistory` minute helpers shared by internals and index candles | 4 |
| `api/_lib/market-internals-settle.ts` | uses and re-exports the shared helpers | 4 |
| `api/_lib/index-bar-rules.ts` (new) | symbols, row types, regular minutes, closed bars, trust, halt minutes | 5 |
| `api/_lib/spx-candles.ts` | `previousClose` from the prior session; UW fallback removed | 6 |
| `api/_lib/index-fallback-ratio.ts` (new) | reference ratio, quote ratio, fallback bar | 7 |
| `api/_lib/minute-boundary.ts` (new) | the boundary wait | 8 |
| `api/_lib/index-candle-alerts.ts` (new) | once-per-session owner alerts | 8 |
| `api/_lib/index-candles-live.ts` (new) | the live cron's per-symbol write decision | 9 |
| `api/cron/fetch-spx-candles-1m.ts` | the live cron (rewritten) | 10 |
| `api/_lib/index-candles-settle.ts` (new) | settle and fill planning | 11 |
| `api/cron/settle-index-candles.ts` (new) | the nightly settle cron | 12 |
| `api/_lib/db-claude-tools.ts`, `api/_lib/claude-tools.ts` | `get_spx_candles` returns `source` | 13 |

---

### Task 1: Migration #216, `source` and the revision log

**Files:**
- Modify: `api/_lib/db-migrations.ts` (append after #215 at `:6285-6293`)
- Modify: `api/__tests__/db.test.ts` (`:883`, `:1116-1117`, `:1121`, `:1126-1128`)
- Create: `api/__tests__/index-candles-216-pglite.test.ts`

**Interfaces:**
- Produces: column `index_candles_1m.source TEXT NULL CHECK (source IN ('schwab','etf_live','etf_fit'))`; table `index_candles_1m_revisions (id BIGSERIAL PRIMARY KEY, symbol TEXT NOT NULL, date DATE NOT NULL, timestamp TIMESTAMPTZ NOT NULL, open NUMERIC NOT NULL, high NUMERIC NOT NULL, low NUMERIC NOT NULL, close NUMERIC NOT NULL, volume BIGINT NOT NULL, market_time TEXT NOT NULL, source TEXT, seen_at TIMESTAMPTZ NOT NULL DEFAULT now(), writer TEXT NOT NULL, is_first BOOLEAN NOT NULL)`; index `idx_index_candles_1m_revisions_asof ON (symbol, timestamp, seen_at)`. The log's data columns are exactly the writers' columns (Task 5 `INDEX_ROW_COLUMNS`); the anchor columns are not logged because new writers never write them.

- [ ] **Step 1: Write the failing pglite test** `index-candles-216-pglite.test.ts`: apply #52, #54, #112, #113, #114, #123, insert two `r` rows and one `pr` row, apply #216.
  - `it('adds a nullable source column that rejects unknown values')`: insert with `source = 'schwab'` succeeds, `source = NULL` succeeds, `source = 'bogus'` throws a check violation.
  - `it('seeds the log from regular rows only')`: the log holds 2 rows, `writer = 'seed'`, `is_first = true`, `seen_at` equal to each row's `created_at`, `source` NULL; the `pr` row is absent.
  - `it('adds nothing when the migration runs again')`: apply #216 a second time; the log still holds 2 rows.
- [ ] **Step 2: Run it:** `npx vitest run api/__tests__/index-candles-216-pglite.test.ts`. Expected: FAIL (no migration 216).
- [ ] **Step 3: Add migration 216** as a `statements` migration of 5 statements, in this order: `SET LOCAL lock_timeout = '5s'`; `CREATE TABLE IF NOT EXISTS index_candles_1m_revisions (...)`; `CREATE INDEX IF NOT EXISTS idx_index_candles_1m_revisions_asof ...`; the seed `INSERT ... SELECT f.symbol, f.date, f.timestamp, f.open, f.high, f.low, f.close, f.volume, f.market_time, NULL, f.created_at, 'seed', true FROM index_candles_1m f WHERE f.market_time = 'r' AND NOT EXISTS (SELECT 1 FROM index_candles_1m_revisions r WHERE r.symbol = f.symbol AND r.date = f.date AND r.timestamp = f.timestamp)`, copying #206's shape (`:5787-5832`); and last `ALTER TABLE index_candles_1m ADD COLUMN IF NOT EXISTS source TEXT CHECK (...)`. The `ALTER` takes an exclusive lock and checks every row, so it comes last to hold that lock for the shortest time; the seed writes NULL for `source` because the column doesn't exist yet. Description, verbatim:

  `Add index_candles_1m.source (schwab, etf_live or etf_fit; NULL on rows written before it) and index_candles_1m_revisions, the append-only log of every value a regular-session index bar is written with (spec docs/superpowers/specs/2026-12-05-index-candles-schwab-design.md, section 1). The live cron and the nightly settle write through bulkUpsert's revisionLog, so a replay can read what a reader saw at any time. Seeded from the current regular-session rows: seen_at = created_at, writer = 'seed', is_first = true, guarded by NOT EXISTS on (symbol, date, timestamp) so a re-run adds nothing. Index (symbol, timestamp, seen_at) serves the as-of query.`
- [ ] **Step 4: Update `db.test.ts`:** add `{ id: 216 },` after `:883`; add `'#216: <the description above>'` before `]);` at `:1117`; `mockSql` total 786 → **792** and its breakdown at `:1121` gains `+ 6 (#216: SET LOCAL lock_timeout+CREATE TABLE+CREATE INDEX+seed INSERT+ALTER ADD COLUMN+INSERT)` with the sum `= 792`; `mockSql.transaction` total 202 → **203** and the comment at `:1127` reads `#15-216`.
- [ ] **Step 5: Run:** `npx vitest run api/__tests__/index-candles-216-pglite.test.ts api/__tests__/db.test.ts`. Expected: PASS.
- [ ] **Step 6: Gate and commit:** `npm run review`, then commit the three files: `feat(db): Add index_candles_1m.source and its seeded revision log (#216)`.

### Task 2: Back up the revision log

**Files:**
- Modify: `api/cron/backup-tables.ts:34-50`
- Modify: `api/__tests__/backup-tables.test.ts`

**Interfaces:**
- Consumes: the table `index_candles_1m_revisions` (Task 1).

- [ ] **Step 1: Update the test first.** Insert `'index_candles_1m_revisions'` into `TABLE_ORDER` at index 3, right after the three existing logs, so `FIRST_TABLE` stays `flow_data_revisions`. The pin at `:273-283` becomes `order.slice(0, 4)` sorted, equal to the four log names, and its title says four. Add a `toHaveBeenCalledWith` check for the new log beside `:359-362`. Raise every hard-coded table count by one (16 → 17, 15 → 16, `50_016` → `50_017`, `mockSql` 17 → 18; the list is in the recon: `:304, :314, :322, :327, :353-355, :404-405, :419-420, :448, :487-491, :580, :684-686, :720-722, :745-746, :784-786, :1038, :1055, :1081, :1351`). Re-check the time-budget case at `:510`/`:525` by hand.
- [ ] **Step 2: Run:** `npx vitest run api/__tests__/backup-tables.test.ts`. Expected: FAIL on the pinned order.
- [ ] **Step 3: Add `'index_candles_1m_revisions'` to `TABLES`** at index 3, with a comment in the style of `:40-47` (the only copy of the values a bar was written with; `id` first, so `ORDER BY 1` pages stably). Update `:34-38` from "three revision tables" to four.
- [ ] **Step 4: Run** the same test. Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(backup): Back up index_candles_1m_revisions with the other revision logs`.

### Task 3: A fence for `bulkUpsert`

**Files:**
- Modify: `api/_lib/bulk-upsert.ts` (options `:45-83`, `buildChunkQuery` `:174-214`, validation `:292-340`)
- Modify: `api/__tests__/bulk-upsert.test.ts`
- Create: `api/__tests__/bulk-upsert-fence-pglite.test.ts`

**Interfaces:**
- Produces: `BulkUpsertOptions.conflictWhere?: string`, a trusted constant SQL boolean over the target table's columns, written table-qualified (for example `index_candles_1m.source = 'etf_live'`). A conflicting row is updated only when it also meets it. With `revisionLog`, it is ANDed with the existing `IS DISTINCT FROM` guard; a fenced-out row is neither rewritten nor logged and counts as `unchanged`.

- [ ] **Step 1: Write failing tests.**
  - `bulk-upsert.test.ts`: `it('adds conflictWhere to the DO UPDATE as a WHERE')` (no log: SQL contains `DO UPDATE SET ... WHERE (index_candles_1m.source = 'etf_live')`); `it('ANDs conflictWhere with the revision guard')`; `it('rejects conflictWhere when conflictUpdateColumns is empty')` (throws, naming `conflictWhere`).
  - `bulk-upsert-fence-pglite.test.ts` (apply the `index_candles_1m` migrations and #216): with rows stored as `schwab`, `etf_live`, NULL and one missing, each stored row holding prices different from the new ones (so the revision guard alone could not explain an untouched row), upsert four `schwab` rows with `conflictWhere: "index_candles_1m.source = 'etf_live'"` and `revisionLog: { table: 'index_candles_1m_revisions', writer: 'test' }`. Assert: the missing row is inserted (`inserted = 1`), the `etf_live` row is rewritten (`updated = 1`), the `schwab` and NULL rows are untouched (`unchanged = 2`), and the log holds exactly 2 new rows. A second case with `conflictWhere: 'index_candles_1m.source IS NOT NULL'` leaves the NULL row untouched and rewrites the others.
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement `conflictWhere`** in the options type (doc it beside `conflictUpdateColumns`), the chunk query and the validation. It is an SQL expression, so it is not identifier-checked; the doc says it must be a constant written in the caller, never built from input.
- [ ] **Step 4: Run** both files. Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(api): Add a conflictWhere fence to bulkUpsert`.

### Task 4: Shared Schwab minute-bar helpers

**Files:**
- Create: `api/_lib/schwab-minute-bars.ts`
- Modify: `api/_lib/market-internals-settle.ts` (move `:108`, `:115`, `:134-150`, `:251-340`; refactor `planSymbol` `:346-427`)
- Create: `api/__tests__/schwab-minute-bars.test.ts`

**Interfaces:**
- Produces (moved, symbol-agnostic): `SettleCandle`, `SettleFailure`, `SettleFailureKind`, `FETCH_MARGIN_MS`, `sessionSpan` (`:235-248`, which `fetchWindow` and `readStoredBars` use; exported from the new module), `fetchWindow(sessions: readonly string[]): { startMs: number; endMs: number }`, `pricehistoryPath(symbol: string, startMs: number, endMs: number): string`, `parsePriceHistory(body: unknown): { candles: SettleCandle[]; malformed: number }`.
- Produces (new): `sessionBars(candles: readonly SettleCandle[], sessions: readonly string[]): { bySession: Map<string, SettleCandle[]>; outOfSession: number; duplicates: number }`. Each requested session gets its regular-window bars (`sessionWindowIso`, close exclusive), one per minute (a repeated timestamp keeps the later and counts a duplicate), sorted ascending; every other bar counts as `outOfSession`. All-zero bars are kept here; callers decide.
- `market-internals-settle.ts` re-exports every moved name, and `planSymbol` uses `sessionBars`. Its behavior and its existing tests do not change. The index planners judge completeness themselves, so no switch is added to `planSymbol` (Ruling: the spec's "shared helper takes a switch" is met by sharing the windowing and leaving the write decision to each caller).

- [ ] **Step 1: Write the failing test** `schwab-minute-bars.test.ts`:
  - `it('keeps 09:30-15:59 ET bars of each requested session')`: 2 sessions, bars at 09:29, 09:30, 15:59, 16:00 ET each → 2 kept per session, 4 out of session.
  - `it('ends a half day at 12:59 ET')` (2026-11-27).
  - `it('drops bars of days not requested')`.
  - `it('keeps the later of two bars with one timestamp and counts the duplicate')`.
  - `it('sorts bars that arrive out of order')`.
  - `it('builds a pricehistory path for an index symbol')`: `pricehistoryPath('$SPX', a, b)` contains `symbol=%24SPX`, `frequencyType=minute`, `needExtendedHoursData=false`.
- [ ] **Step 2: Run:** `npx vitest run api/__tests__/schwab-minute-bars.test.ts`. Expected: FAIL.
- [ ] **Step 3: Move the helpers, add `sessionBars`, refactor `planSymbol`.**
- [ ] **Step 4: Run** the new test plus `api/__tests__/market-internals-settle.test.ts`, `market-internals-settle-pglite.test.ts`, `fetch-market-internals.test.ts`, `fetch-market-internals-pglite.test.ts`, `fetch-market-internals-redaction.test.ts`. Expected: all PASS, the internals tests unchanged.
- [ ] **Step 5: Gate and commit:** `refactor(api): Share the Schwab minute-bar helpers between market internals and index candles`.

### Task 5: Index bar rules

**Files:**
- Create: `api/_lib/index-bar-rules.ts`
- Create: `api/__tests__/index-bar-rules.test.ts`

**Interfaces:**
- Consumes: `SettleCandle`, `sessionBars` (Task 4); `sessionWindowIso` (`api/_lib/closed-buckets.ts:387`).
- Produces:
  - `type StoredSymbol = 'SPX' | 'NDX'`; `type BarSource = 'schwab' | 'etf_live' | 'etf_fit'`.
  - `INDEX_SYMBOLS: readonly { stored: StoredSymbol; schwab: '$SPX' | '$NDX'; etf: 'SPY' | 'QQQ' }[]` (SPX first).
  - `interface EtfBar { ts: number; open: number; high: number; low: number; close: number; volume: number | null }` (ts = bar start, epoch ms; NULL volume = no ETF volume, Global Constraints).
  - `interface StoredBar { ts: number; open: number; high: number; low: number; close: number; volume: number; source: BarSource | null }`.
  - `interface IndexBarRow extends Record<string, unknown> { symbol: StoredSymbol; date: string; timestamp: string; open: number; high: number; low: number; close: number; volume: number; market_time: 'r'; source: BarSource }`.
  - `INDEX_ROW_COLUMNS = ['symbol','date','timestamp','open','high','low','close','volume','market_time','source'] as const`.
  - `regularMinutes(day: string): number[]`: every regular minute start, open to close − 1 min.
  - `closedSchwabBars(bars: readonly SettleCandle[], day: string, nowMs: number): { bars: SettleCandle[]; heldBack: number | null }`: the day's regular bars (via `sessionBars`), all-zero bars dropped, starting before the minute `nowMs` is in; then, while `nowMs` is before the close, the newest kept bar is moved out to `heldBack` (its start, epoch ms) unless Schwab's answer holds a bar starting after it. `heldBack` is NULL otherwise.
  - `untrustedMinutes(bars: readonly SettleCandle[], etf: ReadonlyMap<number, EtfBar>): Set<number>`: see the algorithm below.
  - `haltMinutes(minutes: readonly number[], bars: ReadonlyMap<number, SettleCandle>, etf: ReadonlyMap<number, EtfBar>): number[]`: the given minutes with neither a Schwab nor an ETF bar.
  - `ohlcDiffers(a, b): boolean` over `open, high, low, close` (exact numeric compare after `Number()`).

  `untrustedMinutes` algorithm: walk the bars in time order and collect maximal runs of flat bars (`open = high = low = close`) at one price on consecutive minutes (each 60 000 ms after the last; a gap ends a run). For each run of 3 or more, look at the ETF bars at those minutes. The ETF moved if any present ETF bar has `high ≠ low`, or the present ETF bars' closes are not all equal. A run is untrusted, every minute of it, only when the ETF moved. No ETF bars at all, or all flat at one price, means a halt: trusted.

- [ ] **Step 1: Write the failing test** with these cases:
  - `regularMinutes`: a full day has 390, a half day 210, the first is 14:30Z in EST.
  - `closedSchwabBars`: `it('drops the bar of the minute the clock is in')`; `it('holds back the newest closed bar until a later bar is returned')`; `it('releases the newest bar when the answer holds the next minute')`; `it('releases the last minute once the clock is past the close')`; `it('ends a half day at 12:59 and releases it after 13:00')`; `it('drops an all-zero bar')`; `it('ignores bars before the open and after the close')`.
  - `untrustedMinutes`: `it('distrusts 3 flat bars at one price while the ETF moves')`; `it('trusts 2 flat bars')`; `it('trusts a flat run when the ETF is flat at one price (halt)')`; `it('trusts a flat run when the ETF has no bars (halt)')`; `it('does not join flat bars across a missing minute')`; `it('treats flat bars at two prices as two runs')`.
  - `haltMinutes`: `it('lists minutes missing from both Schwab and the ETF')`.
  - `ohlcDiffers`: equal numbers and numeric strings compare equal; any one field different is true.
- [ ] **Step 2: Run:** `npx vitest run api/__tests__/index-bar-rules.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `api/_lib/index-bar-rules.ts`.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(api): Add the index bar rules (closed bars, trust, halt minutes)`.

### Task 6: `previousClose` from the prior session; no UW fallback

The switch stops pre-market rows. This task lands with or before Task 10 (spec Phase 3a).

**Files:**
- Modify: `api/_lib/spx-candles.ts` (header `:1-36`, `UWCandle` `:45-56`, import `:41`, `fetchSPXCandles` `:263-361`, `fetchSPXCandlesLive` `:363-434`)
- Modify: `api/gex-target-history.ts:205-218`
- Modify: `api/_lib/analyze-context-fetchers.ts:498-532`
- Modify: `api/__tests__/spx-candles.test.ts`, `api/__tests__/gex-target-history.test.ts`, `api/__tests__/analyze-context-fetchers.test.ts`

**Interfaces:**
- Produces: `fetchSPXCandles(date?: string): Promise<{ candles: SPXCandle[]; previousClose: number | null }>`. `apiKey` and `spyToSpxRatio` are gone, with `fetchSPXCandlesLive`, `UWCandle` and the `uwFetch` import.
  - Candles: today's `market_time = 'r'` rows only.
  - `previousClose`: the close of the latest `r` SPX row before the ET midnight of `date` (`SELECT close FROM index_candles_1m WHERE symbol = 'SPX' AND market_time = 'r' AND timestamp < (${date}::date::timestamp AT TIME ZONE 'America/New_York') ORDER BY timestamp DESC LIMIT 1`), NULL when none.
  - A DB error: `logger.error`, `metrics.increment('spx_candles.db_error')`, `Sentry.captureException`, then `{ candles: [], previousClose: null }`.
- Callers: `gex-target-history.ts` calls `fetchSPXCandles(date)` and drops its `UW_API_KEY` read; `analyze-context-fetchers.ts` drops the `uwKey` gate and `candleRatio` and calls `fetchSPXCandles(analysisDate)` (backtests still return early at `:499-501`).

- [ ] **Step 1: Rewrite the tests first.** In `spx-candles.test.ts`, delete the `fetchSPXCandles (live fallback)` block and the two DB-first cases that fall back (`:211`, `:280`); replace `:177` and `:201` with:
  - `it('reads only regular rows for the date')` (the SQL has `market_time = 'r'`, not `'pr'`);
  - `it('takes previousClose from the prior session's last regular close')` (second query returns `[{ close: '7297.07' }]` → `7297.07`);
  - `it('returns previousClose null when no earlier regular row exists')`;
  - `it('returns empty candles and reports a DB error')` (no UW call, Sentry and the metric named);
  - keep `:255`, `:271`, `:302`, `:317` adapted to the new signature.
  - In `gex-target-history.test.ts` and `analyze-context-fetchers.test.ts`, update the mocked calls to the one-argument signature. The backtest case at `analyze-context-fetchers.test.ts:504` stays (no call in a backtest); add `it('reads the candles with no UW_API_KEY')`.
  - This task touches 6 files, one over the 5-file guide: the signature change and its two callers must land together.
- [ ] **Step 2: Run** the three test files. Expected: FAIL.
- [ ] **Step 3: Implement**, and rewrite the module header and JSDoc to say the bars are read from `index_candles_1m` only and `previousClose` is the prior session's last regular close.
- [ ] **Step 4: Run** the three files plus `api/__tests__/analyze-context.test.ts`. Expected: PASS.
- [ ] **Step 5: Gate and commit:** `fix(api): Take the previous close from the prior session and drop the SPY x10 candle fallback`.

### Task 7: Fallback ratio

**Files:**
- Create: `api/_lib/index-fallback-ratio.ts`
- Create: `api/__tests__/index-fallback-ratio.test.ts`

**Interfaces:**
- Consumes: `EtfBar`, `StoredBar`, `IndexBarRow`, `StoredSymbol` (Task 5).
- Produces:
  - `REFERENCE_MINUTES = 30`, `REFERENCE_MIN = 5`, `QUOTE_MAX_AGE_MS = 30_000`.
  - `referenceRatio(stored: ReadonlyMap<number, StoredBar>, etf: ReadonlyMap<number, EtfBar>, untrusted: ReadonlySet<number>): number | null`: the median of `stored.close / etf.close` over the latest 30 minutes with `source = 'schwab'`, not untrusted, and an ETF bar with `close > 0`; NULL under 5.
  - `interface QuoteSnapshot { indexLast?: number; indexTradeTimeMs?: number; etfLast?: number }`.
  - `quoteRatio(q: QuoteSnapshot, nowMs: number, closeMs: number): number | null`: `indexLast / etfLast` when both are > 0, `nowMs < closeMs`, and `|nowMs − indexTradeTimeMs| <= 30_000`; otherwise NULL.
  - `fallbackBar(symbol: StoredSymbol, day: string, etf: EtfBar, ratio: number): IndexBarRow`: OHLC times `ratio`, the ETF volume (0 when NULL), `source: 'etf_live'`, `market_time: 'r'`.

- [ ] **Step 1: Write the failing test:** `it('is the median over the latest 30 trusted schwab minutes')` (40 minutes given, the oldest 10 at another ratio, result ignores them); `it('skips etf_live, untrusted and ETF-less minutes')`; `it('is null under 5 minutes')`; `quoteRatio`: in date, stale by 31 s, after the close, a zero price, a missing `tradeTime`; `fallbackBar` scales every price and keeps the volume.
- [ ] **Step 2: Run:** `npx vitest run api/__tests__/index-fallback-ratio.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(api): Add the index fallback ratio from stored Schwab minutes`.

### Task 8: Boundary wait and once-per-session alerts

**Files:**
- Create: `api/_lib/minute-boundary.ts`, `api/__tests__/minute-boundary.test.ts`
- Create: `api/_lib/index-candle-alerts.ts`, `api/__tests__/index-candle-alerts.test.ts`

**Interfaces:**
- Produces:
  - `BOUNDARY_WAIT_CAP_MS = 20_000`, `BOUNDARY_MARGIN_MS = 2_000`, `BOUNDARY_JITTER_MS = 3_000`.
  - `boundaryWaitMs(nowMs: number, rand: number): number` (`rand` in [0, 1)). Let `s` = ms into the minute. If `60_000 − s <= 20_000`: wait to the next minute + 2 000 + `rand × 3 000`. Else if `s < 2_000`: wait to 2 000 + `rand × 3 000` into this minute. Else 0.
  - `waitForMinuteBoundary(): Promise<number>`: sleeps `boundaryWaitMs(Date.now(), Math.random())` and returns it.
  - `class DeadlineError extends Error { label: string }` and `withDeadline<T>(work: Promise<T>, ms: number, label: string): Promise<T>`: resolves or rejects with `work`, or rejects with `DeadlineError` after `ms`, clearing its timer either way. The abandoned call ends on its own timeout.
  - `type IndexAlertKind = 'fallback_streak' | 'revised_outside_window' | 'settle_incomplete' | 'settle_revised' | 'late_healed'`.
  - `ALERT_TTL_SEC: Record<IndexAlertKind, number>`: 172 800 for `fallback_streak` and `revised_outside_window`; 864 000 (10 days) for the three settle kinds, which a session can raise on up to 5 evenings spanning 7 calendar days.
  - `alertOncePerSession(a: { cron: string; kind: IndexAlertKind; symbol: StoredSymbol; date: string; message: string; extra?: Record<string, unknown> }): Promise<'sent' | 'suppressed'>`: `limiterRedis.set('index-candles:alert:{kind}:{symbol}:{date}', '1', { nx: true, ex: ALERT_TTL_SEC[kind] })` (`limiterRedis` from `api/_lib/redis.ts:84`, gives up within 1.5 s); `'OK'` → send; `null` → suppressed; a throw → send. Send = `Sentry.captureMessage(message, { level: 'error', tags: { cron, component: 'index_candles', kind, symbol }, extra })`.

- [ ] **Step 1: Write the failing tests.**
  - `minute-boundary.test.ts` (`rand = 0` unless named): 48.3 s in → 13 700 ms; with `rand = 0.5` → 15 200; 40.0 s in → 22 000; 39.9 s in → 0; 1.0 s in → 1 000; 2.0 s in → 0; 5 s in → 0. `withDeadline`: resolves with the work's value; rejects with the work's error; rejects with `DeadlineError` (its `label` set) when the work is slower than `ms` (fake timers); leaves no timer behind.
  - `index-candle-alerts.test.ts` (`vi.mock` of `../_lib/redis.js` and `../_lib/sentry.js`): `it('sends once when the marker is new')` (key, `nx`, `ex: 172800` for `fallback_streak` and the Sentry level and tags asserted); `it('keeps a settle marker for 10 days')` (`ex: 864000` for `settle_incomplete`); `it('suppresses when the marker exists')`; `it('sends when the marker write throws')`.
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement** both modules.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(api): Add the minute-boundary wait and once-per-session index candle alerts`.

### Task 9: The live write decision

**Files:**
- Create: `api/_lib/index-candles-live.ts`
- Create: `api/__tests__/index-candles-live.test.ts`

**Interfaces:**
- Consumes: Tasks 5 and 7.
- Produces:
  - `REWRITE_MINUTES = 10`, `STREAK_MINUTES = 5`.
  - `interface LiveSymbolInput { symbol: StoredSymbol; day: string; nowMs: number; schwab: readonly SettleCandle[] | null; heldBack: number | null; etf: ReadonlyMap<number, EtfBar>; stored: ReadonlyMap<number, StoredBar>; untrusted: ReadonlySet<number>; ratio: number | null }`. `schwab` and `heldBack` are `closedSchwabBars`' output (`schwab` NULL when the call failed); `etf` holds closed regular ETF bars only.
  - `needsFallback(input: Omit<LiveSymbolInput, 'ratio'>): boolean`: true when some minute the decision would fill with a fallback bar or demote exists (the cron calls `/quotes` only then, and only with no reference).
  - `interface LiveDecision { schwabRows: IndexBarRow[]; fallbackRows: IndexBarRow[]; demoteRows: IndexBarRow[]; counts: { schwabBars: number; written: number; replacedFallback: number; fallbackWritten: number; demoted: number; untrustedKept: number; revised: number; empty: number; etfNotClosed: number }; revisedOutsideWindow: number[]; streakAllFallback: boolean }`.
  - `decideLiveWrites(input: LiveSymbolInput): LiveDecision`. For each regular minute before `min(minute of nowMs, close)`:
    - A stored row with `source` NULL is skipped entirely, and so is the `heldBack` minute: Schwab has that bar, and the next run stores it.
    - A trusted Schwab bar is written into `schwabRows` when the row is missing or `etf_live` (counted `replacedFallback` when `etf_live`), or when it is `schwab` and its OHLC or volume differ and the minute is within the last `REWRITE_MINUTES` of the run's minute (`revised` when OHLC differ). An OHLC difference outside the window is listed in `revisedOutsideWindow` and not written. Volume = the ETF bar's (when not NULL), else the stored row's, else 0. `etfNotClosed` counts the Schwab rows written this run whose minute had no closed ETF bar.
    - No trusted Schwab bar and the row missing: `fallbackBar` into `fallbackRows` when there is an ETF bar and a `ratio`; else `empty`.
    - A stored `schwab` row whose minute is untrusted: `fallbackBar` into `demoteRows` when possible; else `untrustedKept`.
    - `streakAllFallback`: after the decided writes, the last `STREAK_MINUTES` closed minutes that have a stored or written row (empty and held-back minutes skipped) are all `etf_live`; false when fewer than 5 such minutes exist. (Ruled 12-07 in Task 9's review: spec §2.7 says "the last 5 stored minutes".)

- [ ] **Step 1: Write the failing test** with one case per rule: `it('writes a missing minute as schwab')`; `it('replaces an etf_live row with schwab')`; `it('rewrites a schwab row that changed within 10 minutes and counts it revised')`; `it('refreshes volume alone without counting a revision')`; `it('lists a change outside the window and does not write it')`; `it('leaves a NULL-source row alone')`; `it('writes a fallback bar when Schwab has no bar for a missing minute')`; `it('leaves the minute empty with no ETF bar or no ratio')`; `it('demotes a stored untrusted schwab row')`; `it('keeps an untrusted row when no fallback can be made')`; `it('treats a failed Schwab call as no bars')`; `it('keeps the stored volume when the ETF bar is not closed yet')`; `it('flags a streak of 5 etf_live minutes')`; `it('does not flag a streak before 5 minutes have closed')`; `it('never decides the minute the clock is in')`; `it('skips the held-back minute: no fallback, not empty')`; `it('takes no volume from an ETF bar with NULL volume')`; `needsFallback`: true for a missing minute with no trusted bar, false when every minute has one or is held back.
- [ ] **Step 2: Run:** `npx vitest run api/__tests__/index-candles-live.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(api): Add the live index candle write decision`.

### Task 10: The live cron on Schwab's bars

**Files:**
- Modify: `api/cron/fetch-spx-candles-1m.ts` (rewrite)
- Modify: `api/__tests__/fetch-spx-candles-1m.test.ts` (rewrite)
- Modify: `vercel.json` (`functions`: `"api/cron/fetch-spx-candles-1m.ts": { "maxDuration": 120 }`)

**Interfaces:**
- Consumes: Tasks 3–9; `schwabFetch` (`api/_lib/schwab-fetch.ts:188`, returns `ApiResult`, logged out = `code: 'SCHWAB_TOKEN_EXPIRED'`); `uwFetch`, `withRetry`, `cronGuard`, `checkDataQuality` via `api/_lib/api-helpers.js`; `withCronCheckin`.
- Produces: the same job name, schedule, wrapper (`withCronCheckin`, HTTP status keys the check-in) and `cronGuard(req, res)` defaults (UW key still needed for the ETF). Per run:
  1. `cronGuard`; then `waitMs = await waitForMinuteBoundary()` replaces `cronJitter`. The upstream budget starts here: every Schwab and UW call is wrapped in `withDeadline(call, min(UPSTREAM_CALL_MAX_MS, budget left), label)`, and a call with no budget left is not made. A missed deadline counts as that call failing.
  2. **Before the open:** when no regular minute has closed yet (the clock is before 09:31 ET), return `ok` with `reason: 'before_open'` and make no Schwab, UW or DB call. The four runs from 09:25 ET land here; Schwab's answer is empty before the open.
  3. Read today's stored `r` rows once for both symbols (`symbol, timestamp, open, high, low, close, volume, source`).
  4. Per symbol, in order SPX then NDX (one UW slot at a time, as today):
     - `const { startMs, endMs } = fetchWindow([today])`; `schwabFetch(pricehistoryPath(schwab, startMs, endMs))`, parsed with `parsePriceHistory`, then `closedSchwabBars(..., Date.now())`. A failed call, a malformed or empty answer, or a missed deadline gives `schwab: null` and a reason: `schwab_logged_out` when `SCHWAB_TOKEN_EXPIRED`, else `schwab_error`. Neither files a Sentry exception (Rulings); `schwabFailed` is counted in the report.
     - UW `/stock/{etf}/ohlc/1m?date=&limit=500` through the existing `fetchETFCandles1m`, kept to closed (`start < min(run minute, UW's newest)`), well-formed, `market_time = 'r'` bars; a failure sets `uwFailed` and an empty map.
     - `untrustedMinutes`, then `referenceRatio`. Only when that is NULL and `needsFallback(...)` is true is `/quotes` called, at most once per run (shared by both symbols, `fields=quote`, reading `lastPrice` and `tradeTime`), and its snapshot feeds `quoteRatio`.
     - `decideLiveWrites`, then up to three `bulkUpsert` calls with `conflictTarget: '(symbol, date, timestamp)'`, `conflictUpdateColumns: ['open','high','low','close','volume','market_time','source']`, `revisionLog: { table: 'index_candles_1m_revisions', writer: 'fetch-spx-candles-1m' }`, through `withDbRetry`: `schwabRows` with `conflictWhere: 'index_candles_1m.source IS NOT NULL'`, `fallbackRows` with `"index_candles_1m.source = 'etf_live'"`, `demoteRows` with `"index_candles_1m.source = 'schwab'"`.
     - Alerts through `alertOncePerSession`: `revised_outside_window` when the list is non-empty; `fallback_streak` when flagged and the symbol is not logged out.
     - `checkStoredQuality` runs once per symbol when the day's rows (stored plus written) exceed 10, not this run's writes, and its `sourceFilter` text becomes `Schwab ${symbol} bars, volume from ${etf}`.
  5. **Status** (spec §2.7, in order). A symbol *failed* when, after its writes, some closed regular minute of the day is still missing that was missing when the run began and it wrote nothing; or when its write rejected; or when it threw.
     - `error` (500) on a lapse, with `reason: 'schwab_logged_out'` and no Sentry exception;
     - `error` (500) when both symbols failed;
     - `partial` (200) when one failed, or any minute is `empty`, or `uwFailed`, or `schwabFailed`;
     - `ok` otherwise, including the runs from 16:00 to 16:05 ET that find every minute already stored.
     - A rejected write is captured to Sentry once per symbol, tagged with the symbol; an unexpected throw too, as today. The per-run catch (`:730-741`) stays.
  6. `reportCronRun(JOB, { status, spx, ndx, totalStored, durationMs, waitMs, reason? })`, where `spx`/`ndx` carry `LiveDecision.counts` plus `uwFailed`, `schwabFailed` and `lagS` (seconds from the newest written Schwab bar's close to the write, or NULL).
  7. The header comment is rewritten: Schwab bars as the record, regular session only, the boundary wait and Vercel's measured start (about 48 s into the minute), the fallback, the fences, the alerts, storage #216, environment `UW_API_KEY`, `CRON_SECRET` and the Schwab login.
- Removed: `validateRatio`, `fetchSchwabRatios`'s per-run ratio, `loadHighWaterMarks`, `selectNewCandles`, the anchor columns and `pr`/`po` handling.

- [ ] **Step 1: Rewrite the test file first.** Keep its mocks (`api-helpers.js` must also export anything new the cron imports from it), and add `vi.mock` for `../_lib/minute-boundary.js` (`waitForMinuteBoundary` resolves `14_000`) and `../_lib/index-candle-alerts.js`. Cases:
  - auth and gate: the three existing cases at `:248`, `:262`, `:272`;
  - `it('waits for the minute boundary after cronGuard and before any fetch')`;
  - `it('writes Schwab bars as source schwab through the revision log')` (decoded INSERT has the 10 columns, `source = 'schwab'`, `market_time = 'r'`, writer `fetch-spx-candles-1m`, the fence `source IS NOT NULL`);
  - `it('never writes the Schwab bar of the minute the clock is in')`;
  - `it('writes no pre- or post-market rows')`;
  - `it('fences fallback rows to etf_live and demotions to schwab')`;
  - `it('calls /quotes only when there is no reference')`;
  - `it('reads tradeTime and skips a stale quote')`;
  - `it('reports partial when the UW call fails and still writes Schwab bars with volume 0')`;
  - `it('reports error 500 with reason schwab_logged_out and files no exception')`;
  - `it('reports error 500 when both symbols store nothing')`;
  - `it('alerts once when a bar is revised outside the window')`;
  - `it('does not alert a fallback streak during a lapse')`;
  - `it('reports waitMs and lagS in the Axiom payload')`;
  - `it('returns ok before_open with no fetch before 09:31 ET')`;
  - `it('returns ok after the close when every minute is stored')`;
  - `it('falls back with no Sentry exception when Schwab fails outside a lapse')` (`SCHWAB_API_502`; `schwabFailed` counted, a fallback bar written from the reference);
  - `it('treats a malformed Schwab answer as a failed call')`;
  - `it('treats a missed deadline as a failed call')` (`withDeadline` rejecting `DeadlineError`);
  - `it('one symbol's write rejects: partial, one Sentry event tagged with the symbol, the other stored')`;
  - `it('both writes reject: 500, status error')`;
  - `it('stored-rows read rejects: 500, Sentry, nothing written')`;
  - the four check-in cases at `:1396-1426`, adapted.
- [ ] **Step 2: Run:** `npx vitest run api/__tests__/fetch-spx-candles-1m.test.ts`. Expected: FAIL.
- [ ] **Step 3: Rewrite the cron** and add the `vercel.json` `functions` entry.
- [ ] **Step 4: Run** the cron test and `api/__tests__/cron-schedules.test.ts`. Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(cron): Store Schwab's own index bars seconds after each minute closes`.

### Task 11: Settle and fill planning

**Files:**
- Create: `api/_lib/index-candles-settle.ts`
- Create: `api/__tests__/index-candles-settle.test.ts`

**Interfaces:**
- Consumes: Tasks 4, 5.
- Produces:
  - `interface SettleSessionInput { symbol: StoredSymbol; day: string; bars: readonly SettleCandle[]; etf: ReadonlyMap<number, EtfBar>; stored: ReadonlyMap<number, StoredBar> }` (`bars` = the session's from `sessionBars`; `etf` from `etf_candles_1m`).
  - `interface SettleSessionPlan { status: 'complete' | 'incomplete'; rows: IndexBarRow[]; haltMinutes: number[]; missing: number[]; untrusted: number[]; zeroBars: number; revisedSchwab: number[]; healed: number[] }`.
  - `planSettleSession(input: SettleSessionInput): SettleSessionPlan`. Complete when every one of `cashSessionMinutes(day)` regular minutes has a non-zero bar or is a halt minute, and no minute is untrusted. Complete → one `schwab` row per bar, skipping minutes whose stored `source` is NULL; volume = the ETF bar's when not NULL, else stored, else 0; `revisedSchwab` = stored `schwab` minutes whose OHLC changes; `healed` = minutes stored `etf_live` or missing. Incomplete → `rows` empty, with `missing`, `untrusted` and `zeroBars` filled in.
  - `planFillPass(input: SettleSessionInput & { nowMs: number }): { rows: IndexBarRow[]; filled: number; unfilled: number }`: `closedSchwabBars` and trusted bars only, written only into minutes missing or stored `etf_live`; `unfilled` = such minutes with no trusted bar.

- [ ] **Step 1: Write the failing test:** `it('settles a complete session as schwab rows with ETF volume')`; `it('ends a half day at 210 minutes')`; `it('writes nothing for a session with a missing minute')`; `it('counts a minute missing from Schwab and the ETF as a halt minute')`; `it('treats an all-zero bar as missing')`; `it('writes nothing for a session with an untrusted flat run')`; `it('lists revised schwab minutes and healed minutes')`; `it('never plans a NULL-source minute')`; `it('keeps the stored volume when the ETF volume is NULL')`; fill pass: `it('fills only missing and etf_live minutes')`, `it('never rewrites a schwab row')`, `it('counts minutes it could not fill')`.
- [ ] **Step 2: Run:** `npx vitest run api/__tests__/index-candles-settle.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(api): Add the index candle settle and fill planning`.

### Task 12: The nightly settle cron

**Files:**
- Create: `api/cron/settle-index-candles.ts`
- Create: `api/__tests__/settle-index-candles.test.ts`
- Modify: `vercel.json` (crons: `{ "path": "/api/cron/settle-index-candles", "schedule": "10 21 * * 1-5" }`)
- Modify: `api/_lib/cron-schedules.ts` (`'settle-index-candles': { schedule: '10 21 * * 1-5', checkinMargin: DEFAULT_MARGIN, maxRuntime: DEFAULT_MAX_RUNTIME }`, with a comment in the style of `:482-491`)
- Modify: `api/__tests__/cron-schedules.test.ts` (`DST_ASYMMETRIC_CRONS` entry: one run a day at 21:10 UTC, 16:10 ET in EST and 17:10 ET in EDT, both after the close; the settle is the same at either time)

**Interfaces:**
- Consumes: Tasks 3, 4, 5, 8, 11; `settleSessions` (unchanged, main's rule); `withCronInstrumentation(JOB, handler, { requireApiKey: false, timeCheck: isTradingDayET })`.
- Produces, per run (`JOB = 'settle-index-candles'`):
  1. **Floor:** `SELECT MIN(date) FROM index_candles_1m_revisions WHERE writer = 'fetch-spx-candles-1m'`. NULL → return `success` with `reason: 'no_switched_session_yet'`, nothing fetched. (Ruling: the spec's `SETTLE_FLOOR`, "the first session the switched live cron wrote", is read from the log instead of a hand-set constant, so a slipped push can't leave it wrong.)
  2. **Sessions:** `prior = settleSessions(now)` filtered to `>= floor`; `today = getETDateStr(now)` when `>= floor`. Empty → `success`, nothing fetched.
  3. **Reads:** stored `r` rows for both symbols and all those dates; `etf_candles_1m` SPY/QQQ bars in `fetchWindow(...)`; per symbol one `schwabFetch(pricehistoryPath(...))` over `fetchWindow([...prior, today])`, split with `sessionBars`.
  4. **Fill pass** on `today`: `planFillPass`, written with `conflictWhere: "index_candles_1m.source = 'etf_live'"`.
  5. **Settle pass** on each prior session: `planSettleSession`; complete → written with `conflictWhere: 'index_candles_1m.source IS NOT NULL'`; incomplete → nothing written and `alertOncePerSession` `settle_incomplete`; `revisedSchwab` non-empty → `settle_revised`; `healed` non-empty → `late_healed`.
  6. All writes: `bulkUpsert` with the Task 10 columns, conflict target and update columns, `revisionLog: { table: 'index_candles_1m_revisions', writer: 'settle-index-candles' }`, one call per symbol and session.
  7. **Status:** `deriveCronStatus(failedSymbols, 2)`; demoted to `partial` when any session is incomplete. A symbol logged out (`SCHWAB_TOKEN_EXPIRED`) is a failure with `reason: 'schwab_logged_out'` and no exception; other Schwab failures are captured once per symbol. `metadata`: per symbol `{ filled, unfilled, settled, incomplete, haltMinutes, revisedSchwab, healed }`, plus `floor` and `sessions`.

- [ ] **Step 1: Write the failing tests.**
  - `settle-index-candles.test.ts` (mock `db.js`, `schwab-fetch.js`, `index-candle-alerts.js`, `sentry.js`; queue `mockSql` in query order: floor, stored rows, ETF bars): `it('does nothing before the first switched session')`; `it('settles the 5 sessions before today and fills today')`; `it('never settles a session before the floor')`; `it('settle sessions in EST and EDT')` (runs at 21:10Z on a January and a July weekday take the same ET date and its 5 prior sessions, skipping a holiday); `it('fences the fill pass to etf_live and the settle to non-NULL rows')`; `it('writes nothing for an incomplete session and alerts once')`; `it('alerts revised schwab bars and late-healed days')`; `it('reports schwab_logged_out without an exception')`; `it('reports partial when one symbol's Schwab call fails')`; `it('treats a malformed Schwab answer as that symbol failing, captured once')`; `it('a rejected write fails that symbol and is captured, the other symbol still settles')`; `it('a rejected read throws: error check-in, Sentry, nothing written')`.
  - `cron-schedules.test.ts`: the new `DST_ASYMMETRIC_CRONS` entry; the existing map tests cover the `SCHEDULE_MAP` entry and the wrapper scan.
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement** the cron, the `vercel.json` cron entry and the `SCHEDULE_MAP` entry.
- [ ] **Step 4: Run** both files. Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(cron): Add settle-index-candles, the nightly Schwab fill and settle`.

### Task 13: `get_spx_candles` says where each bar came from

Spec §7. Pulled into this plan so the tool doesn't call Schwab's own bars "approximations" from the switch on. (Ruling: the spec lists it in Phase 6; it is small and depends only on #216.)

**Files:**
- Modify: `api/_lib/db-claude-tools.ts:64-120` (select and return `source`)
- Modify: `api/_lib/claude-tools.ts:65` (the description)
- Modify: `api/__tests__/claude-tools.test.ts` (its `get_spx_candles` and `getSpxCandles` cases, `:454-705`)

**Interfaces:**
- Produces: each returned candle gains `source: 'schwab' | 'etf_live' | 'etf_fit' | null`. The description, verbatim: `Regular-session bars with source 'schwab' are Schwab's own SPX bars. Bars with source 'etf_live' or 'etf_fit' are SPY bars times a ratio, estimates that can differ from SPX by a few points; NULL is an older row not yet classified. spx_schwab_price, when present, is the Schwab SPX price recorded live on older rows.`

- [ ] **Step 1: Update the tests** to expect `source` on each candle, and add `it('describes source in the get_spx_candles tool')`, which pins the description text (no test pins it today).
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(api): Return each SPX candle's source from get_spx_candles`.

---

## Release steps (controller, each with the owner's OK)

1. **Phase 1 push:** Tasks 1–2 (and this plan's docs commit) to main. Vercel builds; nothing applies the migration.
2. **Apply #216 in production after the close** (its `ALTER` locks `index_candles_1m` while it checks about 299,000 rows), after checking `schema_migrations` for other sessions' pending ids (migrate applies all pending). Read back: `source` exists, and `index_candles_1m_revisions` holds about 154,000 `seed` rows.
3. **Phase 3 condition:** `node --env-file=F:/dev/strike-calculator/.env.local docs/tmp/spx-candle-repair/option3-probe/analysis/recheck.mjs 2026-12-07` (main checkout), run on a later day outside 13:00–22:59 UTC, reports 0 differing bars for both symbols. A difference stops the release and goes to the owner.
4. **Sentry rule:** the owner creates an every-event Issue Stream rule, filter `tagged_event component eq index_candles`, email to the owner. Without it, a repeat alert on an open issue emails nobody.
5. **Push Tasks 3–13 after 15:06 CT,** so the cron's first switched run is the next session's 09:25 ET.
6. **After the first `settle-index-candles` check-in** creates its monitor, connect it to rule 6262822 (`get_alert_options(section='sources', query='settle-index-candles')`, then `update_alert_rule(addDetectorIds=[...])`).
7. **After the first switched session:** `created_at − (timestamp + 1 min)` for the day's `r` rows is about 3–6 s; the Axiom `meta` shows the `etfNotClosed` counts and no `empty` minutes; that evening's 21:10 UTC settle reports a fill pass on the day and no settled sessions (none before the floor); the next evening's run settles that first day for each symbol.

## Review history

- **12-07, spec-reviewer pass on this plan: "revise"** (1 blocker, 4 should-fix, 5 minor; all author findings). Settled here:
  - deadlines on every upstream call from a 30 s budget, `maxDuration` 120 (spec updated to match), `limiterRedis` for the alert marker (finding 1);
  - runs before the first closed minute skip, "failed" and the status are defined, a Schwab failure outside a lapse is not a Sentry event in the live cron (2);
  - the held-back minute is passed to the decision and skipped (3);
  - the R4 failure tests (DB reject, malformed payload, Schwab failure, deadline) for both crons (4);
  - settle alert markers kept 10 days (5);
  - the fence test uses differing values (6); a NULL ETF volume counts as none (7); #216's `ALTER` runs last and the migration is applied after the close (8); `/quotes` only when a fallback is needed (9); and the minor corrections (10).
