# Daily stored-values check (design)

**Date:** 2026-12-29. **Status:** approved by the owner on 2026-12-29. The build plan was approved the same evening and is being built. It had two adversarial reviews and every finding is settled here. The second round's fixes weren't reviewed again, because two rounds is the limit; the new rule for what counts as normal (section 3) was tried on made-up data instead.

## Goal

Every night, compare what the database stored for the last session with what it normally stores, and email the owner when something looks broken.

## Why

The owner wants fewer bugs and wants existing ones found sooner. A read of the project's memory notes (2026-12-28) listed 481 bugs that reached production. 55 of them lived 60 days or more, and about 20 of those left a mark in the stored rows that a simple rule can see: a column all zero, empty, frozen or a new size, or a ticker with no rows. The 18 listed under "Which long-lived bugs it would have caught" are the ones this design can catch, and ten of them lived 204 days or more. Two searches of the repo (2026-12-29) found one check that compares stored columns with their own history: `check_stationarity` in `ml/src/health.py`. It covers six `training_features` columns and runs only by hand.

This was planned once. `live-data-integrity-2026-11-06.md`, P1.1, lists most of these checks and was never built. This design replaces P1.1 and changes three things:

- P1.1 sent Sentry warnings from a Vercel cron, and a plain warning there emails nobody.
- It had no way to notice a table nobody listed.
- It had no plan for columns that were already broken when the check started.

P1.1 had a second use: a script to run before and after every backfill. `stored_values_cli.py` (Phase 1) takes that over.

## Owner decisions

- 2026-12-29: "Yes, write the design". A document only.
- 2026-12-29: it runs as **a step in the nightly job**, picked over a new after-close cron and over checks inside each writer.
- 2026-12-29: "Approve, write the plan", after reading this design with the four calls at the end.

## Approaches considered

|                      | Approach                          | Trade-off                                                                                                                                                 |
| -------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A (owner's pick)** | A step in the nightly Railway job | Runs after nearly all the day's fills. No new schedule or paid monitor, and the job's alerts already email. It is Python, and it adds some night compute. |
| B                    | A Vercel cron after the close     | TypeScript, and the owner hears the same evening. One more cron and monitor, a run-time limit, and it misses what the nightly job fills in.               |
| C                    | Checks inside each writer         | Catches a bad value in minutes. Every writer needs its own, and a stopped writer can't report itself.                                                     |

## Goals

1. A stored column that breaks is in the owner's inbox before the next open.
2. A table that stops being written, or a new table nobody listed, is reported.
3. Columns that are already dead, missing or mostly empty are listed once, at the start.
4. An email means something to act on. Target after tuning: at most one false finding a month.

## Non-goals

- **Wrong formulas, look-ahead in a study, a screen reading the wrong field.** The rows look healthy.
- **Values that need a second source to judge**, such as a candle built from the first seconds of its minute, or a futures bar that mixes contract months.
- **Intraday alerts.** `uw-stream` has its own live watches (`_RowsWatch`, `stuck_sockets.py`), and the write-time guards stay (`reportSkippedWrite`, `closedBucketsOf`).
- **Fixing or rewriting data.** The step only reads Neon.
- **R2 files.** `tape_convert.py` already checks the tape.
- **Text and JSON columns**, such as `flow_quad`, `gamma_curve` and the `raw_payload` columns, beyond asking whether they are empty.
- **A wrong size that is older than the history.** If a column has been in the wrong unit for more than 60 sessions, nothing in its own past says so.

## Anti-goals (a failure even if it works)

- An email every night that the owner learns to ignore.
- A broken value that turns into "normal" because it has been broken for a few weeks.
- A list somebody has to remember to update.
- A stored price, premium or Greek in a Sentry event.

## How the nightly job works today (read 2026-12-29)

- It starts at 07:15 UTC, Tuesday to Saturday (1:15 AM CT in winter, 2:15 AM in summer), and covers the session that closed the day before (`nightly/README.md`).
- **Most of the day's fills are done by then, but not all.** `market_internals` gets a session on the next weekday evening (`fetch-market-internals.ts`), `futures_session_stats` has a second pass at 12:30 UTC, and `day_embeddings` finishes at 23:00 UTC.
- `STEPS` in `nightly/src/pipeline.py` lists the steps. `lazy_step` isolates each one: a step that raises fails alone and is reported. A step returns `StepResult(status, counts, detail)`, where `detail` is a fixed phrase because it is part of the Sentry fingerprint.
- `nightly/src/outcome_check.py` is the closest example: one query through `connect_db`, a pure judge, then `sentry_sdk.capture_message` with its own fingerprint.
- Every event carries `service=nightly`. Sentry rule 6262727 emails a new or returning issue at any level (`nightly/README.md`, "Alert meanings"; the live rule wasn't opened for this design). An issue auto-resolves after 12 quiet hours, so the same issue on the next night emails again.
- `ResearchStore` (`nightly/src/research_store.py`) reads and writes files in R2 under `research/`. A missing key returns None; any other read error raises.
- `calendar_nyse.py` has the holidays and `EARLY_CLOSE_DATES`.

## Design

### 1. The table list

`stored_values_tables.py` names every base table in the `public` schema (not views), once, in one of four classes:

| Class     | Meaning                                          | Examples                                                                                                                                                                                                                                                                                                                                |
| --------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `feed`    | Rows all through every session                   | `spot_exposures`, `strike_exposures`, `gex_strike_0dte`, `flow_data`, `index_candles_1m`, `etf_candles_1m`, `market_internals`, `futures_bars`, `futures_snapshots`, `gexbot_snapshots`, `periscope_snapshots`, `strike_iv_snapshots`, `nope_ticks`, `vega_flow_etf`, `zero_gamma_levels`, `ws_net_flow_per_ticker`, `dark_pool_prints` |
| `daily`   | One batch of rows a session                      | `outcomes`, `training_features`, `vol_realized`, `vol_term_structure`, `oi_changes`, `greek_exposure_strike`, `net_flow_per_ticker_history`, `futures_session_stats`, `day_embeddings`                                                                                                                                                  |
| `events`  | Rows when something happens, so the count varies | `lottery_finder_fires`, `silent_boom_alerts`, `interval_ba_alerts`, `vega_spike_events`, `market_alerts`, `market_snapshots`                                                                                                                                                                                                            |
| `skipped` | Not checked, with the reason written beside it   | `panel_prefs` (user action), `day_labels` (filled only when the owner writes a review), `schema_migrations`, `ml_findings` (its pipeline has been switched off since April), `periscope_lottery_fires` (its detectors are paused on GEXBot data)                                                                                        |

Each checked entry holds:

- **How to cut a session:** the day column, or a timestamp cut as one of two day types. `cash` is the ET day. `cme` runs from 17:00 CT the evening before to 16:00 CT, for futures, so every weekday has the same 23 hours.
- **`day_rule`:** how the writer fills its own day column, which can differ from the session cut. `futures_snapshots` stamps the ET calendar date, so a row at 18:05 CT on Monday says Monday, though it belongs to Tuesday's futures session. `wrong day` checks against this rule.
- **What to group by:** one or more columns or expressions. `ticker` is enough for most tables. `periscope_snapshots` groups by `panel`, because one `value` column holds gamma, charm and vanna. `strike_exposures` groups by ticker and by ladder (0DTE, later expiry, all expiries), so one dead ladder can't hide behind the others. A column that only says where rows came from is never part of the group, because a change of source is one of the things to compare across.
- **The groups that must be there**, where the writer's list is fixed (SPX, SPY and QQQ for `strike_exposures`). This catches a label that never arrives.
- **`window`:** for a feed, the hours its rows belong in.
- **`lag`:** 1 when the writer finishes a session after 07:15 UTC, so the session before is judged. Known today: `market_internals`, `futures_session_stats`, `day_embeddings` and `takeit_health_daily`. Phase 1 reads each table's writer and its schedule to fill this in. History can't show it, because late rows have arrived by the time anyone looks.
- **`keeps`:** how long rows stay, for tables that are trimmed (`ws_option_trades`, `ws_gex_strike_expiry`, `gexbot_snapshots`, `gexbot_api_capture`). A session older than that is never read, so trimmed rows can't look like missing ones.
- **`tape_columns`:** outcome columns that only the nightly tape fills. They keep their own last-judged session, which waits until that day's tape has landed.
- **`signed`:** the few group and column pairs that must go negative sometimes (`$TICK`'s `low`, but not `$TRIN`'s).
- **`ignore`:** columns to leave out, each with a reason.

**Columns are not listed.** The step reads `information_schema.columns`. Every column gets the `empty` rule. Number and true/false columns get all of them, apart from ids and `ignore`. A column that holds a list of numbers (`ws_periscope_expiries`) is read item by item. A new column is covered the night after it ships.

**A new table has to be classified when it is created.** A test in `api/__tests__/` compares the tables in `db-migrations.ts` with this list and fails on a missing one, so whoever adds a table hears it from `npm run review`. Without that test the owner would get an email for every new table: 14 were added on 5 dates since 2026-11-07. The nightly step still reports a table that is in the database but not in the list, or in the list but gone, as a backstop.

### 2. Reading a session

For each table, group and column, one aggregate query takes: rows, empty values, zeros, negatives, lowest, highest, sum, and average size (`avg(abs(x))`). For each group it also takes the first and last row time, the number of moments, and the number of moments where a column is zero on every row (an all-zero ladder among good ones). None of these needs a sort. NaN and infinity count as empty and stay out of the other figures, so one bad value can't spoil an average or the history file.

- **Tables indexed by ticker first** (`strike_iv_snapshots`, `etf_candles_1m`, `zero_gamma_levels`, `net_flow_per_ticker_history` and others) are read one ticker at a time, so each query uses the index instead of the whole table. The tickers come from the index itself, one short lookup each ("the next ticker after this one"), so a new ticker is seen without a full scan.
- **`ws_option_trades` is sampled.** A session is about 12 GB, so the step reads four one-minute windows through the `executed_at` index: 15 minutes, 2 hours and 4½ hours after the open, and 10 minutes before that day's close. An early close drops the third window. Each window must have rows. The row-count and time-of-day rules don't apply to a sampled table. `ws_net_flow_per_ticker`, which also has a time index, is sampled the same way if its day takes over 30 s in Phase 1.
- **Read only.** The connection sets `default_transaction_read_only`, with a 60 s timeout per statement. A table that fails or times out becomes a `not checked` finding, and the rest go on.

### 3. What "normal" is

For each table, group and column, the step keeps the figures of past sessions in one dated file, `research/stored-values/history/{date}`. Each night it judges every table from that table's own last judged session, oldest first. Normally that is one session. After a missed night it is two or more.

**A session counts as healthy only when it is 10 sessions old and no rule has flagged it.** The healthy list is the last 20 of those.

- **Why the wait:** some rules need several sessions to be sure (three, five or ten in a row). Without the wait, the first bad days would join the healthy list before the rule could fire, and the rule would then compare bad with bad.
- **A rule that counts several sessions flags all of them**, not only the last one.
- **A flagged session never joins.** So a column that breaks and stays broken for months is still compared with the days before it broke, and closing a finding doesn't let the broken days back in.
- **While a finding is open, the healthy list of what it covers stays as it is** (as built, 2026-12-31). A fault can start on a night too thin to show it, and such nights would otherwise become normal and close the finding. So the sessions still waiting are flagged too, good ones included. Two exceptions: a list with fewer than 5 sessions keeps growing, or its finding could never close; and `no rows`, `wrong day` and `outside its window` leave the list alone, because one session's own rows settle those. A first read or a restart opens nothing, so there each finding flags the sessions waiting at that moment.
- **A night with all-zero moments counts as flagged even when `zero` couldn't be raised,** because each moment had too few rows that night in a column that usually has enough (as built, 2026-12-31).
- **An early close never joins.** A session where a column is all zero or all empty doesn't count for `size`, so a column that starts empty and is then filled raises nothing.
- **A new column** gets the no-history rules at once, and the comparing rules after 15 sessions.

I tried this rule and the earlier draft's rule (no wait) on made-up data on 2026-12-29:

| Case                                                         | No wait                                     | 10-session wait  |
| ------------------------------------------------------------ | ------------------------------------------- | ---------------- |
| A one-row-a-day column turns zero                            | Found on the 10th bad day                   | Found on the 3rd |
| A column is empty for its first 7 or 9 sessions, then filled | False finding, still open 40 sessions later | None             |
| A column is dead for 25 sessions, then fixed                 | Closes the day it is fixed                  | The same         |
| 300 healthy sessions                                         | None                                        | None             |

**A repair or a unit change** goes in the accepted file as a restart (section 5). The step then drops that column's history and reads its last 30 sessions from Neon again, so the old scale doesn't linger. A table with no history starts the same way.

**Order of writes:** the report, the email, `open.json`, and the history last. If the step dies halfway, the next night judges the same session again. That can repeat an email, but it never loses a finding. A finding that opens and closes within one catch-up run is still emailed, marked "passed since". When every table is already judged, the step ends at once, so a second run on the same session (after a holiday Friday) does nothing.

### 4. The rules

**Rules that need no healthy history:**

| Rule                 | Finds                                                                                   |
| -------------------- | --------------------------------------------------------------------------------------- |
| `no rows`            | A feed or daily table, or a group that must be there, has nothing for the session       |
| `unknown table`      | A table that isn't listed, or a listed one that is gone                                 |
| `wrong day`          | Rows whose own timestamp disagrees with their day column, by that writer's `day_rule`   |
| `outside its window` | Feed rows from before the open or after the close, where the writer shouldn't store any |
| `never negative`     | A `signed` pair with no negative value in the last 5 sessions judged                    |
| `dead column`        | Always empty, always zero or always one value, in all of the last 10 sessions judged    |

**Rules that compare with the healthy list (at least 5 sessions on it):**

| Rule                            | Finds                                                                             | Starting threshold                                                                                                                                                               |
| ------------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gone`                          | A group that used to be there, though nobody listed it                            | Rows in at least 16 of 20, none now                                                                                                                                              |
| `silent`                        | An `events` table that has stopped                                                | Rows in at least 16 of 20, none for 3 sessions in a row                                                                                                                          |
| `few rows`                      | A partial day                                                                     | Under half the usual count                                                                                                                                                       |
| `started late`, `stopped early` | A feed that died at noon                                                          | More than 30 min from its usual first or last row                                                                                                                                |
| `empty`, `zero`                 | Values that turned empty or zero, on all rows, one group's rows, or whole moments | Share up by 20 points, and above any healthy session. For `zero`, also a single all-zero moment, where a moment averages 10 or more rows and no healthy session had one          |
| `frozen`                        | One value all day in a column that normally moves                                 | Lowest = highest over 10 or more rows                                                                                                                                            |
| `copied`                        | The day before, stored again                                                      | Lowest, highest and sum all equal to the previous session's, over 10 or more rows, in a column that normally changes                                                             |
| `size`                          | A unit or source change                                                           | Average size over 3× the highest healthy session or under a third of the lowest, over 10 or more rows; or the median of the last 5 sessions over 3× away from the healthy median |

"Normally" means in at least 90% of the healthy sessions.

**Which rules run where:**

- **Groups with fewer than 10 rows a session** (`training_features`, `outcomes`, `futures_session_stats` by product) are noisy one value at a time. There, `copied` needs every row to repeat, `zero` needs three sessions in a row, and `size` uses only the five-session shift. The design review worked out that the one-night `size` rule alone would raise about one false finding a night on `training_features`.
- **Tables with 10 or more tickers** (`ws_net_flow_per_ticker`, `net_flow_per_ticker_history`) raise `size` and `few rows` only when at least half the tickers shift the same way. One company's earnings day can pass 3×, but a unit or source change hits them all. A group that must be there, such as SPX, is still judged on its own.
- **`events` tables** get `silent`, `empty`, `zero`, `wrong day` and `dead column`. `silent` is off for tables that fill only while the owner uses the app (`market_snapshots`).
- **Early closes** use that day's close for the row count and the last-row time, and skip `size`. Futures skip the count and time rules on those days.

**Two named rules with their own query:**

- `index is a multiple of its ETF`: the SPX/SPY or NDX/QQQ minute ratio, rounded to four decimals, is the same in more than half the session's minutes.
- `input without output`: a ticker has trades in every one of the last 20 sessions and no Lottery Finder fire in any of them. The same for Silent Boom, judged on its own. Trades are kept two days, so this rule starts working after 20 nights.

The thresholds are starting values. Phase 1 tunes them on real history, and the tuned values are recorded here.

### 5. Accepting something

Some columns are healthy and always zero, and some changes are deliberate. `stored_values_accepted.py` holds those, each with table, column, group if any, rule, reason and date. An entry either accepts the finding for good or restarts the column's history from a date (a vendor changed units, or a repair rewrote the old rows). A finding ends in one of two ways: a later session passes, or an entry says why it is fine.

### 6. What the owner gets

**One findings email a night at most, and only when there is something new.** Example, with made-up findings:

```text
Stored values look wrong: flow_data spy_etf_tide +2 more

NEW
  flow_data · spy_etf_tide · ncp: all zero (usually 1% zero)
  futures_bars · DX: no rows (usually 1,380)
  strike_exposures · SPX 0DTE · call_vanna: 6x its usual size
STILL OPEN (1)
  zero_gamma_levels · QQQ · confidence: one value all day, since 12-22
```

- **New findings** send one error-level event whose fingerprint includes the session date, so each such night opens its own issue and emails.
- **Findings already emailed** don't send on their own. `open.json` marks each one `mailed`. The run for the last session of a week sends one reminder if any are still open.
- **The lines go in the message text**, not in the event's extras: the Sentry SDK keeps only the first 10 items of a list. The email has at most 20 lines, and the report has the rest.
- **A whole table that fails one way is one line**, not one per column.
- **Names, counts, shares and ratios only.** Never a stored value: the nightly job keeps market data out of Sentry (`monitoring.py`).
- The full report goes to `research/stored-values/reports/{date}.md`, and the open findings to `research/stored-values/open.json`.

### 7. Where it sits, and what it costs

- **Order:** after `interval-ba-tape`, before `lottery-refit`. It then sees what the night filled in, and the long steps can't squeeze it out.
- **Time:** `STORED_VALUES_BUDGET_SECONDS` = 600. The runner only reserves that time and would let the step run for hours, so the step stops itself: it starts no query after 540 s, and each query has 60 s at most. Tables it didn't reach go first the next night, and the step ends `partial`. The steps' reserve goes from 8,400 s to 9,000 s. The window in which a tape day may start goes from 6,000 s to 5,400 s, about 27 catch-up days a night instead of 30. That matters only after an outage of about a month. `test_deadline_constants_bound_the_run` still holds at the enrich cap: 9,900 + 7,200 = 17,100 of 18,000 s.
- **Money (worked out, not measured):** Neon bills $0.106 per CU-hour and runs at 2 to 8 CU (`2026-12-07-neon-overnight-sleep-design.md`). A full ten minutes a night is $0.75 to $3 a month. Phase 1 measures the real time.

### 8. When the check itself fails

| Failure                                | What happens                                                                                                                                                     |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The step raises                        | The job reports a failed step, and that emails. The next night judges the missed session too                                                                     |
| The step runs out of its 10 minutes    | It ends `partial`, and the job's `nightly step partial` warning emails. If Phase 1 shows this would be common, the budget or the sampling changes before Phase 2 |
| One table's query fails                | A `not checked` finding, emailed once like any other. The step still ends `ok`                                                                                   |
| More than a quarter of the tables fail | The step ends `failed`                                                                                                                                           |
| R2 can't be read                       | The step fails. It never treats "can't read" as "no history"                                                                                                     |
| Fewer than 5 healthy sessions on file  | Only the rules that need no healthy history run for that column; `columns_without_history` counts them                                                           |
| Sentry is down when the email goes out | The step can't tell, because the SDK sends in the background and hides errors. The finding stays in the report and in the weekly reminder                        |

## Which long-lived bugs it would have caught

From the bug list, with the days each one lived. "Rule" is my mapping, and Phase 1 proves each one with a test.

| Bug                                                         | Days | Rule                                    |
| ----------------------------------------------------------- | ---- | --------------------------------------- |
| SPX and NDX candles stored as fixed multiples of ETF prices | 262  | index is a multiple of its ETF          |
| Lottery Finder never fires on index chains (open)           | 233  | input without output                    |
| Pre-open strike polls stored the prior session's book       | 226  | wrong day                               |
| Flow ratio stored pre-open rows from the prior close        | 219  | outside its window                      |
| ETF tide stored as zeros                                    | 218  | zero                                    |
| All-zero strike ladders stored as data                      | 213  | zero (a single all-zero moment)         |
| `iv_monitor` had no writer                                  | 211  | no rows (skipped now it is replaced)    |
| Futures snapshots held stale values                         | 208  | frozen                                  |
| TICK had no negative values                                 | 206  | never negative                          |
| Breadth internals stored as zero                            | 204  | zero                                    |
| SPXW alert rows all had an empty spot                       | 192  | dead column                             |
| The sweep flag was never set                                | 192  | dead column                             |
| Range position empty on fires                               | 150  | empty                                   |
| Fire outcomes empty                                         | 138  | empty (`outcome-check` covers it today) |
| Next-day saves filed under the day before                   | 129  | wrong day                               |
| Periscope charm changed units with a source change          | 129  | size (grouped by `panel`)               |
| Vanna changed units (4 to 8 times)                          | 123  | size                                    |
| Alert enrichment stored as empty                            | 112  | empty                                   |

**It would have missed:** minute candles frozen at their first seconds (222 days), several contract months in one futures bar (215), two readers asking for SPXW where the rows are stored as SPX (212), exit prices 100 times too high (184), dollar index bars that nothing ever wrote live (85), and every bug in a formula, a study or a screen.

## Phases

Each phase ships on its own, with its tests.

**Phase 1: the figures, the rules and the first sweep.** No nightly step and no email.

- **1a, reading:** create `stored_values_tables.py` and `stored_values_figures.py` (builds and runs the queries) in `nightly/src/`, their tests in `nightly/tests/`, and the table-list test in `api/__tests__/`.
- **1b, judging:** create `stored_values_judge.py` (pure rules and history), `stored_values_accepted.py` and `stored_values_cli.py`, with their tests. The CLI takes `--from`, `--to` and `--table`, only reads Neon, prints the report and writes local files. Run before and after a backfill, it judges the refilled days against the healthy days outside them.
- **1c, the first run:** run the CLI against production between 05:00 and 08:00 CT or 15:30 and 18:00 CT: the last 60 sessions, or 25 for a table over 500,000 rows a day. Record here the seconds per table, the size of the history file, the tuned thresholds, and the false findings per table.
- **The sweep:** list every finding from every rule in those sessions, plus every column that is more than half empty or half zero throughout, because a column that was always bad has no healthy past to be compared with. The `verifier` agent checks each one before the owner sees it. The owner then gets one list: broken (with a proposed fix), or healthy (goes to the accepted file).

**Phase 2: the nightly step, quiet.**

- Create `nightly/src/stored_values_step.py` and its test. It reads, judges, and writes the history, the report and `open.json`. It sends no findings email, so nothing is marked `mailed`.
- Start it from Phase 1's history, not from nothing: run the CLI again that afternoon and upload its history file, with the sweep's broken sessions flagged.
- Modify `constants.py`, `pipeline.py`, `tests/test_pipeline.py` and `nightly/README.md` (step list, budget table, alert meanings).
- Run five nights. A Claude session checks every finding against the data, fixes or accepts it, and records the result here. These nights also show any late writer that `lag` missed.

**Phase 3: emails on.**

- Add `report_stored_values` to `monitoring.py` and flip `STORED_VALUES_EMAIL_ENABLED`, a constant like `PROMOTION_ENABLED`.
- **Gate, both parts:** the tuned rules raise at most 3 false findings over Phase 1's 60 sessions (about one a month), and five quiet nights pass with no failed or partial step and at most one false finding. If it passes, the emails go on and the owner is told. If not, the rules are tuned and the five nights start again.
- The first live email lists whatever is still open as new. The owner is asked once whether it reads well.

**Pushes:** every phase touches `/nightly/src/**`, so each one goes out after 15:00 CT and outside 07:15–12:30 UTC. From Phase 1a on, so does any migration that adds a table, because it adds a line to the list.

## Tests

- **Judge:** one test per row of the bug table, with made-up numbers, named for the bug. 40 healthy sessions give no findings, on a feed, a one-row-a-day table and futures (Friday included). An early close gives none.
- **History:** a column broken for 30 sessions is still open on the 30th. One that breaks, recovers and breaks again two sessions later is caught both times. Two missed nights are judged in order. Judging the same session twice changes nothing. The four cases in section 3's table are tests too, and so is a column that is 6× its size from one day on.
- **Findings over time:** new, then still open, then the weekly reminder, then closed. An accepted entry silences only its own column and rule. A restart date empties the older history.
- **Figures:** the query text for a table with one group column, with several, with none, read per ticker, with a lag, and sampled on a normal day and an early close. A session older than `keeps` is not read. A timeout becomes `not checked`, and the next table still runs.
- **Table list:** a table made in `db-migrations.ts` and missing from the list fails the test by name.
- **Step:** an R2 read error fails the step. A failure after the email and before the history write judges the session again the next night. No query starts after 540 s, and the tables left over go first next time. A NaN in a column doesn't stop the history write. One failed table ends `ok`; more than a quarter ends `failed`. The event text holds no stored value and at most 20 lines.
- No test reaches a real database: the connection is a mock, as in `test_outcome_check.py`. The SQL itself is proven by the Phase 1 run.

## Data dependencies

- **Reads:** all listed Neon tables and `information_schema`. **Writes:** R2 under `research/stored-values/`.
- **No** migration, env var, API call, cron, Sentry monitor or alert rule, and no new package.
- The `ws_iv_term_structure` and `ws_interpolated_iv` tables join the list as feeds once their writer is live (planned for 2026-12-31). Until then they are `skipped`, with that reason.
- `iv_monitor` is `skipped` with the reason "replaced by the live IV feed", as planned in `docs/superpowers/plans/2026-12-28-uw-iv-capture.md`.

## My calls, for the owner to check

1. **One findings email a night at most, only for new findings, plus a weekly reminder.** The alternative was an email every night while anything is open.
2. **Emails switch on by themselves** when Phase 3's gate passes.
3. **History lives in R2, not in a new Neon table**, which avoids a migration.
4. **The list lives in code**, so accepting a finding is a commit with a reason. The price: a migration that adds a table also adds a line here, and then has to be pushed after 15:00 CT.

## Open questions

None that block the build.

## Changes made while planning (2026-12-29)

The build plan is `docs/superpowers/plans/2026-12-29-stored-values-check.md`. Reading every table's writer changed or added these. None changes an owner decision.

1. **`periscope_lottery_fires` is skipped, not an `events` table.** Its detectors stop early on GEXBot data, so it gets no rows.
2. **`market_snapshots` is judged a session late** (`lag` 1), against `created_at`. A save made the next day under the day before doesn't exist yet when the nightly job runs.
3. **`day_rule` is a yes or no.** Every writer that can be checked stamps the ET date.
4. **Fires are grouped by index root** (SPXW, NDXP, RUTW, the rest), so an empty SPXW column can't hide among 80 other tickers.
5. **A true/false column in a group under 10 rows a session is left out of `dead column`.** Flags such as `is_fomc` are the same for weeks.
6. **With 10 or more groups, `started late` and `stopped early` also need half of them to shift.** A thinly traded ticker's first print wanders. `gone` is off for sampled tables, where a quiet ticker can miss all four minutes.
7. **One table gets at most 120 s a session**, then it is `not checked`. Without that, one slow table would go first every night and hold up the rest.
8. **A sixth module, `stored_values_run.py`,** holds what the CLI and the nightly step share. The accepted file also lists known-broken sessions, which never count as healthy.
9. **The built SQL is run on pglite with made-up rows**, so a wrong query shows in a test and not first in production.
10. **In a table with 10 or more groups, one that must be there is judged on its own.** Otherwise SPX could go to 6× its size among 87 tickers and raise nothing. The half counts only the groups with rows that day.
11. **`strike_exposures` is read for SPX, SPY, QQQ and SPXW only, and its two sources are judged apart.** One is the live feed, the other an evening copy of `ws_gex_strike_expiry`, which is checked itself. If the copy goes wrong for one of the other tickers, this check won't see it; the copy job reports its own failures.
12. **`ws_gex_strike_expiry` must have `SPX`, not `SPXW`.** That is the label UW sends, and since 2026-12-13 every reader maps it.
13. **`keeps` holds the time of day the cleanup runs**, so a check by hand after it doesn't call trimmed rows missing.
14. **The command stops at 18:00 CT, can carry on another day, and never judges today.** A long sweep doesn't fit one afternoon, and today's evening fills land after it. It saves every session's figures, so a threshold can be tuned without reading production again.
15. **A restart can take several nights**, so a slow table can't be stuck on one.
16. **Four tables start on trial.** `ws_option_trades`, `ws_gex_strike_expiry`, `gexbot_snapshots` and `gexbot_api_capture` keep only a session or two, so Phase 1 can't tune the rules that need several sessions on them. Until those rules have had five quiet nights there, their findings stay in the report, and the weekly email only counts them. The rules that judge one session on its own email from the start.
17. **A dropped database connection is opened again once.** If it drops twice, the run stops as if it were out of time, so one bad connection can't become a dozen false findings.
18. **One made-up 20-line email goes to the owner before the real ones start**, because nobody has checked that Sentry's email shows the whole message.

**Corrected 2026-12-30, during the build.** Another session's review found the first two. A check of the other 18 rows against how each bug really looked found the next two, and the review of the reader found the last. The sources confirm all five.

19. **`zero` also raises on a single all-zero moment.** The 213-day ladder bug was one empty snapshot at the open (F7 in `live-data-integrity-2026-11-06.md`): 1 of 78 in `strike_exposures`, which a 20-point rise can't see. It applies only where a moment averages 10 or more rows, such as a strike ladder, and only when no healthy session had one. The sweep shows whether it raises false findings.
20. **"SPXW stored as SPX" moved to the bugs it would have missed.** The stored label was right, and two readers asked for the wrong one (`82f0c31ac`).
21. **"Dollar index bars stopped" moved there too.** Its rows came from one backfill. The live subscription never worked and was removed six days later (`bc88cc685`), so there was never a feed to see stopping. The table claimed 20 bugs and now claims 18.
22. **`market_snapshots` is read for live saves only** (`is_backtest IS NOT TRUE`). Replaying a past date stores rows created today under that date, and each one would be a false `wrong day`.
23. **`futures_blocks` is cut by CME's own trade date.** `executed_at` can be empty, and those rows would have been in no session.

## Later, not part of this

- Retiring `audit-gexbot-health` and the warning half of `audit-takeit-health` once this has run cleanly for a month. That would remove Vercel crons, so it needs its own yes.
- Checks inside a few critical writers (approach C), for a bad value that can't wait until morning.
- Second-source comparisons for candles and futures bars.
