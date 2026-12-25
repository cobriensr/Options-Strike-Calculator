# ETF tide history repair (2026-12-16)

Raw market readings in this document are illustrative; aggregate statistics are real.

Status: rev 3, 2026-12-16. Two adversarial reviews (the cap), and every author finding is settled. **DONE 2026-12-17 02:09 CT: Phases A–D built, pushed and run on production; every check passed (see "As built" under Phases C and D).**

- Rev 1 moved the early start-labelled rows to window-end labels; rev 2 replaces them (decision D1).
- Rev 3 adds:
  - the protected days for anything UW can't serve;
  - an undo that can't mix conventions;
  - Phase D as its own tool;
  - D2 asked before Phase A.

**Goal:** give `flow_data`'s `spy_etf_tide` and `qqq_etf_tide` real values under one label rule (window end) on every trading day from 2026-02-11 through the last finished day. Then repair the offline features that read those rows.

**Implements:** `docs/superpowers/specs/live-data-integrity-2026-11-06.md`. It covers the ETF tide parts of P2.1 and P2.5 and the ETF parts of P2.4. The rest of P2.1 (`zero_dte_index` and the greek-flow history) and the fire ETF diffs in P2.4 stay open.

## Where the data stands (read-only SQL on production, 2026-12-16 ~19:40 CT)

The trading days run 02-11 → 12-15. The calendar is weekdays minus `src/data/marketHours.ts`'s 2026 closures; 11-27 is a half day. Here are the ETF tide rows of both sources, per day:

| Kind of day | Days | Dates | Same-day rows | Previous session's rows stored under this date ("wrong-day") |
| --- | --- | --- | --- | --- |
| Start-labelled real | 27 | 02-11 → 03-23 (except 02-23, 03-02), and 04-01 | 4,212, all real, 09:30 … 15:55 ET | 0 |
| None | 34 | 02-23, 03-02, 07-23 → 09-04 | 0 | 0 |
| Mixed zero and real | 6 | 03-24 → 03-31 | 936 (918 real, 18 zero) | 10 |
| All zero | 120 | 04-02 → 11-06 | 18,720, all `ncp = npp = net_volume = 0` | 18,720 |
| End-labelled real | 26 | 11-09 → 12-15 (11-27 ends 13:00) | 3,984 | 0 |

That is 42,598 rows dated on or before 11-06, every one of them written before the P0.1 deploy (11-07).

How the live `fetch-etf-tide` cron wrote them (added in `1031d94b0`, 03-23; first ran 03-24):

- **Until 04-01**, it stored only the newest window on each run (`storeLatestCandle`, `|| 0`, DO NOTHING). So the 03-24 → 03-31 rows are snapshots taken during the window, not each window's final minute.
- **From 04-01** (`c86a15ff5`), it stored every window on each run (`sampleTo5Min`, `storeAllCandles`). That made two sets of rows per day D:
  - the 09:27 ET run, before UW rolled over, wrote the previous session's complete, final windows under D. These are the "wrong-day" rows, start-labelled. Spec F2: they match UW `date=` 78/78;
  - the later runs froze D's own grid at zeros.
- **Before 03-24**, the rows come from backfills.

So for 04-02 → 11-06, each day's wrong-day rows are the only stored copy of the previous session's real values.

Why it matters:

- The Rule 8 rescores (`docs/superpowers/specs/2026-12-14-rule8-rescore-numbers.md`) scored the ETF tides on only 41–45 days, depending on the frame.
- `training_features`' ETF columns are 0 on 120 days (spec F15) and NULL on the days with no same-day rows.

## Code facts this plan rests on

- **`toEtfTideRows`** (`scripts/_lib/flow-data-backfill.mjs`):
  - It drops unusable minutes first, then keeps the last usable minute of each 5-minute window, stamped at the window START (`windowStart`). If a window's own last minute is unusable, it stores an earlier minute's value. A test pins that ("Minute 3 is now the last good row", `flow-data-backfill.test.mjs`).
  - Its writes are DO NOTHING, and each insert is appended to `flow_data_revisions` under `backfill-etf-tide`.
  - The headers of this file and of `scripts/backfill-etf-tide.mjs` say not to run it for ETF tide yet.
- **`closedBucketsOf`** (`api/_lib/closed-buckets.ts`, the live writer through `closedBuckets`):
  - It stores a bucket only if that bucket's own last minute is present and usable (`last.ms >= endMs - MINUTE_MS`, then `parseValues`). It never substitutes an earlier minute.
  - It stamps the bucket at its END and keeps only the ET session up to `sessionCloseMinutes(day)` (13:00 on a half day).
- **`backfill-etf-tide.mjs`** has `--dry-run`, refuses to start 08:15–15:30 CT on a weekday, and has no overnight guard. UW answers `?date=<today>` with zeros (comment in `api/cron/fetch-etf-tide.ts`).
- **`flow_data_revisions`** has no unique key and no foreign key, and its revisions outlive Tier 2 deletes. Its seed copied every ETF row with `seen_at = created_at`. Only writers and `api/cron/backup-tables.ts` read it today. A grep of `api/`, `scripts/`, `ml/src/`, `sidecar/` and `nightly/` finds no as-of reader.
- **`scripts/repair-flow-sign.ts`** (logic in `scripts/_lib/flow-sign-repair.ts`):
  - It writes exact values, NULL included, for `flow_agreement_t1/_t2`, `etf_tide_divergence_t1/_t2`, `day_labels.flow_was_directional` and `label_completeness`. It computes them with the build's own functions on each date's stored `flow_data` rows, with a dry-run plan file, `--apply --plan`, a backup, `--undo-file` and `--include-drift`.
  - It refuses to run 18:00–05:00 CT.
- **The 8 raw ETF feature columns** (`spy_etf_ncp_/npp_`, `qqq_etf_ncp_/npp_` at t1 and t2):
  - The build writes them through `findNearestCandle` (`api/_lib/build-features-flow.ts`) and `upsertFeatures`, which COALESCEs every column (`api/_lib/build-features-upsert.ts`).
  - `build-features?date=` re-runs the whole build for a date, including UW fetches. A stored value whose new value is NULL is kept.

## Phases

Every phase that reads or writes production runs at 05:00–08:15 or 15:30–18:00 CT on a weekday, or 05:00–18:00 CT on a weekend. Neon sleeps 18:00–05:00 CT (`NIGHT_START_HOUR_CT` / `NIGHT_END_HOUR_CT` in `api/_lib/futures-night.ts`), and the backfill avoids the crons' hours.

### Phase A: the live writer's bucket rule in the backfill (code; no production access)

Asked before it starts: D2 (the label rule), because this phase builds it in.

- `scripts/_lib/flow-data-backfill.mjs`, `toEtfTideRows`, takes the live writer's rule:
  - a bucket is stored only if its own last minute is present and usable, with that minute's values. A bucket whose last minute is unusable or missing gets no row and is counted in a new `missingBuckets` field of the day's result;
  - `dropped` keeps its meaning: UW rows left out as unusable or outside the session. A rejected bucket's usable earlier minutes are not counted anywhere, as in the live writer;
  - the stamp is the bucket END (start + 5 minutes);
  - only minutes inside the ET session [09:30, close) count. The close comes from `src/data/marketHours.ts` (`getMarketCloseHourET`, which `sessionCloseMinutes` also reads). That file has no imports, so plain Node can import it;
  - the writes stay DO NOTHING with the revision log;
  - lift the ETF tide warning in the file header, and keep the `zero_dte_index` one.
- **Re-implement the rule; don't import `closedBucketsOf`.** Under plain `node`, which `backfill-etf-tide.mjs` and the test file's child-process tests use, importing `api/_lib/closed-buckets.ts` fails with `ERR_MODULE_NOT_FOUND`, because its `.js` imports don't resolve to `.ts`. Parity is proved in vitest instead, which resolves them.
- `scripts/backfill-etf-tide.mjs`: update the header to match.
- Tests in `scripts/_lib/flow-data-backfill.test.mjs`:
  - a normal day: 78 rows, 09:35 → 16:00;
  - a half day: 42 rows, last at 13:00;
  - pre-open and post-close minutes dropped and counted;
  - input out of time order;
  - a bucket whose last minute has a null premium: no row;
  - a bucket whose last minute is missing: no row;
  - **parity:** on one fixture holding all of these cases, `toEtfTideRows` gives exactly the keys and values of `closedBuckets` with a `now` after that day's close.
  - Existing tests that change with the rule:
    - "Minute 3 is now the last good row";
    - the two `toEtfTideRows` tests whose fixture rows sit 5 minutes apart (about lines 248 and 268), which would return no rows now;
    - the `CASES` ETF entry (`answer: tideRows(n, date)`) used by `describe.each(CASES)('processFlowDay: $name')`, whose fixture must give each bucket its last minute.
- Acceptance: `npm run test:scripts` and `npm run review` pass; code review (Full tier).
- **As built (2026-12-16, pushed `a3fc5e25b`, `580ad7dbb`, `40443aec6`):**
  - `toEtfTideRows` returns `{ rows, dropped, missingBuckets }`. `missingBuckets` lists the END-label ISO timestamps of the session buckets with no row. `processFlowDay` is unchanged and doesn't print them.
  - The Full review returned `continue`, with two minor findings, both fixed. Its randomized parity check against `closedBuckets` ran 3,000 trials with 0 mismatches.
  - A day where UW sends session rows but no bucket has a usable last minute now fails as `malformed`.
  - **Deviation:** the ETF tide warning was narrowed, not lifted. Days dated on or before 2026-11-06 still hold window-START rows, and DO NOTHING would keep them beside a refill: only the 16:00 row would land. So the script header and the spec's two status notes hold those days until Phase C's delete, and hold the protected days for good.
  - **For Phase B:** `dropped` mixes other-day, out-of-session and bad-value rows, so the wrong-day check counts other-ET-day rows from the raw UW answer. UW's `?date=` answer shape for old dates (one row a minute) is unchecked. If UW serves 5-minute rows there, every day fails `malformed`, so check it first.

### Phase B: dry run and value checks (read-only)

A one-off read-only script under `docs/tmp/etf-tide-repair/` imports Phase A's `toEtfTideRows`. For each trading day from 02-11 through yesterday ET, both tickers, it fetches UW `/market/{SPY,QQQ}/etf-tide?date=` and maps the answer. It writes nothing to the database.

- **Per mapped day and ticker:**
  - the row count is the session's bucket count (78, or 42 on 11-27). A shortfall is listed with the missing keys (`missingBuckets`);
  - no bucket is all-zero;
  - no 10 or more consecutive buckets carry identical (ncp, npp);
  - **the wrong-day check that can fail:** the count of raw UW rows dropped because they belong to another ET day. A day UW answers with mostly another day's rows is listed;
  - **a copied day:** a day whose mapped series equals another day's (spec F21's class) is listed.
- **Parity on the 26 end-labelled days:** mapped rows against the stored ones, same keys and values. Each difference is listed with its size, since UW restates late prints and the live cron upserts its latest read.
- **Parity on the 119 sets of wrong-day rows (04-02 → 11-06):** each day D's wrong-day rows, shifted +5 minutes, against the mapped rows of the previous trading day. These are complete final sessions, so this is the strongest evidence that the mapping reproduces what the cron stored.
- **Parity on the 27 start-labelled days:** mapped rows against the stored rows shifted +5 minutes. The backfilled days should match. 04-01, written by the live cron, may not.
- **UW coverage:**
  - every day UW answers with no rows, zeros, or a shortfall is listed;
  - each such day X is a **protected day**. Phase C keeps X's same-day rows, and the next trading day's wrong-day rows, which hold X's session. A protected day gets its own follow-up: relabel the wrong-day copy to X, or accept the gap.

It writes its report and the protected-day list to `docs/tmp/etf-tide-repair/`. The owner sees the summary, the parity diffs and the protected days.

### Phase C: replace every pre-P0.1 ETF tide row (owner approval first)

**Code (reviewed and tested):** `scripts/repair-etf-tide.ts`, with its logic in `scripts/_lib/etf-tide-repair.ts` and a pglite test, built on the `repair-flow-sign.ts` pattern:

- **Dry run (`--protected FILE`, the list from Phase B):**
  - counts the rows to delete per day and kind;
  - writes a plan file with the total, the protected list and its expected key set per day;
  - the expected key set is the session's end labels minus the shortfalls Phase B recorded.
- **What gets deleted:** `source IN ('spy_etf_tide','qqq_etf_tide') AND date <= '2026-11-06'`, except:
  - rows dated on a protected day X (that source);
  - the wrong-day rows dated on the trading day after X (that source).
- **`--apply --plan F`:**
  - writes a backup file of every row it will delete, with the apply's start time in its header. An existing file is never overwritten;
  - deletes in one transaction that rolls back unless the deleted count equals F's. The check runs inside the database (for example, a `DO` block with `GET DIAGNOSTICS` and `RAISE`), because the HTTP driver's transaction is non-interactive. A pglite test proves both the rollback and the commit path.
- **`--undo-file B --apply`, in one transaction:**
  - first delete every ETF row dated on or before 11-06 whose `created_at` is after B's apply time (the refill's rows);
  - then restore B's rows, 500 to an INSERT.

  This puts the table back exactly as it was. A partial restore beside refilled rows would mix the two label conventions.
- **`--check --plan F`:** for every trading day 02-11 → yesterday ET and both sources:
  - the day holds exactly F's expected key set;
  - it has no all-zero row and no wrong-day row, except on the protected rows;
  - no row dated ≤ 11-06 and outside the protected rows has a `created_at` before the apply time in the backup header.

  A shortfall recorded in F passes. One not recorded fails and goes to the owner.
- **Guards:** it refuses to run 18:00–05:00 CT, and on weekdays 08:15–15:30 CT.

**As built (Task C, 2026-12-17).** Where the tool differs from the text above:

- **Protection is per date, for both sources** (the brief's ruling). A protected date X keeps:
  - every ETF row dated X;
  - the rows dated on the trading day after X whose timestamp's ET date is X.
- **Dry run flags:** it also takes `--shortfalls FILE` (Phase B's `shortfalls.json`) and writes the plan to `--plan-out`.
- **`--allow-night`** lifts the 18:00–05:00 CT refusal, for the owner's overnight run of 2026-12-16. Nothing lifts the weekday 08:15–15:30 CT refusal.
- **The delete's checks.** The DO block raises, and so rolls back, unless both of these match the backup:
  - the deleted count;
  - a hash of the deleted ids, so a row swapped in or out between the backup and the delete can't pass.
- **A failed apply** counts again before it reports anything:
  - the count is unchanged: the delete rolled back;
  - the count is zero: the delete committed, so keep that backup;
  - any other count: the state is unknown.

  It never calls the backup unused.
- **`--check` needs `--backup B`** as well as `--plan F`, because the apply time comes from B. It fails when the plan's `until` is earlier than the cutoff, because days it never read would otherwise pass.
- **The refill.** The real run refills 02-11 → 11-06 only, per the owner's approval. Days after 11-06 keep their live rows, and `--check` still covers them.

**The run, after the owner's yes:**

1. `--apply` with the plan file. Today's count is 42,598.
2. Refill: `node --env-file=.env.local scripts/backfill-etf-tide.mjs --from … --to …`, once for each run of consecutive days between protected days, from 02-11 to yesterday ET. A protected day is never refilled, so its kept rows never sit beside end-labelled ones. DO NOTHING fills the emptied days, and only missing keys on the end-labelled ones.
3. `--check --plan F`. A day that fails goes to the owner, not to a retry loop.

**Revision log.** The delete and the undo's restore are listed in spec P0.8 as exempt one-shot repairs. The seed already holds every deleted value, and the restore writes those same rows back. The spec also records that, for ETF tide dated on or before 11-06, the `seed` revisions carry window-START labels (and zeros on the zero grid). A future as-of reader must skip them there. None exists today.

### Phase D: repair the offline features that read those rows

Two tools, one per kind of column.

**The 8 raw ETF columns: a new tool.**

- Files: `scripts/repair-etf-features.ts`, with its logic in `scripts/_lib/etf-feature-repair.ts` and tests.
- It doesn't extend `flow-sign-repair.ts`, for two reasons:
  - that tool's model (`decide(stored, oldRule, newRule)` with kinds unchanged / sign-rule / drift / skipped) has no "old rule" for a raw value;
  - adding columns to its `TRAINING_COLUMNS` would change `RowSchema`, a strict object that `BackupSchema` uses to parse undo files. The 12-14 backups (4-column rows) would stop parsing, and the shipped flow-sign repair could no longer be undone.
- **Shared code, not a copy.** Extract the per-checkpoint ETF lookup from `engineerFlowFeatures` (`api/_lib/build-features-flow.ts`) into a pure exported function that the build and the tool both call, so the two can't diverge. This is an `api/` change that deploys. It's behaviour-neutral, and the existing build-features tests cover it.
- **The tool's shape:**
  - it computes each date's 8 values from the stored `flow_data` rows and writes them as they are, NULL included;
  - one kind per change: unchanged, or `refilled` (the stored value differs from the value computed on the repaired rows);
  - otherwise the `repair-flow-sign.ts` pattern: dry run and plan file, `--apply --plan`, backup, `--undo-file`, refusing 18:00–05:00 CT;
  - it updates existing `training_features` rows only and creates none.

**The derived columns: the existing tool, unchanged.** `repair-flow-sign.ts --until 2026-11-06 --include-drift` rewrites `flow_agreement_*`, `etf_tide_divergence_*`, `day_labels.flow_was_directional` and `label_completeness`. A change that comes from the refilled rows is exactly its `drift` kind.

**The run:**

1. Dry-run both tools.
2. The owner sees both plan files' per-column counts.
3. Apply the raw tool first, then `repair-flow-sign`.
4. Check that no ETF column is still 0 on a date whose repaired `flow_data` has a row at that checkpoint.

`day_labels` rows exist only on dates with a `mode = 'review'` analysis (`extractLabelsForDate`). The tool updates the rows that exist and creates none.

**As built and run (2026-12-17).**

- **The code.** `scripts/repair-etf-features.ts`, with its logic in `scripts/_lib/etf-feature-repair.ts`, computes through `flowCheckpointValues`, now exported from `api/_lib/build-features-flow.ts`. The build calls the same function, so the two can't diverge.
  - Each apply chunk is one DO block, guarded on the before-values, which raises unless every row was updated.
  - The backup holds both the before- and after-values, so the undo guards on the after-values.
  - `repair-flow-sign.ts` gained `--allow-night`.
  - Pushed as `cc790f0cc..27a3ad7db`.
- **The overnight runs, approved by the owner on 2026-12-16.**
  - **Phase C.** The dry run counted 42,598 rows. The apply at 07:11:08Z deleted all 42,598 in one transaction. The refill of 02-11 → 11-06 took 187 of 187 days and stored 29,172 rows. `--check` found all 214 days 02-11 → 12-16 exact, with 33,312 keys.
  - **Raw columns.** The dry run found 187 rows to refill, all dated 02-11 → 11-06, and 27 unchanged, all after 11-06. Before the repair, 120 of those 187 rows held zeros and 34 held NULLs. The apply wrote 187 of 187, and a new dry run found 0 to refill.
  - **Derived columns.** `repair-flow-sign --include-drift` applied 2026-11-06 first (1 row), then the rest with `--all` (160 rows: 157 `training_features`, 3 `day_labels`). A new dry run planned 0 rows.
  - **Step 4.** Of 1,712 ETF cells (214 dates × 8 columns), 0 are zero and 0 are NULL.
- **The backups.** Every backup and plan file is copied to the main checkout at `docs/tmp/etf-tide-repair-2026-12-17/`, because removing the worktree deletes its ignored files.
- **The look-ahead the labels caused.** Before the repair, the 10:00 ET features held the bucket that STARTS at 10:00. On 02-11, SPY's `ncp_t1` was UW's 10:04 minute, 35,000,000. The repaired value is the 09:59 minute, 37,000,000.

**Not here:**

- Re-deriving `lottery_finder_fires.spy_etf_diff` / `qqq_etf_diff`. That waits on the spec's open question 3 (Take-It). Live scoring stays pinned to 0 (`featuresForLottery`).
- Re-scoring Rule 8's ETF lines on the repaired days. That's a follow-up the owner reads, because the analyze prompt is theirs.

## Decisions for the owner

D2 is asked first, before Phase A, because Phase A builds the label rule in. D1 and D3 are asked with Phase B's report, before Phase C runs.

- **D1, replace instead of shift.** The spec moves the 02-11 → 03-24 rows to end labels (P2.1, last bullet). This plan deletes every row dated on or before 11-06 and refills from UW. Why:
  - one mechanism instead of two;
  - no key-moving statement (a single UPDATE collides on the unique key);
  - no question of which days carry start labels;
  - the live-cron snapshots of 03-24 → 04-01 get final values;
  - the seed revisions keep every old value.

  The condition is that Phase B shows UW serves the days and matches the stored rows (the backfilled days and the wrong-day sessions). Any day it can't serve becomes a protected day, kept as it is, with its own follow-up.
- **D2, label rule (spec open question 1).** Window end, the spec's default. The live rows have used it since P0.1, and P2.5 (the summer days) waits on this answer. **Answered 2026-12-16 (owner): window end.**
- **D1 and D3: answered 2026-12-16 23:17 CT (owner: "yes, delete and refill them").** The answer came with Phase B's report.
  - **UW coverage:** 426 of 426 answers were complete, with 0 protected days and 0 shortfalls.
  - **Parity:** 346 of 346 comparisons exact: 52 live, 240 wrong-day and 54 start-labelled.
  - **What was approved:** deleting all 42,598 ETF rows dated on or before 11-06, then refilling 02-11 → 11-06.
- **D3, value checks (spec P1.4).** The rule is that a full write waits for `scripts/check-data-integrity.ts` (P1.1), which was never built. Phase B's checks stand in for it here:
  - zeros, flat lines, other-day rows and copied days;
  - parity against the 26 live days, the 119 wrong-day sessions and the 27 start-labelled days;
  - Phase C's `--check`.

  Building P1.1 stays open.

## Rulings (the author's)

- **R1, scope:** ETF tide only. `zero_dte_index` and greek flow keep the spec's plan, and their backfills keep their warnings.
- **R2, the delete isn't logged as revisions:** spec P0.8 lets a one-shot repair be listed as exempt, and the seed holds the values.
- **R3, the refill stops at yesterday ET,** because UW's same-day answer is zeros. Phase B stops there too.

## Files

- **A:** `scripts/_lib/flow-data-backfill.mjs`, `scripts/_lib/flow-data-backfill.test.mjs`, `scripts/backfill-etf-tide.mjs`.
- **B:** a gitignored script and report under `docs/tmp/etf-tide-repair/`.
- **C:** `scripts/repair-etf-tide.ts`, `scripts/_lib/etf-tide-repair.ts`, its test (pglite).
- **D:** `scripts/repair-etf-features.ts`, `scripts/_lib/etf-feature-repair.ts`, its tests; `api/_lib/build-features-flow.ts` (the extracted function) with its test.
- **Status lines in `docs/superpowers/specs/live-data-integrity-2026-11-06.md`:**
  - **After A:** P1.4's "don't run the ETF tide backfill" is lifted for ETF tide.
  - **With C:** the P0.8 exemptions; P2.1's shift bullet replaced by D1 for ETF tide; P2.5's ETF part covered here. The summer plan's P3.2 ETF tide part also points here.
  - **After D:** P2.4's ETF part is done.

No migration and no new env var. Phase D's `api/` change deploys with the next push; nothing else runs on Vercel or Railway. None of these files is a `nightly` watch path.

## Data dependencies

- **Tables:** `flow_data`, `flow_data_revisions` (read only), `training_features`, `day_labels`.
- **UW:** `/market/{SPY,QQQ}/etf-tide?date=`. Two GETs a day, about 426 for Phase B and about 426 for the refill.
- **Env:** `DATABASE_URL` (`.env.local` points at production) and `UW_API_KEY`.

## Open questions (defaults in force)

1. Nothing is deleted until the owner answers D1–D3 with Phase B's report in hand.
2. If the live-day parity differs beyond late-print drift (for example, a value off by more than 1% on more than a handful of buckets), stop before Phase C and bring it to the owner.
