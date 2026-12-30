# Backfill the round-trip values the cron lost on 10-28 and 11-05

**Status:** Approved by the owner, 2026-12-30 ~02:05 CT, after an adversarial review (Opus). The owner chose Open question 2's default bar: the 08:00 CT hour, both parts.
**As built (2026-12-30):** `scripts/backfill_round_trip_aged_out.py` and its test. Phase 2 checks, 05:20–05:40 CT, read-only:
- V1, 10-28: 3,698 fires, 100% the same deduct and net.
- V2, 11-05, 08:00 CT hour: 1,444 fires, 100% the same deduct; 377/377 docked fires reproduced.
- V3, reported only: the tape and the export agree on 99.49% of deducts overall and 96.81% in the 08:00 CT hour.
- Dry runs: no target skipped.
- Hand check: 4 fires recomputed by separate code, all equal.

The owner said yes to the owner read at 16:07 CT. Both dates were applied at 16:08–16:10 CT:
- 10-28 (export): 1,174 rows written; combined_score changed on 183.
- 11-05 (tape): 497 rows written; combined_score changed on 118.

Neon afterwards shows 0 NULL `round_trip_net_pct` on either date. Each date's deduct counts equal the cron's own plus the backfill's. Backups are in the main checkout's `docs/tmp/round-trip-backfill-2026-12-30/` (`<date>-before.csv`, `<date>-after.csv`). Open question 1 (the older days) is still open.

**Owner decision (12-30 ~01:40 CT, by AskUserQuestion):** "Backfill both". Fill both days. 10-28 comes from its saved trade export. 11-05 comes from the R2 Full Tape, after the method has been checked against values the cron stored.

**Goal:** fill `round_trip_net_pct` and `round_trip_score_deduct` on the 1,671 Lottery Finder fires dated 2026-10-28 (1,174) and 2026-11-05 (497) that `evaluate-round-trip` never evaluated. Compute them exactly as the cron would have, from trade data saved outside Neon.

## What happened

`api/cron/evaluate-round-trip.ts` evaluates fires 60 min or more after they fire, in single-source chunks:

- The eligible SELECT orders newest first (`ORDER BY fire_time DESC`).
- No chunk starts after `RUN_BUDGET_MS`.
- The eligible SELECT reaches back only `CATCHUP_FLOOR_HOURS` (24 h).

A tick that falls behind defers the rest of its list. The oldest fires wait the longest, and a fire still unevaluated 24 h after it fired is never evaluated. Its `round_trip_net_pct` stays NULL and its `round_trip_score_deduct` stays at the column default, 0. So `combined_score` (a STORED generated column that includes `COALESCE(round_trip_score_deduct, 0)`; migration in `api/_lib/db-migrations.ts`, the 2026-11-15 fire-count retirement entry) carries no penalty.

Production (read 12-30 01:30 CT, `lottery_finder_fires`):

| Date | Fires | NULL | Where the NULLs are |
| --- | --- | --- | --- |
| 10-28 (CDT) | 5,858 | 1,174 | 08:00 CT hour 652 of 658; 09:00 CT hour 522 of 929; none later |
| 11-05 (CST) | 14,443 | 497 | 08:00 CT hour 497 of 1,941; none later |

Every NULL has `dte <= 7`. No `silent_boom_alerts` row on either day is NULL. A verifier read the code and found no path that leaves a NULL on purpose. A fire with no trades in its window gets 0, not NULL (`isNoFlow` in the handler loop). These are the only NULL days after the 2026-10-24 chunking change. The earlier ones are under Open questions.

## The cron's definition, reproduced exactly

For each fire (`id`, `option_chain_id`, `trigger_time_ct`, `dte`), from `aggregateChunk` and the handler loop in `evaluate-round-trip.ts`:

1. **Window.** Trades with `option_chain = option_chain_id`, `executed_at > trigger_time_ct` and `executed_at <= trigger_time_ct + 60 min` (`WINDOW_MIN`).
2. **Canceled.** The cron filters `NOT canceled`, but live `ws_option_trades` keeps a canceled print as it first arrived. UW's websocket sends no cancel flag (`docs/superpowers/specs/2026-11-28-agent-error-guards-design.md`). A cancel resent under the same id is dropped by `ON CONFLICT (ws_trade_id)`; see the `enqueue` and `_flush` comments in `uw-stream/src/handlers/option_trades.py`. So the cron counted canceled prints. **Keep canceled prints** on the Full Tape route.
3. **Price and size.** The cron has no price filter, but ingest drops non-positive prints. The `_transform` that was live on 11-05 (`git show 2609eb60e:uw-stream/src/handlers/option_trades.py`) kept `price > 0 AND size > 0`. Today's version adds NaN, NUMERIC-fit and timestamp checks, which make a negligible difference here. On the Full Tape route, keep `price > 0 AND size > 0`.
4. **Sums.** `ask = SUM(size) WHERE side='ask'`, `bid = SUM(size) WHERE side='bid'`, `total = SUM(size)` over every side, `mid` and `no_side` included.
5. **Value.** `net = 0` when `total = 0`, else `(ask − bid) / total`.
6. **Deduct.** 0 when `total = 0` or `dte > 7` (`SCORE_DEDUCT_DTE_MAX`). Otherwise the stepped bracket (`BRACKETS` / `computeDeduct`): `< −0.50 → −3`, `< −0.30 → −2`, `< −0.10 → −1`, else 0. Use the Python copy that already exists, `compute_deduct` in `scripts/backfill_round_trip_score.py`. Do not make a third copy of the brackets.
7. **Write.** One batched `UPDATE lottery_finder_fires … FROM unnest(ids, net, deduct) WHERE id = u.id AND round_trip_net_pct IS NULL`, the shape of `writeChunk`. At most 500 rows per statement.

## Sources

### 10-28: the saved export

- **File.** `docs/tmp/lottery-tapes/tape-2026-10-28.jsonl.gz` in the main checkout (`f:/dev/strike-calculator/`). It is untracked and is the only copy. **Never delete or move it.** The folder also holds 10-26 and 10-27.
- **Written by.** `docs/tmp/lottery-tapes/replay-day.ts` (`fetchChunk`) at 23:05 CT on 10-28, from `ws_option_trades`, the table the cron reads. The filter was `canceled = FALSE AND price > 0`, over 13:15Z–20:06Z (08:15–15:06 CT). It covers all 86 tickers and 104,930 chains, in 7,654,095 lines.
- **Format.** Headerless 14-element JSON arrays: `[ticker, chain, type, strike, expiry, execMs, price, size, und, side, iv, delta, gamma, oi]`. `execMs` is epoch ms, UTC. `side` is `ask`/`bid`/`mid`/`no_side`. `scripts/_cumvol_engine.py:load_ws_jsonl_day` documents and reads this format.
- **Fit.** Every NULL fire's window ends by about 11:00 CT, well inside the file's range.

### 11-05: the R2 Full Tape

- **Key.** `fulltape/2026-11-05-fulltape.parquet` (`scripts/_tape_reader.py:_tape_key`). The cumvol-gate study read it, and 10-28's tape (4,017,973 rows), on 12-29/12-30 (`docs/tmp/lottery-cumvol-gate/report.md`, main checkout).
- **Schema.** `nightly/src/tape_convert.py:CORE_SCHEMA`: `executed_at` (µs, UTC), `option_chain_id`, `size`, `price`, `tags` (brace text such as `{ask_side,bullish}`), `canceled`.
- **Side.** Use `scripts/reload-ws-option-trades-from-fulltape.py:_derive_side`, which parses the brace text and mirrors uw-stream's rule. Don't call uw-stream's function on tape text: it expects a list and returns `no_side` for every print.
- **Time.** Truncate `executed_at` to milliseconds before the window test. Otherwise the trigger print's own sub-millisecond tail can fall inside `(trigger, …]`.
- **Reader.** Open the file with `ml/src/utils/r2.py:fulltape_connection`, and pass `threads=2`: its default is every core, and these runs can fall in the owner's trading hours. Filter to the target chains and windows in DuckDB, as `ml/src/anchor_backfill_extract.py:select_anchors` does. Compare on epoch milliseconds, as that function does, so no naive timestamp meets DuckDB's session time zone. Don't copy its `canceled = false` filter (rule 2) or its ticker filter. Don't load the whole day into pandas.
- **Known gap.** Before the 2026-11-13 mirror sockets, the live stream missed some trades the tape has (`unverified`). So the tape can hold more trades than the cron saw. Check V2 measures how much that moves the values.

## Checks before any write

- **Right file.** The source's time range comes from its own first and last print, never from `--date` or `replay-day.ts`'s constants. The script refuses (exit non-zero, writes nothing) a source whose first or last print falls outside the tape's daily boundary for `--date`: `[day − 1 day 20:00 ET, day 20:00 ET)`, as `session_window` in `nightly/src/tape_convert.py` defines it. Why: the folder also holds the 10-26 and 10-27 exports, and with the wrong file every window would look covered and empty. *Correction 12-30, from the build:* the first draft said "on `--date`'s ET date". That would refuse every real Full Tape, whose overnight SPX prints start at 20:00 ET the evening before.
- **Fire present in the source.** `trigger_time_ct` is a real print's time (`triggerTimeCt: cur.executedAt` in `api/_lib/lottery-finder.ts`). So a fire counts as covered only when:
  - its trigger print is in the source, on its chain, at exactly `trigger_time_ct` (truncated to the millisecond on the tape route);
  - its window `(trigger, trigger + 60 min]` is inside the source's range;
  - and, when `entry_time_ct > trigger_time_ct`, the window has a non-zero total, because the entry print lies inside it.

  A fire that fails any test is skipped and counted under its reason. It is never written. This one test catches a wrong file, a chain the source lacks, and a millisecond or time-zone misalignment.
- **V1, the export route against the cron (10-28).** Recompute every covered 10-28 fire that already has a value: about 4,684, less the fires after about 14:05 CT, whose windows run past the export's end. Compare with the stored `round_trip_net_pct` and `round_trip_score_deduct`. **Pass:** the deducts are equal on ≥ 99%, and |Δnet| ≤ 0.01 on ≥ 99%. The source is the cron's own table, so expect near 100%. A difference should be a trade that arrived after the cron's tick.
- **V2, the tape route against the cron (11-05).** Recompute every covered 11-05 fire that already has a value (about 13,946) and compare the same way. Report:
  - agreement for the whole day, and per CT hour, with the 08:00 hour (about 1,444 valued fires) on its own, since every target sits there;
  - agreement among the fires where the cron's deduct was non-zero;
  - a confusion table of the deducts;
  - the share where the tape had more total size. *As built:* not available on 11-05. The cron stored no total, and `ws_option_trades` no longer holds 11-05. V3 reports this share against the export instead.

  The bar is Open question 2.
- **V3, the tape route against the export (10-28).** Run the tape route on 10-28 and compare it fire by fire with the export route: all covered 10-28 fires, including the 1,174 targets. This measures the tape route on the same open-hour fires, on a day before the 11-13 mirror sockets. It is reported, not gated.
- **`--apply` checks itself.** In the same run and from the same read, `--apply` first runs its route's check (V1 for `export`, V2 for `fulltape`) on that date's valued fires. It refuses to write if the check misses its bar or if any target fire is skipped. So a stale phase 2 pass can't stand in for the real one. *Added from the code review:* on the `fulltape` route it also refuses if any target sits outside the judged 08:00 CT hour. Otherwise a tape run on 10-28 (6 valued fires in that hour, 522 targets at 09:00) would pass its check on 6 fires.
- **Dry run.** With neither `--apply` nor `--validate`, the script prints per date:
  - target rows, covered rows, and skipped rows by reason;
  - no-flow rows;
  - the deduct distribution;
  - the rows getting a non-zero deduct. That is an upper bound on the `combined_score` changes, because `combined_score` floors at 0. The exact count comes from `after.csv`.

  It writes nothing.
- **Hand check.** Before the owner read, the main session re-derives two fires straight from the source by hand: one 10-28 fire with a non-zero deduct, read from the export lines for its chain and window, and one 11-05 fire. Both must match the script's output.

## Exit codes

The script exits non-zero, with the reason and no write, when:

- the source file is missing, or an R2 read fails;
- the source's first or last print falls outside `--date`'s session window, `[day − 1 day 20:00 ET, day 20:00 ET)`;
- the DB rejects a statement (the transaction rolls back);
- under `--apply`: its check misses the bar, any target row is skipped, or a backup file already exists.

Skipped fires under `--validate` or the dry run are counted and reported. They are not an error.

## Backup and undo

- **Before.** `--apply` first writes `{out}/{date}-before.csv`: `id, date, trigger_time_ct, option_chain_id, round_trip_net_pct, round_trip_score_deduct, combined_score` for the target rows.
- **After.** It writes `{out}/{date}-after.csv` from `UPDATE … RETURNING id, round_trip_net_pct, round_trip_score_deduct, combined_score`, so the file lists only the rows actually written. Both files open with exclusive create (`'x'`), and an existing file stops the run. Why: a second `--apply` finds 0 targets through the `IS NULL` guard and would otherwise overwrite the only undo record with empty files.
- **Where.** `{out}` defaults to `docs/tmp/round-trip-backfill-2026-12-30/` in the **main** checkout, found the way `resolve_env_file` in `ml/src/anchor_backfill_extract.py` finds the main checkout (`git rev-parse --git-common-dir`). A worktree's `docs/tmp/` is git-ignored, and `git worktree remove` deletes it.
- **Undo, by hand.** `UPDATE lottery_finder_fires SET round_trip_net_pct = NULL, round_trip_score_deduct = 0 WHERE id = ANY(<ids from after.csv>) AND round_trip_net_pct = <written value>`. The cron cannot re-take these rows, since they are far past its 24 h floor. No undo code.

## Phases

1. **Script and tests** (implementer, this worktree's branch). Create `scripts/backfill_round_trip_aged_out.py` and `scripts/test_backfill_round_trip_aged_out.py`. Neither is a nightly watch path (`nightly/README.md`), and no watch-path file may change. Run it with `ml/.venv/Scripts/python`.
   - **CLI.** `--date YYYY-MM-DD` and `--source export|fulltape` are required; `--export-path` is required for `export`. `--validate` compares against valued fires and never writes. `--apply` writes; without it the script does a dry run. `--out` sets the output folder.
   - **Database.** Find `.env.local` with `resolve_env_file` in `ml/src/anchor_backfill_extract.py`. *As built:* its real order is `--env-file` if given, else this checkout, else the main checkout. The `fulltape` route also reads the `R2_*` names from that file. Read only `DATABASE_URL`, and never print it. The script runs from the worktree, which has no `.env.local`. Use psycopg2, one transaction per date, rolled back on any error.
   - **Exit codes.** As in "Exit codes" above.
   - **Tests (TDD).** A table of window cases:
     - a trade at exactly `trigger_time_ct` is excluded;
     - a trade at exactly +60 min is included;
     - a µs tape time a hair after the trigger, truncated, is excluded;
     - canceled prints are kept on the tape route;
     - `mid` and `no_side` count in the total only;
     - no trades gives net 0 and deduct 0;
     - `dte` 8 gives deduct 0;
     - each bracket edge;
     - an uncovered window is skipped;
     - a fire whose trigger print is missing is skipped;
     - an entry-after-trigger fire with a zero total is skipped;
     - a source from another date is refused.
   - **The DuckDB query.** Run the real query over a small local parquet with the `CORE_SCHEMA` columns, with `fulltape_connection`, or the R2 URL it builds, mocked at the module boundary. It must keep canceled prints, drop `price <= 0` and `size <= 0`, and compare on epoch milliseconds.
   - **Failure tests.** Each exit in "Exit codes". The UPDATE's `IS NULL` guard, its batching and its `RETURNING`. A refused existing backup file. `--apply` refusing below its bar. Mock psycopg2 at the module boundary; `scripts/conftest.py` blocks real connects.
   - **Review.** The script computes part of an alert score, so it is reviewed at the **Strict** tier and is an **owner read**.
2. **Validate** (main session; read-only Neon, between 05:00 and 18:00 CT). Run V1, V2, V3 and the dry run for both dates. Do the hand check.
3. **Owner read.** One message covering:
   - what the script does, with one example;
   - what goes wrong if it is mistaken;
   - the diff;
   - the V1, V2 and V3 numbers, the dry-run counts and the two hand-checked rows.

   Hold it on the branch until the owner says yes.
4. **Apply** (after the yes, between 05:00 and 18:00 CT, while Neon is awake). Run 10-28 with `--source export --apply`, then 11-05 with `--source fulltape --apply`. Each run re-checks itself and refuses below its bar. Afterwards read:
   - the NULL count per date, which should be 0, or the uncovered count;
   - the deduct distribution;
   - the number of rows whose `combined_score` changed.
5. **Record.** Add an "As built" note here, plus the ledger and memory lines. Push the branch (scripts and docs only, so no deploy).

## Not doing

- **Stopping a repeat.** The run budget, the floor, CDT's first tick at 09:00 CT (`vercel.json` `*/10 14-22 * * 1-5`), and the "twice the peak inflow" claim in the cron's comment, which nothing enforces. These go with Friday's (01-02) decision on Tasks 10/11 of `2026-12-28-sentry-december-cleanup-design.md`, which covers this cron's deferrals.
- **Silent Boom.** It has no NULLs on these days.
- **The cron's comment.** It is unchanged. A comment edit in `api/` would deploy the app for no behavior change. This spec is the record.

## Open questions (default picks)

1. **Older NULL days.** 10-02 and 10-09 (Friday after-close fires: 1,124 lottery and 74 Silent Boom). 10-16, 10-20, 10-21 and 10-22 (the timeout run: 16,239 lottery and 167 Silent Boom). No saved export covers them, so only the Full Tape route could fill them, and Silent Boom would need its own path. **Default: not in this repair.** Ask the owner after 10-28 and 11-05 land, with V2's agreement rate in hand, because that rate is the evidence for the tape route.
2. **V2 bar (owner).** A whole-day rate is a weak bar. About 70% of fires have deduct 0, so a route that always answered 0 would agree about 70% of the time. A route that missed about 1 in 6 of the cron's non-zero deducts could still clear 95%. **Default:** in the 08:00 CT hour of 11-05, where every target sits, write 11-05 only if:
   - (a) the deducts agree on ≥ 95% of valued fires; and
   - (b) the tape reproduces ≥ 90% of the fires where the cron's deduct was non-zero.

   The owner sees the actual rates in phase 3 and can move the bar.
