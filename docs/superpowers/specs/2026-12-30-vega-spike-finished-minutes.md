# Vega spike alert: judge finished minutes, then rebuild its history

**Status:** approved by the owner, 2026-12-30 16:06 CT: build Phase 1 with the same thresholds, and rebuild the history with the summer sessions. The adversarial review found 13 points, all settled here. Phase 1 is trade math (an alert score), so the owner still reads its diff before it ships. Phase 2 writes production data: the owner sees the dry run and two hand-checked rows before anything is written.

## Goal

The vega spike alert judges each regular-session minute once it is finished, as its thresholds were sized to, and `vega_spike_events` holds what that rule finds since 2026-04-29.

## Why

The alert watches SPY and QQQ for a minute whose directional vega flow is far larger than anything earlier that day. `monitor-vega-spike` runs every minute, reads today's bars from `vega_flow_etf` and judges the newest one (`detectSpike`). The count for the history repair, run read-only on production on 2026-12-30, found three problems. The mixed-series fix that went live the same day (`4ef4d9ea8`) doesn't touch any of them.

**1. It judges a minute that has just begun.** `fetch-greek-flow-etf` stores the minute in progress. In 98% of its runs since 2026-11-09 the newest bar was under 15 seconds old when stored, 5 seconds at the median, and the monitor reads that value. By then it holds about 15% of what the minute ends with (QQQ 5,380 against 36,687 on average; SPY 9,114 against 67,257). By the next run there is usually a newer bar, so the finished minute is never judged.

- `VEGA_SPIKE_FLOORS` was sized on finished minutes, and its comment expects about 1.4 alerts a day.
- Since 2026-04-29 the live alert has stored 26 in 169 sessions, about one every six or seven. All 26 were written within two minutes of their bar, so none came from the replay script.
- The same rule on finished regular-session minutes finds 158 in the 137 sessions that have bars, about 1.2 a day.
- Replayed over the 35 sessions since 2026-11-09 on the values as they stood each minute, today's rule finds 9 and the new one 48.
- It mostly fires by accident. In about 2% of minutes UW's next bar is late, so the newest bar is a finished one. Five of the six alerts stored since 2026-11-09 came from such a gap.

**2. Quiet pre-market minutes count as the session.** Since 2026-10-19 the bars start at 06:30 CT. The 30-minute wait (`VEGA_SPIKE_MIN_BARS_ELAPSED`) is over before the 08:30 CT open, and until about 10:20 CT most of the day's "normal" is near-empty pre-market minutes, 102 to 116 of them. An alert can fire at 08:32 CT, as SPY did on 2026-11-23, with a score in the hundreds or thousands that means nothing.

**3. The all-expiries bars are missing for 32 sessions,** 2026-07-23 to 2026-09-04, and 2026-07-22 stops at 09:50 CT. The gap is known: the summer-gap rebuild refilled only the 0DTE bars, and the all-expiries refill is step P3.5 of `docs/superpowers/plans/2026-11-05-summer-gap-phase3-retrofits.md`, with no recorded run.

## What changes for the owner

|                          | Today                                                                      | After                                                                                          |
| ------------------------ | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Alerts                   | About one every six or seven sessions                                      | About 1.2 a day, SPY and QQQ together, on about three days in four                             |
| Earliest alert           | 08:25 CT                                                                   | About 09:02 CT, for the 09:00 minute                                                           |
| Delay                    | Five of the last six came 48 seconds after the minute ended, one during it | The same 48 seconds, or a minute more when UW's next bar is late                               |
| Score                    | Thousands on some days since October                                       | Mostly 25 to 230, median 70                                                                    |
| History since 2026-04-29 | 26 rows                                                                    | 158 rows: 19 of the 26 kept, 7 dropped, 139 added, plus whatever the 33 refilled sessions hold |

## Decisions

1. **Judge the bar before the newest.** Each fetch sends the whole day in one statement, so when a later minute exists, the minute before it was rewritten after it ended. In 26,600 session bars since 2026-11-09 no later bar arrived before the minute was over, and no older answer overwrote a newer one. Replayed on that log, 48 of 48 alerts had the final value. A clock test was rejected: it would trust a bar that no fetch has refreshed.
2. **Regular session only:** bars from the open to the close, 08:30 to 14:59 CT, or to 11:59 CT on a half day. That goes for the judged bar and for the baseline. The close comes from `getMarketCloseHourET`.
3. **Look back five finished minutes in each run,** oldest first, each against the bars before it. This is needed even when every run succeeds: in about 2% of minutes two new bars arrive at once, and a rule that judged only the bar before the newest would skip one: it finds 45 of those 48. The longest wait for a later bar was 131 seconds, so five minutes also covers a few failed runs. `ON CONFLICT DO NOTHING` keeps the first verdict. Older minutes are not judged again, so a value revised hours later can't raise a stale alert.
4. **Both tickers within 60 seconds is decided from the table,** not from what fired in the same run, so SPY at 10:00 and QQQ at 10:01 count. That is what the first spec asked for ("within the same minute, or ±1 min").
5. **The four thresholds stay as they are.** The rule changes in which bars it reads, not in how strict it is.
6. **One copy of the rule.** `scripts/replay-spike-detection.mjs` carries its own copy; Phase 2's script replaces it and imports the live one.
7. **The rebuild uses the values stored now, and ends at the last session before Phase 1 went live.** Over the 35 sessions with a log, the rule finds the same 48 minutes on today's values as in the replay. From Phase 1 on, the live rows stay as they are, so a later revision by UW can't delete an alert the owner saw or add one they didn't.
8. **The monitor stays a cron of its own.** Its schedule sets the minute, not the second. Every alert stored since 2026-09-10 was written 48 seconds past a minute, which is where the 48-second delay comes from. Running the rule at the end of `fetch-greek-flow-etf` instead would cut it to about 10 seconds. That would tie two jobs together, and the page asks for new alerts only every 60 seconds. It can be done later without changing the rule.
9. **Rows before 2026-04-29 stay.** The table has no all-expiries bars for those days, and all but one of those rows were written by the replay script from finished regular-session minutes.

The seven dropped rows: SPY 04-30, 05-01 and 05-18, whose minute or whose earlier maximum UW later revised; SPY 06-15 and QQQ 07-09, fired before 09:00 CT because the mixed series counted each minute twice; SPY and QQQ 11-23, fired in the first 15 minutes because of the pre-market bars.

## What reads these alerts

`api/vega-spikes.ts` (the feed on the page), `api/cron/enrich-vega-spike-returns.ts` (fills the forward returns) and `ml/src/vega_spike_eda.py` (a study script). Nothing else in `api/`, `src/`, `ml/src/`, `scripts/` or `nightly/src/` uses a row: no score, position size or other alert. If the new rule is wrong, the feed shows wrong or too many alerts, and reverting one commit undoes it.

**The one study of these alerts found no effect.** `ml/plots/vega-spike-findings.md` looked at 38 of them, 28 with a return to the close: the direction was right 15 times in 28 (p = 0.85), and the returns were no different from those after ordinary minutes (p = 0.73). It calls the sample small. Phase 2 leaves about four times as many rows of one kind to test again, as a separate piece of work.

## Phase 1: the live rule (owner read, then push)

Files:

- Create `api/_lib/vega-spike.ts`: `detectSpike` moved from the cron unchanged, and `findSpikes(ticker, bars, last)`, which runs it on each of the last `last` bars, each against the bars before it, oldest first.
- Modify `api/cron/monitor-vega-spike.ts`: read today's all-expiries bars from the open; drop the newest bar; keep those before the close; call `findSpikes` with `VEGA_SPIKE_LOOKBACK_BARS = 5`; insert each hit; then, in every run, set `confluence` on today's rows that don't have it and have a row of the other ticker within `VEGA_SPIKE_CONFLUENCE_WINDOW_SEC`, with one `UPDATE … RETURNING`. It doesn't depend on what this run inserted, so a run that failed between the two writes is made good by the next. The metric counts what `RETURNING` gives back. The response keeps its shape: `fired` is true when any row was inserted, with the newest one's figures.
  - As built: `BOTH` counts 1 for each run that marked rows, which is one for each pair unless one run marks two pairs, or a third row joins a pair already marked.
- Modify `api/_lib/constants.ts`: the new constant, with the reason for five beside it (decision 3), and comments that say "finished regular-session minutes".
- Tests: `api/__tests__/vega-spike.test.ts` (new), `monitor-vega-spike.test.ts`, `monitor-vega-spike-pglite.test.ts`.

Tests that must exist, on real SQL (PGlite) unless marked:

| Case                                                     | Expected                                                     |
| -------------------------------------------------------- | ------------------------------------------------------------ |
| The newest bar would pass all four gates                 | No row                                                       |
| The same bar once a later minute exists                  | One row, with the finished value                             |
| 115 pre-market bars, then a spike at 08:45               | No row                                                       |
| 115 pre-market bars, then a spike at 09:00               | One row; `bars_elapsed` 30, and the MAD of session bars only |
| Spike at 14:59, newest bar 15:00                         | One row                                                      |
| Spike at 15:00                                           | No row; on a half day the same at 11:59 and 12:00            |
| Two runs missed, spike three minutes back                | One row                                                      |
| Spike six minutes back                                   | No row                                                       |
| A second run over the same minutes, with a revised value | Still one row, the first values                              |
| SPY at 10:00, QQQ at 10:01, inserted by different runs   | Both `confluence` true; at 10:02 neither                     |
| Both rows stored, then the confluence `UPDATE` fails     | That run is an error; the next one sets both, counted once   |
| Only pre-market bars, or no bars                         | No row, status `ok`                                          |
| `findSpikes` over a whole made-up day (unit)             | The same as calling `detectSpike` on every prefix            |

Checks: `npm run review`, a Strict-tier `code-reviewer`, then the owner reads the diff. After it ships, compare each session's rows with `findSpikes` over the stored bars, until the first session with at least one alert has been compared. A difference is accepted only if `vega_flow_etf_revisions` shows the bar changed after it was judged.

## Phase 2: the history (owner yes for each production write)

1. **Fill the 33 sessions,** 2026-07-22 to 2026-09-04. `scripts/backfill-greek-flow-etf.mjs` with the explicit dates: 66 UW requests, writes logged in `vega_flow_etf_revisions`. One date first (2026-08-12): about 405 rows for each ticker, the 0DTE rows unchanged, and each minute's `volume` and `transactions` at least those of its 0DTE row (the flow columns are signed, so they can't be compared that way). If UW no longer serves those days, stop and leave them empty; the rebuild then covers the 136 complete ones.
2. **Share the forward returns.** Move `enrichRow` and its helpers from `enrich-vega-spike-returns.ts` to `api/_lib/vega-spike-returns.ts`, with no change in behavior, so the script doesn't need its own copy or the cron's secret.
3. **`scripts/repair-vega-spikes.ts`**, with its logic in `scripts/_lib/vega-spike-repair.ts`, built like `repair-etf-tide.ts`: a dry run by default, `--apply --plan FILE --backup-out FILE`, `--check`, `--undo-file`. For every session from 2026-04-29 to the last one before Phase 1 went live it reads the regular-session all-expiries bars, calls `findSpikes` over the whole day and compares the result with the stored rows.
   - One transaction per date: delete the rows the rule doesn't find, insert the missing ones, correct the others in place (their `id` and `inserted_at` stay), set `confluence` both ways.
   - A session that lacks more than five of its regular-session minutes for a ticker is left alone and named in the output. Today every session outside the gap has all of them.
   - Forward returns are filled in a second step, for every row in the range that still lacks one its candles can give, not only for rows added in the same run. If that step dies halfway, the next `--apply` finishes it. A row whose minute has no candle keeps empty returns, and `--check` lists it. Kept rows already have theirs, which depend only on the minute and the price.
   - It refuses to run between 08:15 and 15:30 CT on a weekday and between 18:00 and 05:00 CT, and it refuses a plan whose stored rows have changed since the dry run.
   - After a complete `--apply`, a second one changes nothing.
   - The cleanup: delete `scripts/replay-spike-detection.mjs`, its entry in `unchecked-writers-waivers.json` and its mention in `scripts/README.md`. In `derive-vega-spike-floors.mjs`, read regular-session bars only.
4. **Run it.** The refill in step 1 comes first. Then the dry run; check two rows by hand against their raw bars, one kept and one new; show the owner the counts and those two rows; on their yes, back up, apply and `--check`.

Three commits: the shared returns helper (step 2), the script with its tests and its line in `tsconfig.scripts.json` (step 3), and the cleanup of the old script.

Tests: each action on PGlite (delete, insert, correct, confluence on and off, no bars, half a session of bars, returns that failed halfway, second run, changed plan, undo), plus one that a failed statement leaves that date as it was.

As built (2026-12-31):

- The code shipped in `db8ce0d5c`, `0ac150767`, `c9c920fa7` and `e14757482`.
- Step 1 stored 26,589 new bars and revised 2. All 33 sessions now hold 390 regular-session minutes for both tickers, and the 0DTE rows didn't change.
- Step 4 deleted 7 alerts, corrected 19 and added 175. The range now holds 194 alerts on 131 dates, with two SPY/QQQ pairs among them, and no date was left alone. `--check` was clean over 170 sessions, and separate SQL over the stored bars gives the same 194.
- Every return equals the price candles. Four late QQQ alerts lack the 30-minute return, and one of them the 15-minute one, because no candle covers it.
- The dry run fills returns on dates left alone too: it works out all of a row's returns again when one is missing, and `--apply` lists any held return that changed. None did.
- Phase 1's check: the first live alerts, SPY at 10:08 CT and QQQ at 11:20 CT on 2026-12-31, equal the rule over that day's stored bars.
- `ml/src/vega_spike_eda.py` ran on the old alerts, so its findings need a re-run before anyone uses them.

## Data and access

Tables: `vega_flow_etf`, `vega_flow_etf_revisions`, `vega_spike_events`, `etf_candles_1m` (385 or more session minutes for both tickers on every one of the 169 sessions, 215 on the two half days). No migration, env var or new cron. UW: 66 requests, once.

## Order

Phase 1 ships first and alone, because the alert is live. Phase 2's dry run waits until Phase 1 is on production, so the script imports the rule that is running. One implementer works at a time, so each phase takes its turn between the stored-values check's tasks, and both should be done before that check's first run on real data (its Task 7). That check compares `vega_spike_events` with its own past, so until Phase 2 is applied its first runs would see the higher count as a change.

## Questions for the owner

1. **About 1.2 alerts a day instead of one every week or so: is that what you want?** Default: yes, because the thresholds were set for about 1.4 a day. The alternative is to raise the floors, which would need its own look at the numbers. Either way, treat it as a prompt to look and not as a signal: the one study found no effect ("What reads these alerts").
2. **Rebuild the history as well, the 33 summer sessions included?** Default: yes.

## Evidence

Queries and results: `docs/tmp/vega-repair-2026-12-30/` (local, not in git). `newrule.sql` is the new rule on the values stored now and `newrule-asseen.sql` the minute-by-minute replay; `check-newrule.mjs` runs both on made-up bars, and they give the same alerts and figures as `detectSpike`. A `verifier` agent tried to disprove the three problems and couldn't.
