# GEX call ratio: count put volume by size, and convert the stored values (2026-12-30)

## Goal

Make `call_ratio` mean what its docs and its scorer assume: the call share of a strike's gamma volume, from −1 (puts only) through 0 (balanced, or no flow) to +1 (calls only). Then convert every stored value, before the 2026-12-31 open (owner decision, 2026-12-30: "Fix before the open").

## The bug (verified 2026-12-30)

- UW sends put gamma volume as a negative number. In `gex_strike_0dte` for December, none of 652,881 rows has a positive `put_gamma_vol` or a negative `call_gamma_vol`. The captured UW responses under `docs/tmp/live-data-integrity-2026-11-06/` agree, and the test fixtures in `fetch-gex-0dte` and `gex-target-features` already use negative puts.
- `computeCallRatio` in `src/utils/gex-target/features.ts` returns `(callGammaVol - putGammaVol) / (callGammaVol + putGammaVol)`. With a negative put that is gross volume over net volume: never smaller than 1 in size, and unbounded as the two sides balance. Not one of the 1,370,970 stored `gex_target_features` rows (2026-04-07 → 2026-12-30) has a non-zero `call_ratio` smaller than 1 in size.
- **GexTarget panel.** `clarity` in `src/utils/gex-target/scorers.ts` returns `Math.abs(callRatio)` and documents a 0 to 1 range. So it is inverted.
  - Example: calls 100, puts −99 gives clarity 199, `finalScore` about 29.8 and tier HIGH. A calls-only strike gives clarity 1, `finalScore` 0.075 and no tier.
  - Clarity alone reaches HIGH above 3.83. In December that held for 17% of `oi` rows, 19% of `dir` rows and 8% of `vol` rows.
  - It skews the tier badge, the leaderboard order and which eligible strike becomes the target. A target still needs attracting momentum, so clarity cannot create one alone.
  - Not affected: `openingCallStrike` and `openingPutStrike` in `src/hooks/useGexTarget.ts`. The "Opening walls" block picks the largest `|callGexDollars|` and `|putGexDollars|` of the first OI leaderboard. Only their interface JSDoc mentions `callRatio`, and that JSDoc is stale.
  - The panel recomputes scores in the browser from the stored `call_ratio` (`rowToStrikeScore` in `api/_lib/gex-target-features.ts`, then `selectTarget`). Converting the stored values therefore fixes the panel's history without a panel change.
- **Put lottery gate.** `api/_lib/periscope-lottery-finder.ts` refuses a put fire when `callRatio >= CALL_RATIO_MAX` (1.5, `api/_lib/periscope-lottery-types.ts`). That cutoff was tuned and backtested on the inverted values (`scripts/refine_spy_qqq_and_oos.py`). Its comment calls the field `call_gex / put_gex`, which is wrong. Both lottery detectors have been paused since the GEXBot cutover (`isUwTunedRulePausedForDay`, `src/utils/uw-tuned-pause.ts`), so the gate runs only in backfills.
- `periscope_lottery_fires.call_ratio` (REAL) stores the gate input of every fire. `api/periscope-lottery-feed.ts` passes it through, but the PeriscopeLottery panel doesn't render it.

## Design

### 1. The formula

`computeCallRatio` returns `(|c| − |p|) / (|c| + |p|)`, where `c` is `callGammaVol` and `p` is `putGammaVol`, and returns 0 when both are 0. Taking the sizes makes it right whichever sign UW sends. Its range is −1 to +1.

| calls | puts | today (stored) | new           |
| ----- | ---- | -------------- | ------------- |
| 100   | 0    | 1              | 1             |
| 0     | −50  | −1             | −1            |
| 100   | −100 | 0              | 0             |
| 0     | 0    | 0              | 0             |
| 100   | −99  | 199            | 1/199 ≈ 0.005 |
| 100   | −60  | 4              | 0.25          |
| 60    | −100 | −4             | −0.25         |

`clarity` in `src/utils/gex-target/scorers.ts` keeps `Math.abs(callRatio)`, and returns the neutral 0.5 for a value larger than 1 in size. Such a value is an old-scale row (section 3). The composite adds `0.15 × (clarity − 0.5)`, so 0.5 makes that term zero: the row can neither raise nor lower a score. A 0 would not be neutral. It subtracts 0.075, and because tiers and ranking use `|finalScore|` (`assignTier`, `selectTarget`), it would push a negative-scored strike up a tier. A non-finite value still returns 0, as it does today. `mathVersion` stays `'v1'`, because the history is converted in place. It is part of the `ON CONFLICT` key, and the history readers don't filter on it, so a `'v2'` would put duplicate strikes in the panel after a backfill.

### 2. Converting the stored values

With a negative put, today's value is `(c − p)/(c + p)` and the new one is `(c + p)/(c − p)`. So **new = 1 / today** for every value larger than 1 in size. Values of exactly ±1 (one side zero) and 0 (balanced, or no flow) are already right.

- **The rule:** `UPDATE … SET call_ratio = 1 / call_ratio WHERE abs(call_ratio) > 1`, on both tables.
- **It is idempotent.** A converted value is at most 1 in size, and so is every value the new formula writes. So a second run, a partial run resumed, or a run after new rows land changes only rows still on the old scale.
- **Counts at 16:20 CT on 2026-12-30:**
  - `gex_target_features`: 1,369,066 of 1,370,970 rows to convert (738 at ±1, 1,166 at 0, none NULL, 154 days).
  - `periscope_lottery_fires`: 9,164 of 9,269 rows to convert (2 at ±1, 103 at 0, none NULL).
  - Neither table has a non-zero value smaller than 1 in size, which the conversion depends on: such a row could only come from a positive put.
- **Backup first.** Export `(id, call_ratio)` of every matched row in both tables to Parquet, put each file in R2 under `backups/call_ratio_invert/`, and check it before the UPDATE: size, sha256, ETag (MD5), a full download, the row count and the id range. **Undo:** `UPDATE … SET call_ratio = b.call_ratio FROM <backup> b WHERE id = b.id`.
- **Batches.** `gex_target_features` is updated one `date` at a time, each in its own transaction. Its count must equal that date's dry-run count before it commits. Afterwards, both tables must have 0 rows with `abs(call_ratio) > 1`.
- **When.** The owner approved the exact predicate and counts on 2026-12-30 at 22:29 CT. At 23:07 CT they chose to run the conversion at 05:02 CT on 2026-12-31, **whether or not Phase 1 is live**.
  - **Converting first is safe.** Today's code reads a converted value as `Math.abs(callRatio)`, which is the right clarity. The old gate (`< 1.5`) passes every converted value, but both detectors are paused (`isUwTunedRulePausedForDay`).
  - **Waiting would cost more.** If Phase 1 ships after about 08:05 CT, the conversion could not run until 15:15 CT.
  - **Time windows.** The run stays outside the Neon night window (18:00–05:00 CT) and outside 08:15–15:15 CT on weekdays. The script checks both at start. Between batches it stops from 17:55 CT, and on a weekday from 08:10 CT.
  - The UPDATE is idempotent. The script converts only the ids in its backup, so it can't pick up rows written after the export.
- **If the deploy misses the first ladder** (about 08:25 CT), the old code writes old-scale rows for 12-31. Those need a second pass: a new stamp, a backup of the rows dated 12-31 or later that still match the rule, and fresh owner approval of those counts. It runs after 15:15 CT. Until then the new code treats those rows as no reading: the gate refuses them (section 3), and `clarity` scores them a neutral 0.5 (section 1).
- **Undo.** Restore the backup and revert Phase 1 together. Otherwise the column ends up on mixed scales: undone rows on the old scale, new rows on the new one. The backup doesn't hold rows written after the export. The ones the new code wrote after the deploy are on the new scale, so the undo also runs `SET call_ratio = 1 / call_ratio WHERE call_ratio <> 0 AND abs(call_ratio) < 1` on both tables. After the restore, only those rows match it: an old-scale value is 0 or at least 1 in size. Older Parquet backups that hold `call_ratio`, such as the 12-28 zero-batch files under `docs/tmp/p22-dryrun-2026-12-27/`, are on the old scale, so a restore from one after this change needs the 1/x step.
- **Script.** A one-off script under `docs/tmp/gex-call-ratio-2026-12-30/`, modeled on `docs/tmp/p22-dryrun-2026-12-27/ws-zero-cleanup.py`: `--export` (backup and verify), `--dry-run` (counts per date), `--apply`.

### 3. The put lottery gate keeps letting through exactly the same strikes

The gate passes today when `old < 1.5`, and refuses when the value is null or NaN. Under the reciprocal:

- a negative value stays negative;
- 0 stays 0;
- values from 1 up to 1.5 become values above 2/3, up to 1;
- 1.5 and above become values above 0, up to 2/3.

So the gate becomes: pass when `callRatio <= 0 || callRatio > 1 / t.CALL_RATIO_MAX`. It refuses null and NaN as today, and also **refuses any value larger than 1 in size**. Such a value can only be an old-scale row: one the conversion missed, one written by the old code after the export, or one restored from an older backup. Without that refusal, an old-scale 4 (calls 100, puts −60), which the tuned rule refused, would pass as if it were above 2/3. `CALL_RATIO_MAX` keeps its value, 1.5, because that is the number the rule was tuned on. Its comment says it is on the old scale, and the gate's comment says what the gate passes in plain words: puts outweigh calls or the flow is balanced; or calls outweigh puts by more than 5 to 1, a band the old cutoff let through. Whether that band is wanted is a question for whoever retunes the lottery for GEXBot data. This change keeps it as tuned.

Rows the conversion touches and rows the new formula writes go through the same mapping, so a backfill after the change makes the same decisions it made before it.

### 4. Research copy

`scripts/refine_spy_qqq_and_oos.py` filters on `call_ratio < 1.5`, twice: for its I events and its L events. Both get the same translated condition, in its own Python-only commit.

## Phases

1. **Code**, in commits pushed together. All are owner reads: `src/utils/` and the lottery finder are trade math. Phase 1 touches about ten files, over CLAUDE.md's five per phase, a limit the owner treats as soft. 1a is split into two commits to stay within it.
   - **1a, GexTarget:**
     - `src/utils/gex-target/features.ts`: `computeCallRatio` and its doc.
     - `src/utils/gex-target/scorers.ts`: `clarity`, including the out-of-range rule in section 1.
     - `src/utils/gex-target/types.ts`: the `callRatio` doc.
     - `src/hooks/useGexTarget.ts`: the stale `openingCallStrike` / `openingPutStrike` JSDoc. It should describe the `|callGexDollars|` / `|putGexDollars|` rule the code uses. The code doesn't change.
     - Tests:
       - The new formula, with the table in section 1 and one positive-put row that gives the same answer.
       - `clarity` at 0.5, 1, −1, NaN, and old-scale values on both sides: 1.5, 199, −1.5 and −199 each give 0.5. Old-scale negatives are the most common kind: 611,911 of the backed-up `gex_target_features` rows are −1 or below.
       - `src/__tests__/utils/gex-target.integration.test.ts`: its fixtures use positive puts (around lines 233 and 308). Switch them to negative puts, the sign UW sends. The balanced fixture becomes near-balanced, for example calls 1e3 and puts −0.99e3. An exactly balanced pair gives 0 under the old code too, so it can't catch the bug. That fixture should score clarity near 0, and a one-sided one near 1.
   - **1b, the put gate:**
     - `api/_lib/periscope-lottery-finder.ts`: the gate (section 3) and its comments.
     - `api/_lib/periscope-lottery-types.ts`: the `CALL_RATIO_MAX` comment.
     - Tests in `api/__tests__/periscope-lottery-finder.test.ts`:
       - The gate at −4, −1, −0.5, 0, 0.6, 2/3, 0.7, 1, 4, 199, null and NaN. The old gate passed every old-scale negative, and the new one refuses those below −1, so −4 pins that.
       - An equivalence check: across a grid of (calls, puts) pairs with negative puts, the old gate on the old value decides the same as the new gate on the new value. Use whole-number pairs, including some exactly on the cutoff (calls five times puts in size, such as 500 and −100). Decimal pairs can differ by one unit in the last place at 2/3.
       - Four existing tests need new values:
         - **The two fire tests:** "accepts post_neg OR post_pos charm" (0.5, expects a fire) and the per-slot two-fire test (0.6, expects two). 0.5 and 0.6 can't occur on the old scale, which holds only 0, ±1 and values larger than 1 in size. Their reciprocals (2 and about 1.67) are out of range, so the new gate refuses them. These two tests take values the new gate passes instead (as built: −0.5 and −0.6).
         - **The two refusal tests:** "rejects when call_ratio >= 1.5" (2.0) and "rejects per-slot rows that fail call_ratio cap" (1.9). Left as they are, they would pass, but only because the out-of-range rule refuses them. Translate them by 1/x (0.5 and 1/1.9), so they pin the 2/3 cutoff.
2. **Research copy** (Python-only commit): section 4.
3. **Data:** the backup and the UPDATE (section 2), after the owner approves the predicate and counts.

The code has to be live before the first ladder write on 2026-12-31. `fetch-gex-0dte` is scheduled from 13:00 UTC (07:00 CT), and its market-hours gate lets it write from about 08:25 CT. Phase 3 runs at 05:02 CT on 2026-12-31, whether or not the deploy has landed (section 2, "When"). If the deploy misses the first ladder, section 2 describes the second pass.

## Interactions

- **Branch `fix/lottery-gex-lookup`** (held for the owner's read) also edits `periscope-lottery-finder.ts` (`fetchGexTarget`'s code and comment) and `refine_spy_qqq_and_oos.py` (one comment line above `fetch_gex_target`), in other hunks. Whichever lands second rebases. That branch's comment says a zero row passes the put gate by being "under the put gate's CALL_RATIO_MAX". After section 3, a zero passes through `<= 0`, so whichever branch lands second rewords that clause. It also edits the test file Phase 1b edits, and adds `api/__tests__/periscope-lottery-gex-zero-pglite.test.ts`. That file's test "rejects a zero gex row whose call_ratio alone would pass the put gate" seeds `callRatio: 0.6`. Section 3's gate refuses 0.6 by itself, so the test would still pass with the zero check deleted. Whichever branch lands second changes that value to one the new gate passes, such as 0.8, and rewords the file header's "under CALL_RATIO_MAX" premise.
- **The stored-values check** (`docs/superpowers/plans/2026-12-29-stored-values-check.md`, being built) checks `gex_target_features` against its own history. Phase 3 converts the whole history at once, so the column stays consistent with itself. But its `size` figure is the average of `abs(x)`, so figures from a sweep or a published history taken before Phase 3 would be on the old scale. Its sweep (Task 7) runs after Phase 3. Its `signed` list for `gex_strike_0dte` already names `put_gamma_vol`.
- Nothing in `ml/`, `nightly/`, `sidecar/` or `uw-stream/` reads either `call_ratio` column. The search: `call_ratio|callRatio` across the repo, without `node_modules`, `.worktrees` and `docs/tmp`. `ml/src/moc_gex_regime.py` only matches `put_call_ratio`, a different value.

## Open questions (with the default taken)

1. Convert `periscope_lottery_fires.call_ratio` too? **Default: yes**, under the same rule, so that the stored gate inputs, the feed API and any backfill or study that reads them use the same scale as the finder.
2. Rename `CALL_RATIO_MAX`? **Default: no.** Keep the tuned value and translate it in the gate, so the backtested number stays visible.
3. Retune the clarity weight or the tier cutoffs now that clarity runs from 0 to 1? **Default: no.** Both were set for a 0 to 1 clarity (`docs/superpowers/plans/gex-target-rebuild.md`, C.3.5), which is what this fix restores.
