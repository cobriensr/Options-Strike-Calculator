# Plan: re-derive the lottery fires' ETF tide diffs

**Goal:** every stored lottery fire dated 2026-11-06 or earlier gets `lottery_finder_fires.spy_etf_diff` and `qqq_etf_diff` values rebuilt from the repaired ETF tide rows, using only rows a live detection could have read when the fire happened. Live Take-It scores stay exactly as they are.

**Implements:** `docs/superpowers/specs/live-data-integrity-2026-11-06.md`, P2.4's "Re-derive `lottery_finder_fires.spy_etf_diff`/`qqq_etf_diff` from the repaired rows with the 30-minute as-of rule, batched per date". It also records the answer to that spec's open question 3. It follows `docs/superpowers/plans/2026-12-16-etf-tide-history-repair.md`, whose Phases A to D (done 2026-12-17) repaired the ETF tide rows and left this item open.

## Open question 3: the decision

The owner, 2026-12-17: "go with your recommendations". Taken:

- **Keep the scoring pin.** `PINNED_ETF_DIFF_FEATURE` in `api/_lib/takeit-features.ts` keeps feeding 0 for both features to Take-It, as live scoring has since 2026-04-07. No live score moves, and no file under the owner-read rule changes.
- **Re-derive the stored columns now** (this plan), so research and any later retrain read real values.
- **Retrain or drop at the next Take-It retrain.** That retrain compares, out of sample, a model with and without the two features on the repaired columns. A retrain is a larger question than these two features, so it gets its own decision.
- **`scripts/backfill_takeit.py` stays forbidden** until that retrain decides. It scores with the stored columns and bypasses the pin, so after this repair it would feed real values for every date.

## What the table holds today

Read-only SQL, 2026-12-17 17:28 CT. QQQ matches SPY to within a few hundred rows in every cell.

| Fire dates    | Days | Fires   | SPY diff NULL | SPY diff 0 | SPY diff other |
| ------------- | ---- | ------- | ------------- | ---------- | -------------- |
| 01-02 → 04-06 | 64   | 393,815 | 180,004       | 2,395      | 211,416        |
| 04-07 → 11-06 | 118  | 681,297 | 69,893        | 604,808    | 6,596          |
| 11-09 → 12-17 | 28   | 226,870 | 10,071        | 0          | 216,799        |

- **01-02 → 04-06:** computed from the old start-labelled ETF rows, which carried about 5 minutes of look-ahead. The first `spy_etf_tide` row and the first non-null fire diff are both dated 2026-02-11, so fires before that have no ETF row and stay NULL.
- **04-07 → 11-06:** computed from the all-zero grid (live-data-integrity F17).
- **11-09 onward:** written live by the fixed writer, from rows the repair did not touch. **Not changed by this plan** (see the next section).
- Fires per day: at most 15,964, about 6,200 on average.

## Which rows a fire could see

### The live rule

`fetchMacroSnapshot` in `api/cron/detect-lottery-fires.ts` is called with `asOf = rec.triggerTimeCt`, which is stored as `trigger_time_ct`.

- It reads `flow_data` rows for six sources with `timestamp <= asOf AND timestamp >= asOf - INTERVAL '30 minutes'`, newest first, `LIMIT 200`, and keeps the newest row per source.
- `spy_etf_diff` is `Number(ncp) - Number(npp)` of the newest `spy_etf_tide` row. It is NULL when there is no row, or when the macro query fails (`EMPTY_MACRO`). `qqq_etf_diff` is the same for `qqq_etf_tide`.

### What live actually saw

The query can only return rows that exist when the detector runs:

- An ETF row is labelled with its 5-minute window's end, but written up to about 2 minutes later. `fetch-etf-tide` runs at `:02, :07, …` (`vercel.json`), and `closedBucketsOf` in `api/_lib/closed-buckets.ts` stores a bucket only once its end is 90 s past.
- The detector runs every minute and keeps the first insert of a fire (`ON CONFLICT … DO NOTHING`).

So a fire triggered at 10:30:20 and detected at 10:31 stored the 10:25 row: the 10:30 row was written at 10:32.

Measured with read-only SQL on 2026-12-17:

| Rule                                                                                                                                               | 2026-12-10 (9,250 fires) | All 28 days after 11-06 (226,870 fires) |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | --------------------------------------- |
| Newest row labelled at or before the trigger and written before the fire was inserted (`flow_data.created_at <= lottery_finder_fires.inserted_at`) | 9,250 (100%)             | not run                                 |
| Newest row labelled at or before the trigger (the spec's literal as-of rule)                                                                       | 5,703 (62%)              | 136,006 (60.0%)                         |
| Newest row labelled at least 120 s before the trigger                                                                                              | 8,050 (87%)              | 201,319 (88.7%)                         |
| Newest row labelled at or before the trigger, whose label is at least 120 s (or 130 s) before the fire was inserted                                | not run                  | 188,238 (83.0%)                         |

On 12-10, fixed lags of 90, 150, 180 and 210 s matched 7,509, 7,958, 7,197 and 6,207.

Detection delay (`inserted_at - trigger_time_ct`) is not fixed: 81% of 12-10 fires were inserted within 84 s, but 12% took 300–424 s. Modelling the write as "label + 120 s" against the real insert time (last row of the table) does worse than the fixed lag, because rows are often written later than that schedule implies, at a later `:02/:07` tick.

Of the 681,297 fires from 04-07 to 11-06, 470,166 were inserted within 15 minutes of their trigger (detected live). The rest, and every fire before 04-07, are replays whose `inserted_at` is the replay's time.

### The rule for history (owner decision, 2026-12-17: the 120-s rule)

The refilled rows for dates up to 11-06 were all written on 2026-12-17, and replayed fires carry the replay's `inserted_at`. So the write-time rule can't be used for history. A rule has to stand in for "when the row was written":

- **Default: a row counts for a fire once its label is at least 120 s before the trigger** (`timestamp <= trigger_time_ct - 120 s`, and `>= trigger_time_ct - 30 min`).
  - It reproduces live on 88.7% of the 226,870 live fires, the best of the rules measured.
  - It rarely hands a fire a row that live could not have had yet. It can, when a bucket was written late (UW late, or a slow cron) or a fire was detected within seconds of its trigger. The dry run counts these cases on the live days as their own kind ("history rule picked a newer row than live").
  - The dry run breaks the other misses down: live saw a newer row (late detection), or live stored NULL (a fallback fire).
- Alternative: the spec's literal label rule (row labelled at or before the trigger). It matches live on 60.0%. For about 40% of fires it gives a value from a row written after the fire was detected. Training on that would teach a retrain on fresher data than live scoring can ever have.
- Measured and rejected: "label + 120 s before the real insert time" for live-detected fires, 83.0% (see the table).

**Fallback fires keep NULL.** A fire whose macro query failed stored `EMPTY_MACRO`, so every macro column is NULL: `mkt_tide_diff`, `mkt_tide_otm_diff`, `spx_flow_diff`, `zero_dte_diff` and both ETF diffs. Live never had an ETF value for it. The tool leaves both ETF diffs NULL on such a fire and counts these fires in the dry run.

At 17:50 CT on 12-17, 794 fires from 04-07 to 11-06 had all four of `mkt_tide_diff`, `spx_flow_diff`, `zero_dte_diff` and `spy_etf_diff` NULL, and 165,539 before 04-07 did. Most of the latter predate the first ETF row (02-11) anyway.

The fires after 11-06 keep their stored values. Those are what live saw: the write-time rule matched 9,250 of 9,250 on 12-10. Rewriting them by a stand-in rule would make them less true, and would mix two conventions inside the live period.

## Phase 1: the repair tool

Code change; Full review tier.

**Files** follow the pattern of `scripts/repair-etf-features.ts` and `scripts/_lib/etf-feature-repair.ts`, with the guarded windows from `refuseWindow` and the plan-file helpers in `scripts/_lib/repair-files.ts`:

- `scripts/_lib/fire-etf-diff-repair.ts`: argument parsing, the pure as-of rule, the dry run, apply and undo, and the output formatters.
- `scripts/repair-fire-etf-diffs.ts`: the thin CLI. Its header comment gives the run order, the resume and the undo command.
- `scripts/_lib/fire-etf-diff-repair.test.ts`: the pure rule as an input/output table, written first. Cases:
  - lag edges: a row labelled exactly 120 s before the trigger counts; one labelled 119 s before does not; one exactly 30 min before counts; one 30 min and 1 ms before does not;
  - the newest qualifying row wins;
  - no qualifying row gives NULL;
  - a NULL `ncp` or `npp` counts as 0, as live's `Number(null)` does;
  - SPY and QQQ are independent.
- `scripts/_lib/fire-etf-diff-repair-pglite.test.ts`: the real SQL on pglite, seeded with values carrying long decimal tails (for example `24691357.019999996`). Tests:
  - dry run, then apply, then a second dry run that finds 0 changes, then undo restoring every old value byte for byte;
  - a row changed before the apply, to a third value, makes the apply refuse before any write;
  - a batch whose rows no longer hold their old values updates none of them and reports them, tested on the batch function itself;
  - an error part-way through an apply. A CHECK constraint seeded in the fixture fails one batch. The apply stops with a non-zero exit after its committed batches; a second apply with the same plan finishes the rest, and counts the committed rows as already done;
  - an undo after an interrupted, not resumed apply exits 0: rows that still hold their old value count as restored;
  - a fallback fire (every macro column NULL) keeps NULL ETF diffs, though ETF rows exist in its window;
  - fires dated after 2026-11-06 are never written, whatever `--until` says;
  - the parity report, one case per kind of miss: a row labelled after the trigger but written before the insert does not count (the label bound); a fallback fire is its own kind; a row written after the insert does not count; a history-rule pick newer than live's is its own kind.
- `scripts/_lib/fire-etf-diff-repair-cli.test.ts`: arguments, the guarded windows, exit codes and the output-file refusals, as in `etf-feature-repair-cli.test.ts`.

**Behavior:**

- **Dates.** `--since` and `--until` (`YYYY-MM-DD`), or `--all`, built on `RunScope`, `scopeLabel` and `coversManyDates` in `scripts/repair-files.ts`. An apply of a plan covering many dates needs `--all`, as that helper requires. Every scope ends at 2026-11-06 at the latest: an `--until` after that date is refused, and `--all` means every fire date through 2026-11-06.
- **Exact values.**
  - Old values are read as the database's text (`::text`) and kept as text in the plan.
  - New values are computed in Postgres NUMERIC as `COALESCE(ncp,0) - COALESCE(npp,0)`. On the live days that expression equalled the stored values exactly in the measurements above, and `COALESCE` matches live's `Number(null)` as 0.
  - Equality and the apply's guards compare NUMERIC to NUMERIC cast from that full text, never through a JS float or a rounding helper.
- **Dry run.** Reads the database `DATABASE_URL` names and writes nothing to it. Per date in range, it reads:
  - the fires (`id`, `trigger_time_ct`, both diffs);
  - the day's `spy_etf_tide` and `qqq_etf_tide` rows, from 30 minutes before the first trigger to the last trigger.

  It computes the new values by the rule for history and writes a plan file. Fallback fires (every macro column NULL) keep NULL. Each changed row is listed with its `id` and the old and new text of both columns. The plan doubles as the backup: it holds every old value.

  It prints:
  - counts by date range and by kind of change (0 → value, 0 → NULL, NULL → value, value → other value, value → NULL), per column, plus the fallback fires left NULL;
  - the number of ETF rows with a NULL `ncp` or `npp`;
  - two sample fires per kind, for the hand check;
  - the parity report. It always covers the fires dated after 2026-11-06, whatever the scope, and writes nothing.

  The parity report has two parts:
  - **The write-time rule, the tool's self-check.** It uses live's own window (`timestamp <= trigger_time_ct AND timestamp >= trigger_time_ct - 30 min`) plus `flow_data.created_at <= lottery_finder_fires.inserted_at`, and reports matches and misses by kind:
    - a fallback fire (live stored NULL);
    - unexplained.

    Unexplained misses can come from a row whose value was revised after the fire, or one written in the gap between the macro read and the insert. The gate: unexplained misses at most 0.5% of the non-fallback fires, with up to 20 samples printed. 12-10 showed 0.

  - **The rule for history, the calibration figure** (88.7% measured). Its misses are reported by kind: live saw a newer row, live saw an older row (the rule picked a row live could not have had yet), or a fallback fire.

- **Apply.**
  - It takes the plan and copies it beside its own output as the backup.
  - It re-reads every planned row. Each must hold its old value (pending) or its new value (done by an earlier, interrupted apply). Any other value makes it refuse before writing anything.
  - It updates the pending rows in batches of 500, with `UPDATE … FROM unnest(...)`, setting only `spy_etf_diff` and `qqq_etf_diff`. Each batch is its own transaction and is conditional on the old values (`IS NOT DISTINCT FROM`).
  - After each batch it re-reads the rows that did not update. Each is "already new" (a retried batch whose first try committed) or "changed by someone else" (reported, and the exit code is non-zero).
  - A database error stops the run with a non-zero exit, after printing how many batches committed. Running the same apply again resumes.
- **Undo.** Restores the old values from the plan, conditional on the new values. A row that already holds its old value counts as restored: an apply that was interrupted and never resumed left it untouched. The exit code is non-zero only for a row holding a third value. This is the rule of `late-snapshot-picks`' own `exitCodeOfUndo`, not the shared one in `scripts/repair-files.ts`, which fails whenever `restored < rows`. Because the plan is the backup, an interrupted and resumed apply still has one file to undo from.
- **Guarded windows.** Same as `etf-feature-repair`: it refuses 08:15–15:30 CT on a weekday and 18:00–05:00 CT unless `--allow-night`. The database is named only after a query on it has succeeded (`scripts/_lib/db-host.ts`).
- **Untouched:**
  - the `takeit_features` JSONB. It stores the input that was scored, so a SHAP fill explains it: the pinned 0 from 2026-04-07 on, and whatever was scored before that;
  - every Take-It score and tier, and every other column;
  - every fire dated after 2026-11-06.

## Phase 2: the production run

The owner sees the dry run before any write. Plan, backup and report files go to the main checkout's `docs/tmp/fire-etf-diff-repair-<date>/`, because removing a worktree deletes its ignored files.

1. **Dry run** with `--all`, in any window the tool allows. It only reads.
2. **Parity.** The write-time rule's unexplained misses must stay at or under 0.5% of non-fallback fires on the dates after 11-06. More than that means the tool's row selection is wrong, so stop. The rule for history should land near 88.7%, with its misses broken down by kind.
3. **Hand check** of two changed fires: one 0 → value from 04-07 → 11-06, and one value → other value from before 04-07. Read their ETF rows with read-only SQL and compute the diff by hand.
4. **Report to the owner:** the counts, the parity result and the hand checks. Apply only on the owner's yes.
5. **Apply** on a weekday 15:30–18:00 CT, or on a Sunday 05:00–18:00 CT.
   - The nightly job runs Tuesday to Saturday from 07:15 UTC (01:15 CT) for up to 5 hours. Its outcome step (`nightly/src/enrich_step.py`) updates any landed or re-landed day plus a backlog, so it can touch old fires. It writes other columns, but two UPDATEs of one row still wait on each other's row lock.
   - These windows keep the two apart. A lock error mid-apply stops the run, and the same apply resumes.
   - Then dry-run again: 0 changes expected.

## Phase 3: records

- `docs/superpowers/specs/live-data-integrity-2026-11-06.md`: status notes under P2.4's fire ETF diffs and under open question 3. They record the decision above, the rule for history with its parity figure, and the apply's date and counts. The "do not run `scripts/backfill_takeit.py`" line now reads "until the next Take-It retrain decides".
- `api/_lib/takeit-features.ts`, the `PINNED_ETF_DIFF_FEATURE` comment, comment only:
  - stored fires through 2026-11-06 now hold re-derived values, and later fires hold the live values;
  - the pin stays until the next Take-It retrain decides;
  - its `backfill_takeit.py` line gets the same rewording as the spec's.
- `scripts/backfill_takeit.py`: it refuses to run, with a message that names the spec's open question 3 and this plan.
  - Today nothing but a comment stops it. After this repair, a mistaken run would rescore every labeled lottery fire whose `takeit_model_version` is NULL or differs from the bundle's, on the stored ETF values, and overwrite `takeit_prob`, `takeit_top_features` and `takeit_model_version`; after the next retrain's version bump, that is every labeled lottery fire. The dated count is in the spec's open-question-3 note. (Corrected 2026-12-17 in Phase 3 review: this line first said "about 900K fires".)
  - The refusal is the first statement of its `main`, with no override flag (R7). The next Take-It retrain's decision removes it.
  - It changes no number the script computes, so it is not an owner read; the diff still goes in the owner's report.
- `scripts/README.md`: its `backfill_takeit.py` entry says the script is disabled, and why.

## Data dependencies

- `lottery_finder_fires`: read; UPDATE of `spy_etf_diff` and `qqq_etf_diff` only, on fires dated 2026-11-06 or earlier. `inserted_at` and `trigger_time_ct` are read for the parity report.
- `flow_data`: read, sources `spy_etf_tide` and `qqq_etf_tide`, including `created_at` for the parity report.
- No migration, no env var, no outside API.

Readers of the two columns, from `grep -rln "spy_etf_diff\|qqq_etf_diff"` over the repo (`.worktrees/` and `node_modules/` excluded; nothing under `nightly/` or `sidecar/`) plus a reviewer's check of `SELECT *` readers:

- `api/lottery-finder.ts`: puts `spyEtfDiff` and `qqqEtfDiff` in the fire payload. The UI doesn't display them.
- `api/lottery-export.ts`: the owner's CSV export, through `f.*`.
- `api/_lib/takeit-backfill-mapper.ts` and `scripts/backfill-takeit-scores.mjs`: backfill scoring, which goes through the pin.
- `ml/src/takeit/build_training_set.py` and `ml/src/cross_section_eda.py`.
- `scripts/feature_audit.py`: runs every night as a research report (`nightly/src/research_reports.py`). Its published output will shift after the apply, as expected.
- `scripts/backfill_takeit.py`: disabled in Phase 3; see the decision above.
- The view `lottery_finder_fires_with_outcome` (`SELECT *`; nothing reads it).

Writers of the two columns other than the live detector:

- `scripts/backfill_lottery_fires_for_ticker.py` (`fetch_macro`);
- `scripts/replay-lottery-fires-*.ts` (the 06-10 one takes the first tick's time as its as-of);
- ~~`scripts/backfill-lottery-fires.mjs`~~. Correction (2026-12-17, Phase 3): it writes no ETF diff. Its INSERT names no macro column, and its header says they are left NULL.

Each of the other two uses the literal label rule. A future replay of a date up to 11-06 would write a third convention into these columns. The spec's status note (Phase 3) says so; changing those scripts is out of scope.

## Open questions (defaults in bold)

1. **The rule for history:** **a row counts once its label is at least 120 s before the trigger**, or the spec's literal label rule. Owner's call; see "Which rows a fire could see". **Decided 2026-12-17 19:30 CT: the 120-s rule (owner: "use the two-minute rule").** The tool already uses it (`HISTORY_LAG_SECONDS`).
2. **Fires with no ETF row in their window** (before 2026-02-11, or in the first minutes after the open): **NULL, as the rule gives.** Some fires before 04-07 that now hold a value become NULL. Their old value came from a start-labelled row stamped up to 5 minutes before its data was complete.

## Out of scope

- The other macro diffs on a fire (`mkt_tide_diff`, `spx_flow_diff`, `zero_dte_diff`). The zero-DTE greek-flow history is still open in the spec's P2.1. The same write-delay question applies to those columns when their history is rebuilt.
- A Take-It retrain or the removal of the pin.
- Fires dated after 2026-11-06.
