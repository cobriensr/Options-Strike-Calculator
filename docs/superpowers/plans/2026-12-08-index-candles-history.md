# Index Candles: History Tools and Runbooks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the tools that rewrite `index_candles_1m` history:
- H1: Schwab's bars from 10-12 to the switch;
- H2: one fitted ratio per earlier live day;
- H4: wicks clipped to the official range;
- H5: final ETF bars over frozen partials;
- the `source` classification.

Then run them, and the rebuilds of what they change, as owner-gated runbooks (spec Phases 7–8).

**Architecture:**
- One TypeScript CLI, `scripts/index-candle-history.ts`, run under `tsx`. It has one subcommand per step and a shared backup, manifest and undo module.
- Every index write goes through Plan 1's `writeIndexRows`, so it is fenced on `source` and logged in `index_candles_1m_revisions`.
- H1 plans each day with Plan 1's settle planner.
- H2 reuses the 11-24 refit's fit, gates and level check.
- The older `.mjs` repair CLI is first split (Follow-up 3) and keeps its own jobs: the old repair and refit lists, their undo, and the lottery-spot correction.

**Tech Stack:** TypeScript and Node `.mjs` scripts (`node --import tsx`), Neon Postgres (`@neondatabase/serverless`), Schwab `/pricehistory`, UW 1-minute ETF candles, Python tape exports from R2, Vitest with pglite.

**Spec:** `docs/superpowers/specs/2026-12-05-index-candles-schwab-design.md` (approved 2026-12-07): §1, §5, §8 and Phases 7–8. It builds on `docs/superpowers/specs/2026-11-24-spx-candle-placeholder-repair.md` (decision 9, Follow-up 3, Thresholds) and that spec's plan `docs/superpowers/plans/2026-11-25-spx-candle-placeholder-repair.md` (Runbooks A2, B and C).

**Depends on:**
- Plan 1 (released 12-08): migration #216, `writeIndexRows`, the settle planner and the switch floor.
- `docs/superpowers/plans/2026-12-08-index-candles-closed-bars.md` (Plan 2), whose Task 3 must be live before Runbook step 6.

**Rulings this plan makes:**
- **New history steps live in a new TypeScript CLI, not in the `.mjs` repair CLI.** They need `api/_lib` modules (`writeIndexRows`, `planSettleSession`, the Schwab minute helpers) whose relative `.js` imports fail under plain Node. The old CLI keeps its repair, refit, undo and `--lottery-spots` jobs.
- **H2 writes by upsert through the revision log,** not the refit's delete-and-insert by id. Bars keep their ids, the log records the change, and undo restores values by key. The 11-24 `--check` can't pass on H2 days (spec §5), so nothing is lost.
- **The classification runs before H4, not after** (spec Phase 8 lists H4 then classify). H4 clips "every `etf_fit` day". Once rows are classified that is `source = 'etf_fit'`; before, it would have to be rebuilt from 279 manifests a second time. If this is wrong, H4 selects from manifests instead.
- **The classification is not logged in the revision log.** It changes no price, only `source`. Its backup and manifest are its record. If wrong: a revision row per classified row, about 150,000.
- **Classification rules:**
  - an `r` row with NULL `source` inserted by a committed refit or repair manifest is `etf_fit`;
  - so is one inserted by the 11-06 summer backfill (`created_at` in `[2026-11-06T22:19:00Z, 22:20:00Z)`, as `index-candle-repair.mjs:1017-1018` defines it). NDX 07-29 is the one summer day the refit skipped, and its bars are final ETF bars times the day's close ratio;
  - every other one is `etf_live`: the live cron's own rows that H1 or H2 did not replace.
- **`planSettleSession` gains `nullSource: 'skip' | 'replace'`** (default `'skip'`, so today's settle is unchanged). H1 is a settle of past sessions whose rows predate #216; copying the planner would duplicate its completeness, halt and trust rules.
- **`writeIndexRows` accepts rows with a NULL `source`,** through a widened row type, so undo and H5's volume updates can write back a pre-#216 row as it was. The live cron and the settle still build `IndexBarRow` with a non-null `source`.
- **The switch floor is one exported query,** `readSwitchFloor(sql)` in `api/_lib/index-candles-write.ts`. The settle cron and every history command use it.
- **H5 finds partial days from `etf_candles_1m.inserted_at`:** a bar stored before its own close (`inserted_at < timestamp + 1 minute`) was frozen while forming. That is the spec's "the plan confirms by query".
- **`vega_spike_events` gets a per-date re-run** (`?date=` on its enrichment cron). None exists, and §8 asks the plan to "find or add" one.
- **H2 writes regular (`r`) rows only.** `prepareRefitDay` maps every session (`candles-backfill.mjs:451-467`), and the old refit wrote pre- and post-market rows too. H2 filters them out, so stored `pr`/`po` rows stay (spec Non-goals, Open question 2).
- **H2 refuses a day that has a committed `h4` manifest.** Its fence lets it overwrite `etf_fit` rows, so a re-run after H4 would silently undo the clips.
- **The days with no live rows stay out of H2.** Rows from the 11-06 summer backfill (NDX 07-29, which has no manifest) count as fitted, using the same `created_at` window as the classification. The window is exported once from the refit module.
- **Undo dispatches on the manifest's `kind`.** Task 3 handles the index-row kinds (`h1`, `h2`, `h4`). Tasks 5 and 7 each add their kind (`h5`, `classify`) to `undoHistory`, with tests, so no task implements a format before it exists.
- **Clipping never crosses the body.** H4 clips the high to `max(day high, open, close)` and the low to `min(day low, open, close)`. Inside the 0.01 pt tolerance, a plain `min(high, day high)` could put the high below the open. The spec's wording is the intent, and this is its arithmetic.
- **The new TypeScript files are type-checked.** Each task adds its new `.ts` files to `tsconfig.scripts.json`'s `include`, and a `.d.mts` declaration for each `.mjs` module it imports that has none (`candles-backfill`, `index-candle-fit`, `index-candle-refit`, `index-candle-backup`). That pushes Tasks 3 and 6 past 5 files; the rule is soft for this.

## Global Constraints

- Execute in `.worktrees/index-candles-schwab`, branch `fix/index-candles-schwab` (one implementer stream at a time). The branch began as Plan 2's and carries this plan's tasks and the final fix wave on top, so it is not a fresh worktree off `origin/main`. Line numbers below are from `6545c8431`.
- **Run commands from that worktree:**
  - `node --import tsx --env-file=F:/dev/strike-calculator/.env.local scripts/index-candle-history.ts <command>`;
  - the old CLI: `node --env-file=F:/dev/strike-calculator/.env.local scripts/repair-index-candle-placeholders.mjs …`.
  - `.env.local` points at production Neon.
- **Every write command:**
  - is a dry run unless `--apply` is given;
  - before writing, writes an exact-window JSONL backup and a manifest (`kind`, `symbol`, `date`, `committed: false`), read back first. The manifest is rewritten `committed: true` after the write;
  - has `undo <manifest> [--apply]`.
- **Backups and manifests** go to the main checkout's `docs/tmp/spx-candle-repair/history/` (gitignored: never `git add -f`), found the way `defaultBackupDir` finds it.
- **Guards, with no override flag:**
  - no write on weekdays 08:15–15:30 CT (`marketHoursRefusal`);
  - no Schwab call on weekdays 13:00–22:59 UTC (`schwabCronsBusyRefusal`: 7:00 AM–4:59 PM CT, or 8:00 AM–5:59 PM in daylight time), so the token is never refreshed while the crons run;
  - no date on or after `readSwitchFloor` (2026-12-09);
  - the guard is checked before the run and again before each day, as `backfill-cli.mjs:521,588` does, so a long run stops at 08:15 CT;
  - exit codes: 0 ok, 1 a day skipped, failed or stranded (a day whose run died before its commit: see "Every write step"), 2 bad flags, 3 a guard. A guard that stops a run after such a day is still exit 1.
- **The write order inside a day** is: every backup file, then the manifest (`committed: false`), then the writes, then the commit. A backup that doesn't read back stops the day before any write. A rejected write leaves the manifest uncommitted and the day failed (exit 1).
- **Revision-log writers:** `'history-h1'`, `'history-h2'`, `'history-h4'`, `'history-h5'`, `'history-undo'`. They are never `LIVE_WRITER`, so the settle's floor doesn't move.
- **`source` values:** `'schwab'` (H1), `'etf_fit'` (H2 and refit days), `'etf_live'` (kept live rows).
- **Fences:**
  - H1 and H2 overwrite only `index_candles_1m.source IS DISTINCT FROM 'schwab'`;
  - H4 only `index_candles_1m.source = 'etf_fit'`;
  - undo and H5's volume update are unfenced (`TRUE`).
- **Thresholds:**
  - clip tolerance 0.01 pt (spec);
  - refit gates as the 11-24 spec's Thresholds (`:316-320`): SPX ≥ 99% of `cashSessionMinutes` matched minutes, NDX ≥ 150; NDX parity scatter ≤ 6 pt; `|fitted ÷ close ratio − 1|` ≤ 0.0015; level check 2 pt (SPX) and 6 pt (NDX).
- No test touches a real database or host. Use pglite through `neonOverPglite` and `applyMigration` (migrations `[52, 54, 112, 113, 114, 216]` plus `etf_candles_1m`'s), with UW and Schwab fetches mocked. Put any spawning test in `SCRIPTS_SPAWN_TEST_FILES`.
- Every task ends green on `npm run review`, run from PowerShell at `F:\`, then commits by explicit path. Nothing is pushed by an implementer.

## Review Focus

1. **An apply that dies between backup and commit** (manifest `committed: false`): `undo` restores every backed-up row, including its NULL `source`, and deletes the minutes the step inserted. Test: Task 3, `undoes an uncommitted run`.
2. **A step re-run on a day it already wrote:**
   - H1 skips the `schwab` rows (fence);
   - H2 rewrites nothing that is unchanged and logs nothing, and refuses a day H4 has clipped;
   - the classification touches only NULL rows.
   - Tests: Tasks 4, 6 and 7, `re-run writes nothing`; Task 6, `refuses a clipped day`.
3. **A date on or after the switch floor, or with no floor at all:** every command refuses it (exit 3). Test: Task 3, `refuses the switch day`.
4. **The 11-27 half day in H1:** the saved file has 210 regular bars plus post-close bars (SPX 22, NDX 76, of which 19 and 75 are flat). The day is complete with 210 rows, and no post-close bar is written. Test: Task 4, `half day`.
5. **A saved Schwab file that doesn't match:**
   - a 391-bar file (10-12 → 11-25, with the 16:00 ET bar): the extended bar is dropped by the session window;
   - a file for another symbol or date: refused.
   - Test: Task 4.

## File Structure

| File | Change | Task |
|---|---|---|
| `scripts/_lib/index-candle-fit.mjs` | `readSpots` refuses bad prices | 1 |
| `scripts/_lib/index-candle-repair.mjs` → `index-candle-repair.mjs`, `index-candle-refit.mjs`, `index-candle-backup.mjs` | the split, no behavior change | 2 |
| `api/_lib/index-candles-write.ts` | `readSwitchFloor`, nullable-source rows | 3 |
| `api/cron/settle-index-candles.ts` | uses `readSwitchFloor` | 3 |
| `scripts/_lib/index-candle-history.ts` (new), `scripts/index-candle-history.ts` (new) | shared backup, manifest, undo, guards, `changed-days`, CLI | 3 |
| `api/_lib/index-candles-settle.ts` | `nullSource` option | 4 |
| `scripts/_lib/index-candle-h1.ts` (new) | H1 | 4 |
| `scripts/_lib/etf-candle-refresh.ts` (new) | H5 | 5 |
| `scripts/_lib/index-candle-h2.ts` (new) | H2 | 6 |
| `scripts/_lib/index-candle-classify.ts` (new) | `source` classification | 7 |
| `scripts/_lib/index-candle-clip.ts` (new) | H4 | 8 |
| `api/cron/enrich-vega-spike-returns.ts`, `scripts/_lib/rebuild-backup.mjs` | per-date re-run; backup allowlist | 9 |
| `tsconfig.scripts.json`; `scripts/_lib/index-candle-backup.d.mts`, `candles-backfill.d.mts`, `index-candle-fit.d.mts`, `index-candle-refit.d.mts` (new) | type-check the new files | 3–8 |

---

### Task 1: `readSpots` refuses a bad price (Follow-up 3, part 1)

**Files:**
- Modify: `scripts/_lib/index-candle-fit.mjs:82-150` (`readSpots`; the guard at `:147`)
- Modify: `scripts/_lib/index-candle-fit.test.mjs`

**Interfaces:** `readSpots` keeps its signature and never throws. A file with any price that is not finite and greater than 0 gives `{ ok: false, reason: 'bad price at minute <key>' }`, and the whole file is refused.

- [ ] **Step 1: Write the failing tests:**
  - `it('refuses a file with a zero price')`;
  - `it('refuses a file with a negative price')`;
  - `it('refuses a file with a non-numeric price')` (a string or null). This one is a regression guard: today's `Number.isFinite` check (`:147`) already refuses it.
  - Update the existing assertions on today's "no finite price" reason to the new `'bad price at minute <key>'`.
- [ ] **Step 2: Run:** `npm run test:scripts -- scripts/_lib/index-candle-fit.test.mjs`. Expected: FAIL on the zero and negative cases and the changed reason text.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `fix(scripts): Refuse a tape price file with a zero, negative or bad price`.

### Task 2: Split `index-candle-repair.mjs` (Follow-up 3, part 2)

A pure move, with no behavior change and no new code. It is one commit, so the diff reads as moves.

**Files:**
- Modify: `scripts/_lib/index-candle-repair.mjs` (1,901 lines). It keeps the repair path:
  - `REPAIR_LISTS`, `LIST_SYMBOLS`;
  - `deleteSelection`, `checkMappedDay`, `prepareDay`, `repairDay`, `processRepairDay`;
  - `repairGuardRefusal`, `parseRepairArgs`.
- Create: `scripts/_lib/index-candle-refit.mjs`, the refit path: `findRefitManifest`, `prepareRefitDay`, `refitDay`, `checkRefitDay`, `processRefitDay`, `processCheckDay`, `refitRunSummary`.
- Create: `scripts/_lib/index-candle-backup.mjs`, the shared backup and manifest helpers: `parseBackupText`, `writeBackup`, `stampOf`, `undoRepair`, `describeUndo`, `mainCheckoutDir`, `defaultBackupDir`, and the backup column list.
- Modify the importers:
  - `scripts/repair-index-candle-placeholders.mjs`;
  - `scripts/_lib/backup-dir-from-git.mjs`;
  - `scripts/_lib/lottery-spot-repair.mjs`;
  - `scripts/_lib/rebuild-backup.mjs`;
  - `scripts/_lib/index-candle-repair-pglite.test.mjs` and any other test that imports a moved name.
- No re-exports from the old file: each importer names the module that holds the function.
- **Helpers the two paths share** but don't export today: `skip` `:254`, `ratioOrSkip` `:262`, `fetchDayBars` `:276`, `droppedNote` `:345`. They stay in the repair module and become exports the refit module imports. `parseManifest` `:491` moves to the backup module.
- The summer backfill window (`:1017-1018`) becomes an exported constant of the refit module, `SUMMER_BACKFILL_WINDOW = { from: '2026-11-06T22:19:00Z', to: '2026-11-06T22:20:00Z' }` (half-open). Tasks 6 and 7 use it.

**Interfaces:** Produces the three modules above with unchanged signatures. Task 6 imports `prepareRefitDay` from the refit module. It reads no manifest (checked by the plan review), so it moves as it is.

- [ ] **Step 1: Move the code.** Run `npm run test:scripts`. Every existing test passes with only its import lines and mock paths changed. `lottery-spot-repair-pglite.test.mjs:70` mocks `./index-candle-repair.mjs` to pin `stampOf`; it now mocks the backup module.
- [ ] **Step 2: Check the move is complete:** `grep -rn "index-candle-repair.mjs" scripts` lists only importers of names that stayed there.
- [ ] **Step 3: Gate and commit:** `refactor(scripts): Split the index-candle repair module into repair, refit and backup`.

### Task 3: The history module, CLI skeleton and undo

**Files:**
- Modify: `api/_lib/index-candles-write.ts`. Add:
  - `readSwitchFloor(sql): Promise<string | null>`, which is `SELECT MIN(date) FROM index_candles_1m_revisions WHERE writer = LIVE_WRITER` as `YYYY-MM-DD`;
  - `type HistoryIndexRow = Omit<IndexBarRow, 'source'> & { source: BarSource | null }`.
  
  `writeIndexRows` then takes `readonly HistoryIndexRow[]`, and `IndexBarRow` stays assignable to it.
- Modify: `api/cron/settle-index-candles.ts`, to use `readSwitchFloor` in place of its own floor query. Update its test's query sequence if the text changes.
- Create: `scripts/_lib/index-candle-history.ts`:
  - `HISTORY_WRITERS = { h1: 'history-h1', h2: 'history-h2', h4: 'history-h4', h5: 'history-h5', undo: 'history-undo' } as const`;
  - `HISTORY_FENCE = "index_candles_1m.source IS DISTINCT FROM 'schwab'"`;
  - `CLIP_FENCE = "index_candles_1m.source = 'etf_fit'"`;
  - `historyBackupDir(): string` (main checkout `docs/tmp/spx-candle-repair/history/`);
  - `historyGuard({ fetchesSchwab }: { fetchesSchwab: boolean }): string | null`: the market-hours refusal, plus the Schwab-busy refusal when `fetchesSchwab`. Both read the clock themselves; tests set it with fake timers;
  - `checkDates(dates: string[], floor: string | null): string | null`: refuses a NULL floor or any date ≥ floor;
  - `backupIndexDay(sql, { kind, symbol, date, plannedMinutes, extra }): Promise<{ manifestFile: string; manifest: HistoryManifest }>`.
    - It reads the day's `r` rows plus every stored row, of any `market_time`, at a planned minute, with all columns, `source` included.
    - It writes the JSONL with `writeBackup` and reads it back.
    - It writes the manifest `{ version: 1, kind, symbol, date, backup, backedUpMinutes, insertedMinutes, marker, committed: false, ...extra }`, where `insertedMinutes` are the planned minutes with no stored row.
    - `extra` carries a step's own fields (H5's ETF backup, H2's ratio), so the manifest exists before any write.
  - `commitManifest(manifestFile)`;
  - `undoHistory(sql, manifestFile, { apply }): Promise<UndoReport>`.
    - It dispatches on `kind`, and refuses an unknown one.
    - For `h1`, `h2` and `h4`, it restores the backed-up rows through `writeIndexRows(…, { fence: 'TRUE', writer: HISTORY_WRITERS.undo })`, then deletes `insertedMinutes`.
    - It works the same whether `committed` is true or false.
    - Tasks 5 and 7 add `h5` and `classify`.
  - `changedDays(dir, kinds): Map<string, Map<string, string[]>>`: symbol → date → kinds, from committed manifests only.
- Create: `scripts/_lib/index-candle-backup.d.mts`. Add the new `.ts` files to `tsconfig.scripts.json`.
- Create: `scripts/index-candle-history.ts`, the CLI.
  - It parses `<command>` and the flags: `--symbol`, `--ticker`, `--date`, `--from`, `--to`, `--all`, `--apply`, `--spots`, `--kinds`.
  - It opens `neon(DATABASE_URL)`.
  - This task wires `undo <manifest>` and `changed-days [--kinds h1,h2,h4,h5] [--symbol]`. Later tasks add one command each.
- Test: `scripts/_lib/index-candle-history.test.ts` (pglite and a temp dir), and `api/__tests__/index-candles-write-pglite.test.ts` (`readSwitchFloor`).

**Interfaces:** Produces everything above. Tasks 4–8 call `historyGuard`, `checkDates`, `backupIndexDay`, `commitManifest` and `writeIndexRows`.

- [ ] **Step 1: Write the failing tests:**
  - `readSwitchFloor`: `it('returns the first date the live cron wrote')`; `it('returns null with no live revisions')`.
  - `checkDates`: `it('refuses the switch day')`; `it('refuses when there is no floor')`; `it('passes dates before the floor')`.
  - `historyGuard`: `it('refuses 08:15-15:30 CT on a weekday')`; `it('refuses a Schwab fetch at 13:00-22:59 UTC on a weekday')`; `it('allows a weekend')`.
  - `backupIndexDay` and `undoHistory`, against pglite:
    - `it('backs up the day with source before any write')`;
    - `it('undoes a committed run: values and NULL source restored, inserted minutes deleted, writer history-undo logged')`;
    - `it('undoes an uncommitted run')`;
    - `it('leaves pre- and post-market rows alone')`;
    - `it('backs up a non-regular row at a planned minute and restores it on undo')`;
    - `it('stops before writing when the backup does not read back')`;
    - `it('leaves the manifest uncommitted when the write is rejected')` (a pglite constraint error);
    - `it('refuses an unknown manifest kind')`.
  - `changedDays`: `it('lists committed manifests by symbol and date with their kinds')`; `it('lists the day of an uncommitted run that was not undone like any other day, and returns the run for the note')`.
- [ ] **Step 2: Run:** `npm run test:scripts -- scripts/_lib/index-candle-history.test.ts` and `npx vitest run api/__tests__/index-candles-write-pglite.test.ts api/__tests__/settle-index-candles.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them. Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(scripts): Add the index-candle history module with backup, undo and changed days`.

### Task 4: H1, Schwab's bars from 10-12 to the switch

**Files:**
- Modify: `api/_lib/index-candles-settle.ts`.
  - `SettleSessionInput` gains `nullSource?: 'skip' | 'replace'` (default `'skip'`).
  - On `'replace'`, a NULL-source row is planned like an `etf_live` one and counted in `healed`.
- Modify: `api/__tests__/index-candles-settle.test.ts`.
- Create: `scripts/_lib/index-candle-h1.ts` and its test. Add it to `tsconfig.scripts.json`.
- Modify: `scripts/index-candle-history.ts`, adding `h1 --symbol SPX|NDX (--date D | --from D --to D) [--apply]`.

**Interfaces:**
- Consumes:
  - `planSettleSession` (with `nullSource: 'replace'`);
  - `pricehistoryPath`, `parsePriceHistory` (`api/_lib/schwab-minute-bars.ts`);
  - `INDEX_SYMBOLS`;
  - `getSchwabAccessToken` and `readSchwabEnv` (`scripts/_lib/schwab-local.mjs`);
  - Task 3's helpers.
- Produces:
  - `loadSchwabDay(symbol, date, dir): Promise<SettleCandle[] | null>`. It reads `<main checkout>/docs/tmp/spx-candle-repair/schwab-1m/{SYM}-{date}-schwab1m.json`. It refuses (throws) a file whose `symbol` isn't `$SPX`/`$NDX` for `symbol`, or whose `date` isn't `date`, and returns null when there is no file.
  - `fetchSchwabDay(symbol, date): Promise<SettleCandle[]>`. One minute `/pricehistory` call (`needExtendedHoursData=false`). It saves the answer first as a new file in the same format (`fetchedAt`, `source: "schwab pricehistory minute 1"`), written `wx`.
  - `planH1Day(sql, { symbol, date, bars }): Promise<{ plan: SettleSessionPlan; handCheck: Array<{ minuteEt: string; stored: number | null; schwab: number }> }>`, where `handCheck` is 2 rows: the open minute and the day's highest-close minute.
- **Days:** trading days in `[2026-10-12, floor)`. The saved files cover 10-12 → 12-04. 12-07 and 12-08 are fetched, inside Schwab's window (about 48 days, so before late January).
- **ETF bars** for trust and volume come from `etf_candles_1m` (SPY for SPX, QQQ for NDX).
- **Volume** is the ETF bar's (`volumeFor`).
- **Write:**
  - `backupIndexDay(kind 'h1')`;
  - `writeIndexRows(plan.rows, { fence: HISTORY_FENCE, writer: 'history-h1' })`;
  - `commitManifest`.
  - An incomplete day writes nothing. The run lists the day with `missing`, `untrusted` and `haltMinutes`, and exits 1.

- [ ] **Step 1: Write the failing tests:**
  - settle: `it('replaces a NULL-source row when nullSource is replace')`; `it('still skips NULL-source rows by default')`.
  - h1:
    - `it('drops the 16:00 ET bar of a 391-bar file')`;
    - `it('plans a half day (11-27) as 210 rows and writes no post-close bar')`;
    - `it('refuses a file for another symbol or date')`;
    - `it('fetches and saves a day with no file')` (fetch mocked);
    - `it('fails the day and writes nothing when the Schwab fetch errors')`;
    - `it('writes nothing for an incomplete day')`.
  - pglite apply:
    - `it('replaces NULL rows with schwab rows, logged as history-h1')`;
    - `it('takes the ETF volume')`;
    - `it('leaves pr and po rows alone')`;
    - `it('re-run writes nothing')`.
- [ ] **Step 2: Run** `npm run test:scripts -- scripts/_lib/index-candle-h1.test.ts` and `npx vitest run api/__tests__/index-candles-settle.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(scripts): Add H1, Schwab's bars for the days before the switch`.

### Task 5: H5, final ETF bars over frozen partials

**Files:**
- Create: `scripts/_lib/etf-candle-refresh.ts` and its test.
- Modify: `scripts/index-candle-history.ts`, adding:
  - `h5-days`, which lists partial days;
  - `h5 --ticker SPY|QQQ (--date D | --from D --to D) [--apply]`.

**Interfaces:**
- Consumes: `fetchUwCandles` (`scripts/_lib/candles-backfill.mjs`), Task 3's helpers, `writeIndexRows`.
- Produces:
  - `partialDays(sql): Promise<Array<{ ticker: 'SPY' | 'QQQ'; date: string; partial: number }>>`: per ticker and ET day, the count of bars with `inserted_at < timestamp + interval '1 minute'`. Days with none are left out. The 11-27 measurement expects 04-28 → 10-26.
  - `planEtfDay({ stored, final }): { upserts: EtfRow[]; unchanged: number }`. It plans the regular-session bars whose OHLC or volume differs, plus the ones missing.
- **Per day, in this order (Global Constraints' write order):**
  1. Back up the differing stored ETF rows to their own JSONL, read back.
  2. Call `backupIndexDay(kind 'h5')` for the mapped index symbol's `r` rows, with `extra: { etfTicker, etfBackup, etfInsertedMinutes }`. That writes the manifest. `etfInsertedMinutes` are the ETF minutes with no stored bar.
  3. `INSERT … ON CONFLICT (ticker, timestamp) DO UPDATE` the planned ETF bars, in batches of up to 500 with `unnest`.
  4. Update the index rows' `volume` to the final ETF volume where it differs, through `writeIndexRows(…, { fence: 'TRUE', writer: 'history-h5' })`. A volume-only change is logged but is not a revision (spec §1). Every other column, `source` included, is written back as stored.
  5. `commitManifest`.
- **Undo for `h5`:** add it to `undoHistory` (Modify `scripts/_lib/index-candle-history.ts`). It restores the ETF backup rows, deletes `etfInsertedMinutes` from `etf_candles_1m`, then restores the index rows as the other kinds do.
- **Done means a re-run plans 0 upserts.** H5 never changes `inserted_at` (`ETF_TARGET.columns` has none), so `partialDays` lists a day before and after its refresh. The read-back is a dry run over the same days that plans 0 upserts.
- Create: `scripts/_lib/candles-backfill.d.mts`, declaring the exports these tasks import. Add the new `.ts` file to `tsconfig.scripts.json`.

- [ ] **Step 1: Write the failing tests:**
  - `it('finds a day with a bar stored before its close')`;
  - `it('plans only bars that differ')`;
  - `it('skips the day and writes nothing when the UW fetch fails')`;
  - pglite:
    - `it('overwrites a partial bar and leaves equal bars alone')`;
    - `it('gives the index rows the final ETF volume, keeping their source')`;
    - `it('writes the manifest before the first ETF write')`;
    - `it('undo restores ETF bars and index volumes and deletes inserted ETF bars')`;
    - `it('re-run plans 0 upserts')`.
- [ ] **Step 2: Run** `npm run test:scripts -- scripts/_lib/etf-candle-refresh.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(scripts): Add H5, final ETF bars over frozen partials`.

### Task 6: H2, one fitted ratio per earlier live day

**Files:**
- Create: `scripts/_lib/index-candle-h2.ts` and its test.
- Modify: `scripts/index-candle-history.ts`, adding:
  - `h2-days --symbol S --spots <dir>`;
  - `h2 --symbol S (--date D | --all) --spots <dir> [--apply]`.

**Interfaces:**
- Consumes:
  - `prepareRefitDay` (Task 2's refit module);
  - `readSpots`, `FIT` and `levelCheck` (`index-candle-fit.mjs`);
  - `loadSchwabCloses` and `fetchSchwabDailyCandles` (`candles-backfill.mjs`), for the close and the daily high and low;
  - Task 3's helpers.
- Produces `h2Days(sql, { symbol, manifestDir, spotsDir }): Promise<Array<{ date: string; liveRows: number; hasSpots: boolean }>>`.
  - It returns the trading days before 2026-10-12 with any `r` row whose id is in no committed repair or refit manifest's `insertedIds` and whose `created_at` is outside `SUMMER_BACKFILL_WINDOW`.
  - Those are the live cron's rows. The mixed days (SPX 04-10, 07-22, 09-21) are listed because they hold some. NDX 07-29 is not listed: its rows came from the summer backfill.
  - `hasSpots` says whether `spotsDir` holds the day's price file. The export step uses it: SPX also needs 04-13 → 05-01, which spec §5 misses.
- **Per day, before any write, each check skips the day with its reason and leaves the rows:**
  - a committed `h4` manifest for the day (`changedDays`): refused, so a re-run never undoes a clip;
  - the fit gates;
  - the regular-bar count equal to `cashSessionMinutes`;
  - the level check.
- **Rows:** `prepareRefitDay`'s mapped rows filtered to `market_time = 'r'`. It maps every session, and H2 writes regular rows only.
- **Write:**
  - `backupIndexDay(kind 'h2', extra: { ratio, closeRatio, priceSource })`, with `priceSource` either `tape` or `parity`;
  - the final ETF bars times the fitted ratio, `source 'etf_fit'`, volume the ETF bar's, written with `writeIndexRows(…, { fence: HISTORY_FENCE, writer: 'history-h2' })`;
  - `commitManifest`.
- A stored `r` row at a minute the day's new rows don't cover is listed in the report and left alone.
- Create: `scripts/_lib/index-candle-fit.d.mts` and `scripts/_lib/index-candle-refit.d.mts`, and extend `candles-backfill.d.mts` with `loadSchwabCloses` and `fetchSchwabDailyCandles`. Add the new `.ts` file to `tsconfig.scripts.json`.

- [ ] **Step 1: Write the failing tests:**
  - `it('lists a day with live rows')`; `it('skips a day fully refit')`; `it('lists a mixed day')`; `it('skips a summer-backfill day')` (fixture manifests in a temp dir);
  - `it('flags a day with no price file')`;
  - `it('skips a day that fails a gate and keeps its rows')`;
  - `it('requires parity for NDX')`;
  - `it('refuses a clipped day')` (a committed `h4` manifest);
  - `it('skips the day and writes nothing when the UW fetch fails')`;
  - pglite:
    - `it('writes etf_fit rows logged as history-h2')`;
    - `it('leaves pr and po rows alone')`;
    - `it('re-run writes nothing')`;
    - `it('never overwrites a schwab row')`.
- [ ] **Step 2: Run** `npm run test:scripts -- scripts/_lib/index-candle-h2.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(scripts): Add H2, one fitted ratio for each earlier live day`.

### Task 7: Classify `source`

**Files:**
- Create: `scripts/_lib/index-candle-classify.ts` and its test.
- Modify: `scripts/index-candle-history.ts`, adding `classify --symbol S [--apply]`.

**Interfaces:**
- Produces `classifyRows(rows: Array<{ id: number; createdAt: string }>, insertedIds: ReadonlySet<number>): Map<number, 'etf_fit' | 'etf_live'>`, following the rulings above with `SUMMER_BACKFILL_WINDOW` (Task 2). `insertedIds` is the union over committed repair and refit manifests in the main checkout's `docs/tmp/spx-candle-repair/`.
- **Scope:** `r` rows with `source IS NULL` and `date` before the floor.
- **Write:**
  - back up `(id, source)` per day, read back;
  - write a manifest of `kind 'classify'`;
  - `UPDATE index_candles_1m SET source = v.source FROM unnest(...) v(id, source) WHERE index_candles_1m.id = v.id AND index_candles_1m.source IS NULL`, in batches of up to 500;
  - `commitManifest`.
- **Undo for `classify`:** add it to `undoHistory` (Modify `scripts/_lib/index-candle-history.ts`). It sets the backed-up ids back to NULL.
- Add the new `.ts` file to `tsconfig.scripts.json`.
- The dry run prints counts per day and class, and 2 sample ids per class.

- [ ] **Step 1: Write the failing tests:**
  - `it('classifies a manifest-inserted row as etf_fit')`;
  - `it('classifies a summer-backfill row as etf_fit')`;
  - `it('classifies any other row as etf_live')`;
  - pglite:
    - `it('touches only NULL rows')`;
    - `it('re-run writes nothing')`;
    - `it('undo restores NULL')`.
- [ ] **Step 2: Run** `npm run test:scripts -- scripts/_lib/index-candle-classify.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(scripts): Classify the source of pre-switch index bars`.

### Task 8: H4, clip `etf_fit` wicks to the official range

**Files:**
- Create: `scripts/_lib/index-candle-clip.ts` and its test.
- Modify: `scripts/index-candle-history.ts`, adding `h4 --symbol S (--date D | --all) [--apply]`.

**Interfaces:**
- Produces `clipDay(rows: StoredBar[], day: { high: number; low: number }): { rows: StoredBar[]; clipped: number; faults: Array<{ minute: number; side: 'high' | 'low' }> }`.
  - A row is clipped only when its open and close are both inside `[day.low − 0.01, day.high + 0.01]`. Then `high = min(high, max(day.high, open, close))` and `low = max(low, min(day.low, open, close))`, so the wick never ends inside the body.
  - A body outside the range is a fault: reported, not clipped.
  - Add the new `.ts` file to `tsconfig.scripts.json`.
- **Days:** dates with `source = 'etf_fit'` `r` rows, before the floor.
- **The official range** comes from Schwab's daily bar: one `fetchSchwabDailyCandles` call per symbol per run, so the Schwab guard applies.
- **Write:** `backupIndexDay(kind 'h4')`, then `writeIndexRows(changed rows, { fence: CLIP_FENCE, writer: 'history-h4' })`.

- [ ] **Step 1: Write the failing tests:**
  - `it('clips a high wick above the day high')`;
  - `it('clips a low wick below the day low')`;
  - `it('reports a body above the day high as a fault and leaves it')`;
  - `it('treats a body within 0.01 pt as inside')`;
  - `it('never clips a wick inside the body')`: day high 7000.00, open 7000.008, high 7001.50, close 6999.90 gives high 7000.008;
  - pglite:
    - `it('writes only changed etf_fit rows, logged as history-h4')`;
    - `it('never touches a schwab row')`.
- [ ] **Step 2: Run** `npm run test:scripts -- scripts/_lib/index-candle-clip.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(scripts): Add H4, clip fitted wicks to the official range`.

### Task 9: A per-date re-run for vega-spike returns

**Files:**
- Modify: `api/cron/enrich-vega-spike-returns.ts`. Its options become `{ requireApiKey: false, passReq: true }`, with the market-hours gate bypassed when `?date=` is given, the way `build-features.ts:907-911` does it.
  - With `?date=`, it validates the date with `resolveTargetDate` (strictly before today ET).
  - It selects `SELECT id, ticker, timestamp FROM vega_spike_events WHERE date = ${date} ORDER BY id`, with no NULL gate and no 7-day cutoff.
  - It runs `enrichRow` unchanged.
  - Without `?date=`, it behaves as today.
- Modify: its test.
- Modify: `scripts/_lib/rebuild-backup.mjs`, adding `vega_spike_events` to the table allowlist, and that file's test.

- [ ] **Step 1: Write the failing tests:**
  - `it('re-enriches every spike of a past date')`;
  - `it('rejects a date that is today or later')`;
  - `it('reports failure when the date read fails')`;
  - `it('keeps the default pending query without a date')`;
  - backup: `it('backs up vega_spike_events')`; `it('restores vega_spike_events from its backup')`.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Gate and commit:** `feat(cron): Re-run vega-spike returns for a past date`.

---

## Runbooks (controller, each step with the owner's OK)

**Pushes:**
- Tasks 1–8 touch only `scripts/` and two `api/_lib` modules. Task 3 also touches the settle cron, so push it after 15:00 CT.
- Task 9 changes a cron, so push it after 15:00 CT and confirm Vercel is Ready before step 7f.
- The branch carried decision 10's commits (`4612c7913`, `16e341358`, `a7d8d32e5`: the prior-session fallback ratio in `api/cron/fetch-spx-candles-1m.ts`, `api/_lib/index-fallback-ratio.ts` and `api/_lib/index-candles-live.ts`), which were the owner's read. That yes came on 2026-12-11 (08:04 CT) and the same changes went to `main` that morning as cherry-picks (`f5104684a`, `f4f4d4a06`, `530d42e65`; the spec's `1602cf22a`; pushed `e0d354a29..fc3143cf4`). The branch was rebased onto `origin/main` at 13:18 CT on 12-11: git dropped the originals as already applied, and no commit of decision 10 is left in its range. Decision 10 is live.
- The rest of the branch (Plan 3) is not pushed and goes after 15:00 CT: Task 3 touches the settle cron and Task 9 a cron, so a push to `main` redeploys Vercel.

**Every write step:**
- a dry run;
- a hand-check of 1–2 rows against the source (Schwab's file, UW's bar, the tape file or the daily bar);
- the owner's OK;
- `--apply`, run with a 10-minute timeout or in the background, never the tool's default: a run killed part-way has already printed every day it finished, manifest included, but the day in flight may have written without committing;
- `changed-days`, run after each `--apply`: if it prints a NOTE, a run never committed. Undo that manifest (`undo <manifest> --apply`) and re-run the day before going on. A re-run that says STRANDED, or exit 1, is the same thing found a second way;
- a read-back.

**Timing:**
- No writes on weekdays 08:15–15:30 CT.
- Schwab-fetching steps (H1 on 12-07 and 12-08, the H4 daily bars, and the H2 level check) and the cone rebuild run only outside weekdays 13:00–22:59 UTC (7:00 AM–4:59 PM CT, or 8:00 AM–5:59 PM in daylight time), so after 17:00 CT on weekdays (during CST) or at weekends.
- No Neon SQL from 18:00 to 05:00 CT: Neon sleeps then, and nothing in the CLI stops at 18:00, so the operator does. With the Schwab window, an H2 or H4 run on a weekday in CST starts only 05:00–07:00 or 17:00–18:00 CT (both call Schwab, a dry run included), so `h2 --all` goes on a weekend, in the daytime.
- A step that stops on a guard or an incomplete day is reported, not forced.

1. **H1** (Task 4), per symbol, `--from 2026-10-12 --to 2026-12-08`.
   - Read back, per day: `r` rows with `source = 'schwab'` = `cashSessionMinutes` minus the listed halt minutes; revisions with `writer = 'history-h1'`.
   - Expect 11-27 at 210.
   - A day that prints INCOMPLETE and was read from a saved file: the line names the file (every run reads it, a short Schwab answer included). If Schwab sent too few bars, delete the file and re-run; the run then fetches the day again. If the answer is whole and the day is still INCOMPLETE, the gap is Schwab's: report the day.
2. **H5** (Task 5).
   - `h5-days` confirms the partial range, expected 04-28 → 10-26.
   - Then `h5` per ticker over it.
   - Read back:
     - a dry run of `h5` over the same days plans 0 upserts, and prints each as `nothing to write` (`h5-days` keeps listing them, because `inserted_at` doesn't change);
     - the index volumes equal the ETF volumes on those days.
3. **H2** (Task 6).
   - `h2-days` per symbol lists the days.
   - For each day with `hasSpots: false`, first check R2 holds its tape. `landed_days()` is a method of `TapeReader` (`scripts/_tape_reader.py`) and needs an R2 client, so it is not a command. `scripts/enrich_lottery_outcomes.py` calls it through `landed_dates(reader)` inside `with r2_reader() as reader`, after `load_env()`; this one line does the same for the dates given (run it from the main checkout `F:/dev/strike-calculator`, since `load_env` reads that checkout's `.env.local`; it only lists R2 keys; don't run it from a worktree):
     `ml/.venv/Scripts/python.exe -I -c "import sys, contextlib; sys.path.insert(0, 'scripts'); import enrich_lottery_outcomes as e; e.load_env(); s = contextlib.ExitStack(); landed = e.landed_dates(s.enter_context(e.r2_reader())); s.close(); print(*[d + (' landed' if d in landed else ' NOT landed') for d in sys.argv[1:]], sep=chr(10))" 2026-09-15 2026-09-16`
     Then run `F:/dev/strike-calculator/ml/.venv/Scripts/python.exe -I scripts/verify_index_candle_repair.py --symbol S --date D --export-spots <main checkout>/docs/tmp/spx-candle-repair/spots/`. A date with no tape, or one that exits 2, is listed and keeps its rows.
   - Then dry-run `h2 --all`. Every skip is listed with its reason.
   - Hand-check two days' fitted ratios against their tape.
   - Apply per symbol.
   - After undoing an h1 or h2 day, re-run `classify` for the symbol: the undo puts the day's rows back with a NULL `source`, and H4 skips NULL-source rows.
4. **Classify** (Task 7), per symbol.
   - The dry run's per-day counts go to the owner before the apply. A day of `etf_live` rows before 2026-02-25, or with rows from a backfill other than 11-06's, means the rules missed a source. It stops for a ruling.
   - The dry run doesn't show when a NULL-source row was created, so check it with a read-only query per symbol, before the dry run's counts go to the owner. Over 50 rows made in one minute is a bulk write (a backfill) whose source the rules must know; 11-06's is the one expected:
     `SELECT symbol, date_trunc('minute', created_at) AS made, count(*) AS n FROM index_candles_1m WHERE market_time = 'r' AND source IS NULL AND date < '2026-12-09' GROUP BY symbol, date_trunc('minute', created_at) HAVING count(*) > 50 ORDER BY symbol, made;`
     (`2026-12-09` is `readSwitchFloor`'s date; read it from the CLI's refusal if it has moved.)
   - Read back: no `r` row before the floor has a NULL `source`.
5. **H4** (Task 8), `--all` per symbol.
   - Read back: no `etf_fit` minute is outside its daily range except the listed faults.
   - Faults go to the owner, as ratio faults.
6. **Lottery spots** (Plan 2 Task 3 live, H1 done):
   - `repair-index-candle-placeholders.mjs --lottery-spots` dry run, then `--apply`. It is Runbook B's scope and undo (Plan 11-25 `:726`).
   - Report `no_bar`, `stale_bar` and `no_longer_pass`.
7. **Rebuilds (§8),** over `changed-days --kinds h1,h2,h4,h5`, per output.
   - Back up every table first: `node --env-file=F:/dev/strike-calculator/.env.local scripts/rebuild-backup.mjs --backup <table> --dates <list>`, at most 62 dates a call, never today. `ws_gamma_setup_fires` is the exception: one date per backup (7d).
   - **a. `training_features` dark-pool columns:**
     - `GET /api/cron/build-features?date=D` with `Authorization: Bearer $CRON_SECRET`, for changed days with SPY dark-pool prints;
     - each answer must have `status: 'success'`, `featuresBuilt: 1`, and both `dpKept` and `dpReadFailed` arrays without D. A day in `dpKept` is listed: its candles are short of `cashSessionMinutes`.
   - **b. `day_embeddings`,** for changed days from the first Neon-built row on. The plan's research puts the archive's last row at 04-17 and the first nightly row at 04-20; the spec says "from 04-17 on". Settle it first with a read-only query, `SELECT symbol, MIN(date), MAX(date) FROM day_embeddings GROUP BY symbol`, and start after the last archive (`ES`) row, so no archive row is overwritten:
     - `embed-yesterday?date=D` with `status === 'success'`, then `fetch-day-ohlc?date=D` with `targetDate === D`;
     - a `skipped` answer is a stop. A day short of bars answers `skipped`, so expect a stop on the days H2 refused: leave those days out of the list, or take each to the owner.
   - **c. `flow_regime_0dte_daily`:** `node --import tsx --env-file=… scripts/backfill-regime-0dte.ts --from A --to B`, compare the printed rows, then `--apply`, on changed SPX days.
   - **d. `ws_gamma_setup_fires`,** changed SPX days through 2026-05-26 with fires:
     - back up `ws_gamma_setup_fires` **one date per backup** (`--dates D`). `--null-gamma-returns` checks its backup against that one date's live fires and refuses a backup that covers other dates (`rebuild-backup.mjs:645-697, 860-885`);
     - per date, `scripts/rebuild-backup.mjs --null-gamma-returns --date D --backup-file <that date's backup> --apply`, then `scripts/backfill-gamma-setup-fires.ts --outcomes-only --from D --to D`. It has no `--apply`: it writes unless `--dry-run`;
     - then `--context-only --dry-run --from A --to B` and `--context-only --from A --to B`.
   - **e. `cone_breach_events`:** `scripts/rebuild-cone-breaches.ts --since A --until B --backup-dir <main checkout>/docs/tmp/cone-breach-rebuild`, then one date's plan with `--apply --plan F`, then `--apply --all --plan F`.
   - **f. `vega_spike_events`:** H5 days with spikes, `enrich-vega-spike-returns?date=D` (Task 9). Each answer must show `skippedNoCandles` 0; otherwise that spike kept its old returns, and the day is listed for the owner.
   - **Kept** (decision 2): gamma fires, live lottery fires and their spots, analyses, `periscope_grades`, `periscope_analyses.realized_*`.
8. **Close-out:** a short report to the owner covering the days changed per step, the skips and faults, and the manifests' folder. Update the spec's status line.

## Review history

- **12-08, spec-reviewer pass on this plan: "revise"** (1 blocker, 5 should-fix, 10 minor; all author findings). Settled here:
  - H2 writes `r` rows only, so `pr`/`po` rows outside the backup are never touched (finding 1);
  - H5 writes its manifest before any write, and its undo also deletes inserted ETF bars (2);
  - H5 is done when a re-run plans 0 upserts (3);
  - the new files are type-checked, with `.d.mts` declarations (4);
  - undo dispatches on `kind`, and Tasks 5 and 7 add theirs (5);
  - R4 failure tests: Schwab and UW errors, a rejected write, a backup that doesn't read back (6);
  - one gamma backup per date (7);
  - the summer-backfill day out of H2 (8);
  - the clip never crosses the body (9);
  - Task 1's regression case and message change (10);
  - the split's mock path and shared helpers (11);
  - the guard re-checked each day with no `now` parameter (12);
  - non-`r` rows at planned minutes backed up (13);
  - H2 refuses a clipped day (14);
  - the embeddings start date by query (15);
  - the 11-27 counts (16).
