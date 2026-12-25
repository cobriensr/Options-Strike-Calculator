# Flow-sign readers: score NCP − NPP, not NCP alone

**Goal:** every reader that turns a UW premium-flow row into a bullish or bearish call uses the sign of NCP − NPP; the history those readers stored is repaired; and the research that scored them is re-run and republished.

Status: draft, 2026-12-14. Two adversarial reviews; author findings settled in the doc. Owner said "go ahead" on the defaults (00:22 CT); Q5 waits for the dry-run counts, Q7 is new. Worktree `.worktrees/flow-sign`, branch `fix/flow-sign`.

> **As built, 2026-12-14 (05:20 CT): every phase shipped.**
>
> - **Phases 1, 3, 4 and 6:** pushed and live; the commits are on `main`.
> - **Phase 2:** the full dry run through 2026-12-11 found no drift in any column, so Q5 had nothing to decide.
>   - 156 rows were applied after hand checks of 2026-12-11 and 2026-02-09.
>   - A dry run afterwards plans nothing to write.
>   - The 33 dates with no `flow_data` rows were left alone (they store 0).
> - **Phase 5:** the 12-04 refresh had not run, so its items 14–17 were folded in.
>   - The findings row, Blob `latest/` (27 PNGs) and `ml_plot_analyses` (27 rows, analyzed once) are refreshed.
>   - `ml/findings.json` and the plots are in b7326c109, and the presenting guide in 80c7106c2.
>   - The rescore (both frames, per Q7's default) is in `docs/tmp/flow-sign-rescore-2026-12-14.md`.

## Background

### The convention

For a premium source, UW's NCP is net call premium and NPP is net put premium. Each is premium bought at the ask minus premium sold at the bid. The day leans bullish when call buying beats put buying, which is NCP − NPP > 0, not NCP > 0.

Example: NCP +$100M and NPP +$300M. Both sides were bought, but puts three times as hard, so the read is bearish. A reader that checks only NCP calls it bullish.

The repo already uses this convention in `compareNcpVsNpp` (`api/_lib/tape-confirmation.ts`), `formatFlowDataForClaude` (`api/_lib/db-flow.ts`) and the `ncp_npp_gap_spx_t*` feature in `engineerFlowFeatures` (`api/_lib/build-features-flow.ts`). On the ml/ side, `cross_section_eda.py` (`mkt_tide_diff > 0`) and `lottery_weights.py` / `lottery_scoring.py` (`cum_ncp > cum_npp`) use it too.

### The one exception: `zero_dte_greek_flow`

The `flow_data` rows with source `zero_dte_greek_flow` hold delta flow, not premium. `greekFlowValues` (`api/_lib/closed-buckets.ts`) stores `total_delta_flow` in `ncp` and `dir_delta_flow` in `npp`. `upsertClosedBuckets` (`api/_lib/flow-bucket-store.ts`) writes them, and `scripts/backfill-greek-flow.mjs` maps them the same way. NCP − NPP is total minus directional delta there, which is not a direction. `formatGreekFlowForClaude` (`api/_lib/db-strike-formatters.ts`) reads each column on its own sign.

### Checkpoint times are Eastern

`CHECKPOINTS` (`api/_lib/build-features-types.ts`) counts minutes after midnight ET: "600 = 10:00 AM ET here, unlike FEATURE_SAMPLE_MINUTES_CT". `findNearestCandle` reads each row's time through `getETTime`. So `t1`–`t4` are 09:00, 09:30, 10:00 and 10:30 CT. The label's checkpoint, 630, is 09:30 CT.

### What reads NCP alone today

These were checked by the `verifier` agent on 2026-12-14, from code only. The grep it ran was `rg "flow_agreement|etf_tide_divergence"` over `api`, `src`, `scripts`, `ml/src`, `sidecar`, `nightly` and `uw-stream`, without `__tests__`. Its ml/ sweep was `rg "_ncp|_npp|\bncp\b|\bnpp\b"` over `ml/src/**/*.py`. The adversarial review then repeated the `api/` and `src/` search.

| Reader                                                             | File                                | What it writes                                                                                                                                                                         |
| ------------------------------------------------------------------ | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `computeFlowAgreement`                                             | `api/_lib/build-features-flow.ts`   | `training_features.flow_agreement_t1`, `_t2` (09:00 and 09:30 CT): the larger of the bullish and bearish counts over `AGREEMENT_SOURCES`                                               |
| `computeETFDivergence`                                             | same                                | `training_features.etf_tide_divergence_t1`, `_t2`: `spy_flow` and `spy_etf_tide` disagree                                                                                              |
| `extractLabelsForDate`                                             | `api/_lib/build-features-labels.ts` | `day_labels.flow_was_directional`: the majority side at 09:30 CT matched the settlement direction. Its query selects `ncp` only                                                        |
| `flow_analysis`, `key_findings`, `save_findings`                   | `ml/src/eda.py`                     | `ml/findings.json` section `eda`, key `flow_reliability`, and the `ml_findings` row                                                                                                    |
| `plot_flow_reliability`, `plot_flow_by_vix`                        | `ml/src/visualize.py`               | `ml/plots/flow_reliability.png`, `flow_by_vix.png`                                                                                                                                     |
| `q2_mt_agreement`                                                  | `ml/src/nope_eda.py`                | findings section `nope_eda` (Market Tide agreement with NOPE) and `nope_mt_agreement.png`                                                                                              |
| `SRC_FLOW_RELIABILITY`, `SRC_FLOW_BY_VIX`, `SRC_NOPE_MT_AGREEMENT` | `api/_lib/plot-analysis-prompts.ts` | hand-copied Python that `api/ml/analyze-plots.ts` sends Claude as each plot's method. It still reads `ncp > 0`, and the `nope_mt_agreement` description says "Market Tide (mt_ncp_t1)" |

`AGREEMENT_SOURCES` (`api/_lib/build-features-types.ts`) has 9 entries. Eight are premium sources: `market_tide`, `market_tide_otm`, `spx_flow`, `spy_flow`, `qqq_flow`, `spy_etf_tide`, `qqq_etf_tide` and `zero_dte_index`. The ninth is `zero_dte_greek_flow`.

`CHECKPOINTS` has four times, but only `_t1` and `_t2` of the two features are columns (`db-migrations.ts` and `build-features-upsert.ts`). The other two are computed and dropped.

The two readers differ only when |NPP| flips the sign: NCP and NCP − NPP have different signs. How often that happens in real data is unmeasured; Phase 5 reports it.

### Who is affected

No live number. Every reader of the three stored columns is offline ML: `eda.py`, `visualize.py`, `clustering.py`, `phase2_early.py`, `health.py`, `explore.py`, plus the owner/guest export `api/ml/export.ts` (`SELECT f.*`). No alert, panel, Take-It feature or analyze-prompt value reads them. The analyze prompt's `<etf_tide_divergence>` is a tag name; the prompt reads raw flow rows through `formatFlowDataForClaude`.

The research reaches the owner in three places:

- **The public ML carousel.**
  - It serves PNGs from Vercel Blob, not from git: `api/ml/plot-image.ts` reads `ml-plots/latest/<name>.png`. It shows the analyses stored by `POST /api/ml/analyze-plots` (`api/ml/plots.ts`).
  - The workflow that uploaded and analyzed (`.github/workflows/ml-pipeline.yml`) is `disabled_manually`; its last run was 2026-04-17 (`ml/README.md`). So a local `make` run changes neither.
  - Affected plots: `flow_reliability.png` and `flow_by_vix.png` are scored with NCP alone, and `nope_mt_agreement.png` too. `correlations.png`, `timeline.png` and `stationarity.png` plot `flow_agreement_t1`.
- **Claude's plot analyses.** `api/ml/analyze-plots.ts` sends each plot with its `ml_findings` section and its method text from `plot-analysis-prompts.ts`.
- **Rule 8 of the analyze prompt.**
  - `SYSTEM_PROMPT_PART1` in `api/_lib/analyze-prompts.ts` holds "RULE 8: Flow Signal Weighting (Data-Informed)". It quotes per-source accuracies over "36 labeled trading days (as of April 2026)", such as "SPX Net Flow: 31% (ANTI-SIGNAL)".
  - Those numbers came from `eda.py`'s `flow_reliability` (commit `a8cd902ca`, 2026-04-03), so they were scored with NCP alone. They are also stale: today's `ml/findings.json` (generated 2026-12-05) has different values.
  - The prompt repeats them in several places. Owner rule: the owner reworks the analyze prompt, so this work only reports numbers (Phase 5).

### Known data caveat

`docs/superpowers/specs/live-data-integrity-2026-11-06.md`, finding F15: the 8 ETF columns of `training_features` were 0 on 120 days from 04-02, so `etf_tide_divergence` was never true on those days. Its Tier 2 also plans `flow_data` repairs (delete the ETF zero grid, refill ETF tide, `zero_dte_index` and greek flow from 03-25, shift labels). The repair reads today's `flow_data`, not what each date's build saw. So it separates a change from the sign rule from a change from the data (Phase 2).

## Decisions

1. **The rule, per source.**
   - Premium source: the side is the sign of NCP − NPP. It needs both values; a source with either one null is left out. A difference of exactly zero counts for neither side.
   - `zero_dte_greek_flow`: the side is the sign of NCP (total delta flow), as today. It needs NCP only. Changing it is open question Q1.
2. **One owner for the rule.** `api/_lib/build-features-flow.ts` exports these pure functions, and the build and the repair both call them:
   - `flowSide(source, candle)` returns `'bull'`, `'bear'` or `null`.
   - `countFlowSides(rows, minutes, dateStr)` returns `{ bullish, bearish }` over `AGREEMENT_SOURCES`.
   - `computeFlowAgreement(rows, minutes, dateStr)` is the larger count. It is exported, and its body is unchanged apart from using the helpers.
   - `computeETFDivergence(rows, minutes, dateStr)`: `null` when either row is missing or either side has a null NCP or NPP; `true` when both sides are non-null and opposite; `false` otherwise. A zero difference gives `false`, as a zero NCP does today. It is exported.
   - `flowWasDirectional(rows, dateStr, settlementDirection)`: the majority side at 630 minutes ET as `'UP'`, `'DOWN'` or `null` on a tie, compared with `settlementDirection`. It returns `true`, `false` or `null`. `extractLabelsForDate` calls it, and its private copy of the loop goes. Its query adds `npp`.
3. **Two stated edge changes** (no silent methodology change):
   - A premium source with a null NPP was counted by `extractLabelsForDate`, which never selected NPP. Now it is left out, as `computeFlowAgreement` already does.
   - `zero_dte_greek_flow` with a null NPP was left out by `computeFlowAgreement`. Now it counts, because its rule needs NCP only.
4. **The build's upsert is unchanged.** It stores through COALESCE (`build-features-upsert.ts` for the two features; `upsertLabels` in `build-features-labels.ts` for the label). So a rebuild of an old date never replaces a stored value with a new NULL, such as a tie day's label. The repair handles history (Phase 2). `_t3` and `_t4` stay computed and unstored.
5. **The repair writes exactly, not COALESCE**, as `options-volume-repair.ts` does ("Exact writes"): a computed NULL is written as NULL.
   - It writes the five columns, plus `day_labels.label_completeness` wherever it changes `flow_was_directional`. `label_completeness` counts that column as one of its 9 keys.
   - Changes are classified and written per date and column, not per date. On one date, `flow_agreement_t1` can be written while `etf_tide_divergence_t1` is held (Phase 2, "Kinds of change").
6. **Repaired values come from the Phase 1 exports**, called on the same rows the build reads. The repair holds verbatim frozen copies of the three old readers, used only to classify a change and pinned by their own tests. They are the agreement count, the label loop and the divergence check. The three differ on nulls: the agreement count skips a source with a null NCP or NPP; the label loop never selected NPP, so it skips only a null NCP; and the divergence check ignores NPP. So one shared copy would misclassify.

## Phases

### Phase 1: the build reads NCP − NPP

Files:

- `api/_lib/build-features-flow.ts`: the exports in Decision 2.
- `api/_lib/build-features-labels.ts`: `extractLabelsForDate` calls `flowWasDirectional` and selects `npp`. Its inline `label_completeness` arithmetic becomes an exported `labelCompleteness(labels)`, which the repair reuses. It is the non-null share of the 9 `labelKeys`, rounded to 2 places, unchanged.
- `api/__tests__/build-features-flow.test.ts`.
- `api/__tests__/build-features-labels.test.ts`. Its NCP-only fixtures, such as "derives UP settlement…" (`market_tide`) and "derives DOWN settlement…" (`spx_flow`), gain `npp`; under the new rule they would leave every premium source out.
- `api/__tests__/build-features.test.ts`.
  - Its mocked `flow_data` rows for `flow_was_directional` carry `ncp` only. Without `npp`, every premium source is left out, so the fixtures gain `npp`.
  - Its three "computes flow_was_directional=…" tests assert only `labelsExtracted: 1`. They gain an assertion on the value passed to `upsertLabels`.

Tests first. Each of these fails before the change:

- `flowSide` table:
  - Premium, NCP +100 with NPP +300, gives `'bear'`.
  - NCP −50 with NPP −200 gives `'bull'`.
  - A zero difference gives `null`, and so does a null NPP.
  - `zero_dte_greek_flow`, NCP +100 with NPP +300, gives `'bull'`; with a null NPP it is still `'bull'`.
- `computeFlowAgreement`: three sources whose NCP is positive but NCP − NPP negative count as 3 bearish.
- `flowWasDirectional` and `extractLabelsForDate`: the same rows on a settlement-down day give `true`, where today's code gives `false`.
- `computeETFDivergence`:
  - Both NCPs positive, with SPY flow's NCP − NPP negative and the ETF tide's positive, gives `true`.
  - A null NPP on one side gives `null`.

The existing test "counts a zero ncp for neither side" (NCP `'0'`, NPP `'5'`) becomes a bearish case, since 0 − 5 < 0. Rewrite it to pin the zero-difference rule instead.

Review tier: Full (files under `api/`). No owner read: no number the owner trades on.

Ships alone: from its deploy on, every new build writes the new rule.

### Phase 2: repair the stored history

Five columns: `training_features.flow_agreement_t1`, `flow_agreement_t2`, `etf_tide_divergence_t1`, `etf_tide_divergence_t2`, and `day_labels.flow_was_directional`. `day_labels.label_completeness` is rewritten with the last one (Decision 5).

Files:

- `scripts/repair-flow-sign.ts` (CLI).
- `scripts/_lib/flow-sign-repair.ts` (logic).
- Tests: `scripts/_lib/flow-sign-repair.test.ts`, `flow-sign-repair-pglite.test.ts`, `flow-sign-repair-cli.test.ts`.

It follows `scripts/_lib/options-volume-repair.ts` and its CLI `scripts/repair-options-volume.ts`:

- A dry run is the default. It reads the database, writes a plan file under `docs/tmp/flow-sign-repair/`, and writes nothing to the database.
- `--date`, `--since` and `--until` narrow the dates. `--apply --plan F` needs `--all` for a plan of more than one date.
- At apply time, the tool refuses a plan written for another database (host and name; `databaseOf` in `scripts/_lib/db-host.ts`). It plans afresh over the plan's scope and refuses unless every date's stored values, new values and pin are the plan's.
- It writes a backup with `wx`, so an existing file is never overwritten. Then it writes 500 dates to a statement in one transaction, each only where the stored values are still the ones read. A date that changed since is listed and left alone.
- `--undo-file F --apply` restores a backup on the same terms.
- No name derived from `DATABASE_URL` is printed until a query on it has succeeded.

Specific to this repair:

- **Inputs:** each date's `flow_data` rows (`timestamp`, `source`, `ncp`, `npp`) for `AGREEMENT_SOURCES` (which includes `spy_flow` and `spy_etf_tide`), plus the stored `day_labels.settlement_direction`. It reads one date at a time; a day is a few thousand rows.
- **Dates:** `training_features` and `day_labels` dates up to `--until`. A run over more than one date requires `--until`, set to the last session before Phase 1's deploy.
  - A date built after that deploy already holds the new rule. "Old rule on today's rows equals stored" proves nothing there: its build may have read preliminary greek flow that was restated later. So it would be misread as a sign-rule change.
  - The tool also refuses a `--date` or `--until` of today or later, because today's `flow_data` still changes. Examples: `build-features` runs at 14:45 CT, and `reconcile-zero-dte-greek-flow` restates the session at 16:05 CT.
- **Pin:** an md5 of those rows' text, ordered by source and timestamp, plus the stored `settlement_direction`. `flow_data` is upserted as UW restates, so a count and a maximum timestamp would miss a changed value.
- **Kinds of change.** For each date and column, the plan computes three values: the stored one, that column's old reader on today's rows (Decision 6's frozen copies), and the new rule on today's rows. The kind is per date and column, and so is the write.
  - **Unchanged:** the new value equals the stored one. Nothing is written.
  - **Sign rule:** the old rule on today's rows equals the stored value, and the new value differs. Written.
  - **Data drift:** the old rule on today's rows already differs from the stored value. `flow_data` changed after the date was built: a restatement, a refill, or rows gone. One case is a date that lost its `spy_etf_tide` rows, whose divergence would become NULL. Listed and not written, unless the dry run was given `--include-drift`.
    - The plan file records every kind, and records whether drift is included. The apply takes that from the plan, never from its own command line, as it takes the plan's scope. So a fresh plan at apply time writes exactly what the plan file lists.
    - Whether drift is included is open question Q5, and the dry run gives the counts to decide it with.
  - **Skipped:** no `flow_data` rows for the date's sources. Every column on the date is left alone, because `computeFlowAgreement` would compute 0 over a stored value whose rows have gone. The label is also left alone where `settlement_direction` is not stored, since the build sets the label only with an outcome.
- **Two tables.** One transaction covers both, and each row's guard covers only its own table's columns.
- **Overnight guard.** The tool refuses to run from 18:00 to 05:00 CT (America/Chicago), when Neon sleeps. It mirrors `neon_asleep` in `ml/src/spread_regime/features.py` and has a test.
- **Report:** per column, the count of each kind. Sign-rule changes are shown as old → new, and drift with its three values. Only counts and dates go in the report, under `docs/tmp/` (git-ignored).

Run order:

1. Phase 1 is deployed.
2. A dry run over one date. Hand-check one or two dates against their `flow_data` rows (owner rule: spot-check before any prod `--apply`).
3. Apply that date.
4. A dry run over every date up to `--until`. Bring the owner the drift counts for Q5.
5. The apply, from that plan, or from a second dry run given `--include-drift` if the owner chooses to write drift.

Daytime only: the dry run and the apply read production Neon through `.env.local`'s `DATABASE_URL`.

Review tier: Full.

### Phase 3: the ml/ readers

Two commits.

- **3a:** `ml/src/utils/__init__.py`, `ml/tests/test_utils.py`, `ml/src/eda.py`, `ml/tests/test_eda.py`.
- **3b:** `ml/src/visualize.py`, `ml/tests/test_visualize.py`, `ml/src/nope_eda.py`, `ml/tests/test_nope_eda.py`.

The work:

- **The helper.** One helper in `ml/src/utils/__init__.py` returns, for a column prefix and checkpoint, a nullable boolean Series. It is True where `<prefix>_ncp_<t>` − `<prefix>_npp_<t>` > 0 and False where < 0. It is missing where either value is missing or the difference is zero.
- **Who uses it.** Each of the six spots uses it, and a missing day leaves the denominator. Today a zero NCP counts as a "down" call (`predicted_up = ncp > 0`); that is a stated change.
- **A missing column.** A missing `*_npp_*` column raises `KeyError`. The frames come from `SELECT f.*`, so a missing column is a bug, not an absent source. The test fixtures (`_make_eda_df` in `test_eda.py`, and the `test_visualize.py` and `test_nope_eda.py` frames) gain the NPP columns.
- **No exception needed.** Every column these spots score is a premium source (`mt`, `spx`, `spy`, `qqq`, `spy_etf`, `qqq_etf`, and `zero_dte`, which is `zero_dte_index`). The delta source (`delta_flow_*`) is scored nowhere.
- **Tests first:** a frame where NCP > 0 and NCP − NPP < 0 on a down day scores as correct.

Review tier: None by the CLAUDE.md table (ml/ scripts). A Sonnet `code-reviewer` pass runs anyway, because the change moves published research numbers.

### Phase 4: the method text Claude reads

Files: `api/_lib/plot-analysis-prompts.ts`, `api/__tests__/plot-analysis-prompts.test.ts`.

- `SRC_FLOW_RELIABILITY`, `SRC_FLOW_BY_VIX` and `SRC_NOPE_MT_AGREEMENT` copy Phase 3's new Python. `SRC_FLOW_BY_VIX` is comments only today, with no rule line, so the rule line is added there rather than replaced.
- The plain-prose descriptions name the NCP − NPP reading:
  - The `nope_mt_agreement` description (today "Market Tide (mt_ncp_t1)").
  - The `flow_reliability` description, the third argument of `plotRefBlock('flow_reliability', …)` (today "the sign of the NCP (net call premium) at checkpoint T1").
  - Any other description that `rg -n "NCP" api/_lib/plot-analysis-prompts.ts` shows stating a direction from NCP alone.
- New tests in the "plot source blocks track the Python they copy" block pin each one, and one test asserts that no plot description says "sign of the NCP".

Review tier: Full (`api/`). It deploys Vercel, and it must be live before Phase 5 runs `analyze-plots`. Otherwise Claude writes new numbers next to a method that says `ncp > 0`, into public analyses.

### Phase 5: regenerate, score, publish

No code. This is run by the main session, daytime, from the main checkout's `ml/.venv`, after Phases 2–4 are live.

1. **Regenerate:** `make eda visualize nope`.
   - This reads production Neon.
   - `save_section_findings` rewrites `ml/findings.json` and the production `ml_findings` row, which is its normal behavior.
   - `make visualize` redraws every visualize plot, including the three that plot `flow_agreement_t1`.
   - Commit `ml/findings.json` and the changed PNGs in `ml/plots/` (tracked). The plots carry aggregates only.
2. **Score for the owner.** Write aggregates only, to `docs/tmp/flow-sign-rescore-2026-12-14.md` (git-ignored).
   - The frame is the one `flow_analysis` in `eda.py` scores: its completeness filter, days with `day_labels.settlement_direction`, at `t1` (09:00 CT).
   - Per source, give the hit rate (k of n) under NCP alone and under NCP − NPP, on the same days.
   - Give how many source-days have the sign of NCP different from the sign of NCP − NPP.
   - If Q7 says so, give the same table again on the frame of days with `outcomes`, settlement direction from `settlement` against `day_open`. The labeled frame stops at 2026-04-20: today's findings have `labeled_days: 22` of `total_days: 150`.
   - List the analyze-prompt passages that read NCP alone as a direction. The owner reworks the prompt, so this is a list for them, not an edit:
     - the Rule 8 numbers in `SYSTEM_PROMPT_PART1`;
     - the SPX Net Flow 31% "anti-signal" paragraph;
     - the "When SPX Net Flow NCP diverges…" passage;
     - the `<etf_tide_divergence>` rule's example (a bullish SPY Net Flow NCP against a bearish SPY ETF Tide NCP, with its two figures) and its "59% directional accuracy" line;
     - any other that `rg -n "NCP" api/_lib/analyze-prompts.ts` shows.
   - The owner decides what Rule 8 and those passages say. This work does not edit the analyze prompt.
3. **Publish**, as `docs/superpowers/specs/2026-12-04-ml-pull-hindsight-grade-outputs-design.md` items 15–17 do.
   - Upload the regenerated carousel PNGs to Blob `ml-plots/latest/`, with `put` from `@vercel/blob` as the disabled workflow's "Upload plots to Vercel Blob" step does.
   - Then run `POST /api/ml/analyze-plots` once. It analyzes every PNG under `latest/`; that spec put the cost at about $2–5. The run needs the owner's OK (Q6).
   - First, find out whether that spec's own refresh has run. Read Blob `ml-plots/latest/`'s object dates and the `ml_findings` row's keys: dead top-level keys such as `backtest` or a top-level `flow_reliability` mean it has not.
   - If it has not run, run that spec's Phase 3 whole, items 14–17, folding this work into it: one findings write (item 14, including the `clustering` and `plots` sections and the dead-key deletes), one upload and delete (15), one row purge (16), one `analyze-plots` run (17).
     - Running only 15 and 17 would analyze the new `clusters_*` PNGs against whatever `clustering` section the row holds.
     - It would also leave the dead keys in the public row `/api/ml/plots` serves.
     - Item 14 writes the `clustering` section from the committed `ml/findings.json`; it runs no clustering. So Q3 still holds: the clusters stay as last computed.

### Phase 6: the "0DTE Flow" banner text

`SilentBoomRegimeBanner` (`src/components/SilentBoom/SilentBoomRegimeBanner.tsx`) and `LotteryDayBanner` (`src/components/LotteryFinder/LotteryDayBanner.tsx`) show a "0DTE Flow" tile. Its value is `zero_dte_diff`:

- `zeroDteDiffAt` in `api/cron/detect-silent-boom.ts` computes it.
- `fetchMacroSnapshot` in `api/cron/detect-lottery-fires.ts` computes it the same way.
- `api/silent-boom-feed.ts` and `api/lottery-finder.ts` pass it through.

It is the `zero_dte_greek_flow` row's NCP − NPP, which is total delta flow minus directional delta flow.

The tile describes it wrongly in three ways:

- The tooltip calls it "Same direction signal but limited to 0DTE prints".
- The screen-reader text calls it "net call minus net put premium".
- The tile renders it as a direction: `format="signed"` draws a green ⬆ or a red ⬇ (`DayMetric`, and `RegimeMetric` the same way).

The fix:

- **Text:** the tooltip and srText say what the value is: total delta flow minus directionalized delta flow on 0DTE SPX, not premium and not a direction.
- **Display:** per Q2.
- **The value is unchanged.** `zero_dte_diff` is a Take-It input (`feature_cols` in `ml/data/takeit/lottery_classifier.json` and `silentboom_classifier.json`), and it is stored on every fire and alert row. Changing it would break train/serve parity.
- **Files:** the two banners and their tests, `src/__tests__/LotteryDayBanner.test.tsx` (`ZERO_DTE_HINT`, `ZERO_DTE_TITLE`) and `src/__tests__/SilentBoomRegimeBanner.test.tsx`, which pin the exact strings. `docs/superpowers/specs/2026-11-21-title-only-hints.md` records the old srText; a status note there points here.

Review tier: Light (Sonnet). Independent of Phases 1–5.

## Data dependencies

- **Tables read:** `flow_data`, `training_features`, `day_labels`.
- **Tables written:**
  - `training_features` and `day_labels` (Phase 2).
  - `ml_findings` (Phase 5's `make` run).
  - `ml_plot_analyses` (Phase 5's `analyze-plots` run).
- **Blob:** `ml-plots/latest/` (Phase 5).
- **No migration, env var or cron.**
- **Deploys:** Phases 1 and 4 change `api/` and deploy Vercel. Phases 2 and 3 touch only `scripts/` and `ml/`, which Vercel skips. Phase 6 changes `src/`.
- **Neon timing:** production Neon reads only between 05:00 and 18:00 CT.
- **Nightly:** no file here is a nightly watch path. `nightly/README.md` lists them, and `nightly/tests/test_image_layout.py` copies only seven named `ml/src` files, none of them touched here.

## Open questions (defaults in bold)

- **Q1. Which delta-flow column counts as the delta source's side** in the agreement count and the label? **Keep total delta flow (NCP), as today.** The alternative is directional delta flow (NPP), the aggressor-signed series and arguably the better read of intent. It would change what the feature measures, so it is the owner's call.
- **Q2. The banner tile's display.** **Fix the text, and show the number without the arrow and the green or red, since it is not a direction.** Alternatives: fix the text only and keep the signed display; show directional delta flow instead, which changes a displayed number; or drop the tile.
- **Q3. Clustering and Phase 2-early outputs.** These use `flow_agreement_t1`/`_t2` as model inputs. **Leave them.** The pipeline runs only when someone runs `make all` by hand (the workflow has been disabled since 04-17). Re-running them would also fold in every other data change since their last run.
- **Q4. QQQ divergence.** `computeETFDivergence` compares SPY only. **Leave it.** A QQQ column would be a new feature and a migration.
- **Q5. Data-drift dates in the repair.** **Hold them, and decide once the dry run gives their count.** Each choice leaves the row inconsistent one way or another:
  - **Write them.** The five columns match today's `flow_data`. But the same row's per-source columns (`spy_etf_ncp_t1` and the others) keep their build-time values.
  - **Hold them.** Those dates' five columns stay on the old rule, while Phase 3's scoring uses the new rule on the per-source columns.
  - **Defer to a full rebuild.** Holding is not durable either way. Two paths would rewrite every column of these dates, per-source columns included, so the row agrees with itself:
    - Any `?backfill=true` run of `build-features` rebuilds every `flow_data` date. After Phase 1 it writes the new rule from today's rows, except that COALESCE keeps a stored value where the new one is NULL.
    - `live-data-integrity-2026-11-06.md` plans P2.4, "Rebuild `training_features` and `day_labels` from 04-02", in a rebuild mode (P1.2) that isn't built yet. Once it runs, it supersedes Phase 2 for 04-02 onward.
  - **Sequencing.** Phase 2 still sets the sign rule on every date now. If P2.4 runs later, it redoes 04-02 onward from the then-current rows, and Phase 2's work before 04-02 stands.
- **Q6. The `analyze-plots` run.** **Run it once, about $2–5,** folded into the 2026-12-04 spec's refresh if that hasn't run.
- **Q7. The rescore's frame.** Rule 8's numbers come from the labeled frame: 22 days, none after 2026-04-20. **Also show the table on the days with `outcomes`**, labeled as a second frame. It is research only and costs one query. Whether that frame should inform Rule 8 is the owner's call.

## Out of scope

- Whether `zero_dte_diff` is computed the same way in Take-It training and serving (unchecked).
- Whether `zero_dte_diff` predicts anything.
- The build's COALESCE upserts (Decision 4).
