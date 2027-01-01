# Refill of the stored futures volume ratio

**Goal:** make every `futures_snapshots.volume_ratio` written before the 2026-12-31 fix hold what the fixed rule gives for that moment, or NULL where the rule gives nothing or the bars behind it can't be trusted.

**Why.** Since April the ratio divided part of a day by an average of whole days, so stored values read far too low for most of a session. The fix (branch `fix/futures-volume-ratio`, "Formula note" in `2026-11-06-futures-session-front-month.md`) changes `computeSnapshot` in `api/_lib/futures-derive.ts` for new rows only. Old rows are read by an analysis of a past date (`readFuturesSnapshots` in `api/_lib/futures-context.ts`), and the nightly stored-values check (`2026-12-29-stored-values-check-design.md`) will compare each night with its own past once it is built, so a level jump on the first fixed day would show up there as a fault.

**Not in scope:** price, 1h and day change; adding or deleting rows; the analyze prompt; any change to `computeSnapshot`; rows of symbols the app no longer snapshots (DX, VX1, VX2: anything outside `FUTURES_SYMBOLS`), which are left alone and counted. `training_features.es_volume_ratio_t1` needs nothing: it is only a name in the column list of `api/_lib/build-features-upsert.ts`, and nothing in `api/_lib` or `api/cron` sets it.

## The rule for one row

A row is `(symbol, ts)`. `D` is the ET date of `ts` (`getETDateStr`, as the cron computes it), and `open(d)` is 9:30 ET on `d`. The value is the ratio `computeSnapshot(symbol, D, ts)` returns:

1. NULL when `D` is not a trading day.
2. The newest bar used is the latest bar with `ts <= row ts - 60 s`. NULL when it is older than 15 minutes at the row's `ts` (`computeSnapshot` gives no snapshot at all then) or before `open(D)`.
3. `elapsed` = that bar's `ts` - `open(D)`. Top: the volume from `open(D)` through that bar. Bottom: the average, over the 20 full cash sessions before `D` (trading days, no early closes), of the volume from `open(d)` through `open(d) + elapsed`, both ends included. A session with no bar in its stretch is left out. NULL with fewer than 10 sessions, or when that average is 0.
4. NULL when `D` has bars for under 90% of its cash-session minutes so far, counted from the open through the newest bar used, both included, and capped at the length of that day's cash session.
5. Stored to 4 decimals.

**One rule on top: a row whose trade date `D` is before 2026-08-25 is NULL, for every root.** 2026-08-25 is the first trade date whose 20 base sessions (2026-07-28 to 08-24) all lie in the bars the November front-month repair checked (`2026-11-06-futures-session-front-month.md`). Bars before 2026-07-28 come from a series that rolled by calendar, not by volume, and could not be rebuilt:

- Around the June roll, and by the same loader the March one, every root holds the expiring contract, which trades a fraction of the new one's volume. A thin day reads as quiet, and it pulls the base down for the next 20 sessions, so ordinary days read as busy.
- GC from 06-15 to 07-27 is a nearly untraded contract, and CL on 07-17, 07-20 and 07-21 is the expiring CLQ6.
- RTY, CL, GC and ZN have most of their bars from 04-05 to 06-15 deleted.

The owner had the worst of these ratios blanked in November, in three separate decisions. This date covers all of them, so no blanked row gets a number back.

_The alternative, not taken:_ find the thin sessions root by root and keep the ratios in between. It would save about 60 sessions for ES and NQ and fewer for the others, at the price of a hand-made list and a threshold for "thin". Nothing but an analysis of a date that old would read them.

**What that does to the rows.** From 08-25 on, values move up during the session. Rows from midnight ET to the open, on Sundays and on holidays become NULL: there is no cash session to count from. Evening rows keep a ratio of the whole day plus the evening so far.

**Roll days stay as the app gives them.** On the day most trading moves to the next contract, the bars still hold the old one (accepted in November), so a normal day reads quiet: CL on 2026-09-18 had 38,708 in our bars against 189,087 in the new contract, and about 0.2x. Known or likely since 08-25: ES, NQ and RTY on 09-14 and 12-14; CL on 09-18, 10-16, 11-18 and 12-17; ZN on 08-27. The dry run prints the full list. The live badge does the same on every future roll day. Those rows keep the low number, so that a stored value and the app's own answer for that moment agree.

## The tool

`scripts/refill-futures-volume-ratio.ts` (arguments and printing) over `scripts/_lib/futures-volume-ratio-refill.ts`. It follows the other repair tools: `repair-files.ts` and `db-host.ts` for files and the database name, `neonAsleep` from `flow-sign-repair.ts`.

| Mode    | Command                                        | Writes                                |
| ------- | ---------------------------------------------- | ------------------------------------- |
| Dry run | `--before <ISO instant> --plan-out <new file>` | the plan file                         |
| Apply   | `--apply --plan <file>`                        | `volume_ratio` of the planned rows    |
| Undo    | `--undo --plan <file>`                         | the same rows, back to what they held |

- **Rows:** every `futures_snapshots` row of the six `FUTURES_SYMBOLS` with `ts < --before`. `--before` is required; "Order" says which moment each run takes. Later rows are never read for the plan.
- **Dry run.** `computeSnapshot` makes five queries a row, and 2026-07-28 to 11-12 alone held 123,626 rows, so the tool reads the bars and works the ratios out in memory: for each root, the minute and volume of each trading day's bars since 2026-07-28, from `open(d)` to the next ET midnight, about 20 days a query; then the rows, paged by `id`. A bar not on a whole minute stops the run.
- **The check against the app.** For 20 rows of each root from 08-25 on, spread evenly (15 with a ratio, 5 NULL on a trading day after the open; fewer if it has fewer), the dry run asks the real `computeSnapshot` and compares to 4 decimals. Earlier rows are left out, because the app knows nothing of the cut-off. Any difference fails the run, and no plan file is written. (Up to 120 calls, over R5's 50: a fixed, read-only sample that only means something against the real function.)
- **Plan file:** the database name, `--before`, and per root the changed rows as `[id, before, after]`, values as text or null. Rows already right are not listed. It is also the undo file, so it is written with `writeNewFileAt` (never overwrites) and kept in the main checkout's `docs/tmp/futures-volume-ratio-refill/`: removing a worktree deletes its ignored files, so the tool refuses a path with a `.worktrees` folder in it.
- **Apply:** batches of 500, one statement each: `UPDATE futures_snapshots s SET volume_ratio = u.after FROM unnest(...) u WHERE s.id = u.id AND s.volume_ratio IS NOT DISTINCT FROM u.before`. Then it reads the planned ids back and counts: now at `after`, still at `before`, neither. Anything but all at `after` is exit 1, with up to 10 ids named. Running it again after a stop is safe: a row already at `after` matches nothing and counts as done.
- **Undo** is the same with `before` and `after` swapped.
- **Refusals, in every mode, before any query:** 18:00–05:00 CT (Neon sleeps), unless `--allow-night` is given for an overnight run the owner approved (they approved this one on 2027-01-01); 08:15–15:30 CT on a trading day; a plan written for another database; no usable `DATABASE_URL`.

**The dry run prints**, per root: rows read; value changed; value to NULL, split by reason (before 08-25, not a trading day, no bar yet, stale bar, fewer than 10 sessions, an average of 0, under 90% of today's bars); NULL to value; unchanged; the median new ratio per month of the rows from 08:45 to 15:00 CT, which should sit near 1; the three largest new ratios with their `ts`; every base session with a bar in under 90% of its cash minutes, or with under half the median cash-session volume of the 20 sessions before it (for 07-28 to 08-24, of those 20 sessions together, since no earlier bars are read); they count as they are, like in the app, and the list is there to be read before an apply; every roll day since 08-25, which is the last session before a change of contract in `futures_front_month`, with its cash-session volume as a share of the median of the 20 before it; rows whose stored `trade_date` is not `D`; rows of other symbols, and how many hold a ratio; and the result of the check against the app.

## Tests

- **Parity, on PGlite:** made-up bars for two roots over about 30 sessions, with a holiday, an early close, a clock change, a hole, a quiet minute and a stale stretch. For a spread of moments the tool's value equals `computeSnapshot`'s, and each NULL reason occurs at least once.
- **The cut-off:** for each root, the last row of trade date 2026-08-24 is NULL though its bars would give a ratio, and the first row after the 08-25 open plus 60 s has one.
- **Dry run:** writes nothing to the table; a sampled row that differs from the app fails the run and leaves no plan file; an off-minute bar stops it; rows at or after `--before` and rows of DX are not in the plan; a base session with a hole is listed, and so are a thin one among the first 20 and a roll day; a plan path in a worktree is refused.
- **Apply:** only the planned rows change and only `volume_ratio`; a row changed since the plan is left alone, counted and makes exit 1; a second apply changes nothing and exits 0; a failed batch rejects and a re-run finishes the rest.
- **Undo** puts back every value, NULLs included.
- **Refusals:** each one, with no query made.
- A second dry run after the apply plans 0 rows.

## Order

1. Build it on `feat/futures-ratio-refill`, which sits on the fix's branch. Review it like an owner-read change: on Sonnet, every fix again until `pass`. It computes no live number, but it holds a second copy of the ratio's formula and rewrites production history.
2. Before the owner is asked: a dry run with the branch's code and `--before` = the time it starts, and a hand check of two planned rows against the bars by SQL. Hours: 05:00–18:00 CT (or overnight with `--allow-night`), without 08:15–15:30 CT on a trading day.
3. One message asks for two things by name: shipping the fix, and refilling the history. For the history it gives the dry run's counts, which rows go blank (every root before 08-25; this replaces the shorter GC and CL list the owner was first told), the roll days the dry run lists, and a link to the tool's diff. If the tool changes after the yes, ask again.
4. The fix goes live. Then, in one day:
   - Repeat the dry run with the `--before` of the run the owner saw. Its counts may differ only on trade dates inside the three UTC days before that run, which the gap repair (`api/cron/backfill-futures-gaps.ts`) can still fill. Anything else stops the apply.
   - Dry run with `--before` = the time production served the fix, apply that plan, and a second dry run that plans 0.
5. Tell the owner.
6. The stored-values check: read `futures_snapshots` again with `stored_values_cli --table futures_snapshots --refilled <first> <last>` and a new `--out` folder, because the sweep's folders answer from their saved files. No nightly history of that check exists on 2026-12-31. If one does by the time of the apply, the column also needs a `Restart` from 2026-08-25 in `nightly/src/stored_values_accepted.py`.

**Numbers I picked:** batches of 500, 20 sampled rows a root, about 20 days a query, and half the median volume for the list of thin sessions.

## As built (2027-01-01)

- The fix went live at 02:28 CT (`be6cd8844`). The owner approved an overnight run, so the tool got `--allow-night`, and they approved the rewrite again with that change and the dry run's counts in front of them.
- The first dry run and its repeat used `--before 2027-01-01T08:28:00Z`, the moment the fix went live, so one plan served both runs of step 4. The two plan files were byte-identical.
- Applied from 02:54:57 to 02:55:17 CT: 130,826 rows, all at the new value. 72,871 hold a new ratio and 57,955 went to NULL: 49,852 before 08-25, 8,097 on Sundays and holidays, and 6 at 2026-09-30 17:00:21 CT, whose newest bar was an hour old.
- After it, a dry run planned 0 rows, its 120 sampled rows agreed with `computeSnapshot`, four rows worked out by SQL matched, and a hash over every other column was the same as before.
- Undo file: `docs/tmp/futures-volume-ratio-refill/plan-1.json` in the main checkout.
- Still to do: step 6, the stored-values check's second read of `futures_snapshots`.
