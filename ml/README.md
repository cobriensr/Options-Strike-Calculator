# ML Pipeline

Python ML and research code for the strike calculator: the daily day-type and structure models (Phases 1-2), the Take-It alert-scoring model and Lottery score weights that feed the app, and dated research studies (flow, MOC imbalance, Periscope, futures setups).

## Quick Start

Python 3.13 (what CI uses). From the repo root:

```bash
python -m venv ml/.venv
ml/.venv/bin/pip install -r ml/requirements.txt   # Windows: ml/.venv/Scripts/pip install -r ml/requirements.txt
```

Scripts read `DATABASE_URL` from the environment, or from a `.env` file at the repo root (`load_env()` in `ml/src/utils/__init__.py`).

```bash
cd ml
make health        # Windows: make health PYTHON=.venv/Scripts/python
make all           # health eda cluster visualize early pin nope flow
```

The Makefile defaults `PYTHON` to `.venv/Scripts/python` on Windows and `.venv/bin/python` elsewhere (chosen by `$(OS)`), so no override is needed on either. To run one script directly: `ml/.venv/bin/python ml/src/eda.py` (Windows: `ml/.venv/Scripts/python ml/src/eda.py`).

`make all` includes `pin`, which runs `pin-cache` first, so `make all` now calls Unusual Whales and needs `UW_API_KEY` (in the environment or the repo-root `.env`): without it the run stops at `pin-cache`. From 08:30 to 15:00 CT `pin-cache` makes no request, so a day with no cache file stays missing, and section 4 of `pin_analysis.py` counts those days. Run `make pin-cache` or `make all` outside that window to fill the cache.

| make target                    | Runs                                                                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `health`                       | `src/health.py` (a failure doesn't stop `make all`)                                                                                        |
| `eda`                          | `src/eda.py`                                                                                                                               |
| `cluster`                      | `src/clustering.py --plot`                                                                                                                 |
| `visualize`                    | `src/visualize.py`                                                                                                                         |
| `early` / `early-shap`         | `src/phase2_early.py` (`--shap` adds SHAP beeswarm plots)                                                                                  |
| `pin-cache`                    | `src/pin_0dte_cache.py` (fills the SPXW 0DTE open-interest cache from Unusual Whales; needs `UW_API_KEY`; makes no request 08:30-15:00 CT) |
| `pin`                          | `pin-cache`, then `src/pin_analysis.py --plot`                                                                                             |
| `nope`                         | `src/nope_eda.py`                                                                                                                          |
| `flow`                         | `src/flow_eda.py`                                                                                                                          |
| `milestone`                    | `src/milestone_check.py`                                                                                                                   |
| `full`                         | health + all + milestone                                                                                                                   |
| `test` / `test-cov` / `review` | pytest / pytest with a 70% coverage floor / lint + test-cov                                                                                |
| `lint` / `format`              | `ruff check --fix` + `ruff format` (write mode)                                                                                            |
| `clean`                        | deletes `plots/*.png`                                                                                                                      |

## Architecture

```text
ml/
  Makefile            make targets for the classic pipeline, tests and lint
  requirements.txt    pinned runtime + test/lint deps
  pyproject.toml      ruff, pytest and coverage config
  conftest.py         puts ml/src and ml/tests on sys.path
  src/                all pipeline code (see "Script Details" and "Other modules")
    utils/            shared constants, DB connection, feature groups, findings writer
    takeit/           Take-It model: training set, training, export, SHAP
    setups_backtest/  walk-forward backtest harness for 8 futures setups
    ...               research packages: imbalance/, nq_flow_leadership/, periscope_eda/, options_features/, features/
  tests/              pytest suite (52 test modules as of 2026-10-29)
  docs/               ROADMAP.md, PHASE-*.md, research findings write-ups
  plots/              generated plots (top-level PNGs plus per-study subfolders), tracked in git, apart from the raw per-row outputs .gitignore names
  findings/, reports/ dated research outputs (JSON / Markdown)
  experiments/        saved experiment results (JSON, Markdown reports)
  output/             lottery_score_weights.json, the frozen seed of the lottery weights (no script writes it now)
  findings.json       consolidated pipeline findings (also upserted into the ml_findings table)
  notebooks/          exploratory scripts
  *.py at ml/ root    IV-anomaly study scripts (2026-04-25)
  data/               local training data, model bundles and the SPXW 0DTE open-interest cache, pin_0dte/ (gitignored; written by pin_0dte_cache.py, read by pin_analysis.py)
  .venv/              virtual environment (gitignored)
```

## Data Flow

The classic scripts (`explore`, `eda`, `clustering`, `phase2_early`, `visualize`, `health`) read the daily feature vector through `utils.load_data(sql)`, which runs whatever SQL the caller passes. They use the same three-table join:

```text
training_features (daily feature vector, 100+ columns)
  LEFT JOIN outcomes (settlement, OHLC, VIX close)
  LEFT JOIN day_labels (range and settlement labels, and the Claude review grade)
```

The review grade (`recommended_structure`, `structure_correct`, `confidence`) comes from review-mode analyses, whose prompt asks for the best trade "with perfect hindsight". Since 2026-12-04 `eda.py`, `clustering.py` and `visualize.py` draw and save nothing derived from it, and the backtest, which traded that grade, is retired. Their load queries still select the columns. Spec: `docs/superpowers/specs/2026-12-04-ml-pull-hindsight-grade-outputs-design.md`.

The `build-features.ts` cron job populates `training_features` daily post-close by aggregating data from 15+ upstream tables. `save_section_findings()` writes each script's results into `ml/findings.json` and merges that one section (never the whole file) into the `ml_findings` table, which the app's ML research carousel reads. Newer pipelines read other tables (see "Database Tables Used").

## Feature Groups

Features are defined as shared constants in `ml/src/utils/__init__.py` and composed into `ALL_NUMERIC_FEATURES` in each script. This prevents drift between scripts.

### When each feature is known: the 10:00 CT rule

The two models (`phase2_early.py`, `clustering.py`) decide at 10:00 CT, so every column they read must hold what was known by then. The nightly build computes some features from the whole day, so each of those has a morning version beside it:

- a **`_10ct` column**: the same figure cut at 10:00 CT;
- a **`prev_day_*` column**: the previous trading day's value.

The models read the morning versions. The old columns stay in the table, with their values unchanged, as the **end-of-day** record for research: `eda.py`, `visualize.py` and the plot-analysis prompt may set them against the same day's outcome, and each says "end of day" where it does. The 23 morning columns were added by migration #214. A column that is not known at 10:00 CT must not reach a model's feature list, and `ml/tests/test_feature_timing.py` fails when one does (see "The guard" below).

| Group              | Models read (morning)                                                                                                                                                                                                                                          | End-of-day twin (research only)                                                                                                                    | How the morning value is cut                                                                                                                                                                                  |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PCR                | `PCR_10CT_FEATURES`: `pcr_open`, `pcr_trend_t1_t2`, `pcr_max_10ct`, `pcr_min_10ct`, `pcr_range_10ct`, `pcr_spike_count_10ct`                                                                                                                                   | `pcr_max`, `pcr_min`, `pcr_range`, `pcr_spike_count`                                                                                               | `flow_ratio_monitor` readings made by 10:00 CT. The four `_10ct` are null with fewer than 30 readings that have a ratio (`MIN_PCR_ROWS_10CT`). `pcr_open` is the first reading of the day, bounded to the cut |
| Greek exposure     | `GREEK_10CT_FEATURES`: `agg_net_gamma`, `dte0_net_charm`, `dte0_charm_pct`, `charm_slope_10ct`                                                                                                                                                                 | `charm_slope`                                                                                                                                      | `charm_slope_10ct` comes from the strike ladder below. The other three are read from the day's last snapshot, which equals the 10:00 CT one on every multi-snapshot date, so the guard allows them by name    |
| 0DTE strike ladder | `STRIKE_10CT_FEATURES` (phase2 only): `gamma_wall_above_dist_10ct`, `gamma_wall_below_dist_10ct`, `neg_gamma_nearest_dist_10ct`, `gamma_asymmetry_10ct`, `charm_max_pos_dist_10ct`, `charm_max_neg_dist_10ct`; `charm_pattern_10ct` (categorical, both models) | the same names without `_10ct`, and `charm_pattern`                                                                                                | The latest SPX 0DTE snapshot stamped from 08:30 CT up to, not including, 10:00 CT (stamps are floored to 5 minutes, so the 10:00 stamp holds a later fetch). The end-of-day twins are the day's last ladder   |
| Dark pool          | `DARK_POOL_10CT_FEATURES`: the seven `dp_*_10ct` columns                                                                                                                                                                                                       | `DARK_POOL_FEATURES`: the seven `dp_*` columns                                                                                                     | Prints executed by 10:00 CT, SPY prints scaled to SPX (`getDarkPoolLevels` with `asOfTimeCT: '10:00'`). The end-of-day twins use every print of the day                                                       |
| Realized vol       | `REALIZED_VOL_PREV_DAY_FEATURES` (phase2 only): `prev_day_realized_vol_5d`, `prev_day_realized_vol_10d`, `rv_iv_ratio_10ct`                                                                                                                                    | `realized_vol_5d`, `realized_vol_10d`, `rv_iv_ratio`                                                                                               | Settlements dated before the day. `rv_iv_ratio_10ct` is the 5-day figure over the snapshot VIX. The end-of-day twins include the day's own settlement                                                         |
| Vol surface        | `VOL_SURFACE_PREV_DAY_FEATURES`: `prev_day_iv_rank`                                                                                                                                                                                                            | `VOL_SURFACE_FEATURES`: `iv_rank`, `iv_ts_slope_0d_30d`, `iv_ts_contango`, `iv_ts_spread`, `uw_rv_30d`, `uw_iv_rv_spread`, `uw_iv_overpricing_pct` | The previous trading day's `vol_realized` row. The other six have no morning version (their sources are dead or nearly empty), so no model reads them                                                         |
| IV monitor         | none                                                                                                                                                                                                                                                           | `iv_max`, `iv_range`, `iv_spike_count`, `iv_crush_rate` (end of day); `iv_open`, `iv_at_t2` (retired)                                              | `iv_monitor` has had no writer since 2026-04-30, so these columns stop there. The models no longer read any of them                                                                                           |
| Options volume     | `OPTIONS_VOLUME_FEATURES`: see the next section                                                                                                                                                                                                                | `OPTIONS_VOLUME_EOD_FEATURES`                                                                                                                      | Today's open interest, and the previous trading day's figures                                                                                                                                                 |

The columns of the end-of-day twins that no model reads are listed in `POST_CUT_COLUMNS` (`utils`), together with the other columns that hold data from after 10:00 CT: the `*_t3` and `*_t4` flow and GEX checkpoint columns, `nope_t3`, `nope_t4`, `nope_am_*`, `gex_oi_slope`, the three `_mag` columns of the strike ladder and `gamma_0dte_allexp_agree`. `RETIRED_COLUMNS` holds `iv_open` and `iv_at_t2`. `OUTCOME_COLUMNS` holds the results and labels the loaders join in (`settlement`, `day_high`, `day_low`, `day_range_pts`, `recommended_structure`, and so on); `day_open` is left out because it is known at the open.

#### The guard

`ml/tests/test_feature_timing.py` fails the run when:

- either model's `INPUT_COLUMNS` (every numeric and categorical column it reads) meets `POST_CUT_COLUMNS`, `RETIRED_COLUMNS` or `OUTCOME_COLUMNS`;
- the real `prepare_features` or `preprocess`, run on a frame holding every column of those sets, selects a column outside `INPUT_COLUMNS` (clustering's one-hot columns map back to their source through `dummy_prefix(source) + "_"`);
- `POST_CUT_COLUMNS` misses a `*_t3` or `*_t4` column that `training_features` has (the test reads `api/_lib/db-migrations.ts`) or one of the other named families;
- the morning groups are not exactly the 23 columns of migration #214, or one has no end-of-day twin in `POST_CUT_COLUMNS`;
- `characterize_clusters` or the heatmap in `save_plots` reads a post-cut or retired column (the test hands them a `DataFrame` that records every key asked of it).

A new feature that holds data from after 10:00 CT goes in `POST_CUT_COLUMNS`. A new model input needs a morning version first.

#### Repairing history

The daily build writes the 23 morning columns going forward. `scripts/repair-morning-features.ts` (library: `scripts/_lib/morning-features-repair.ts`) filled them for the dates already built, and re-set `pcr_open` to the first reading by 10:00 CT. It reads the same tables as the build, through the same functions, and never calls UW. It was applied to production history on 2026-12-02. Its safety shape is that of `scripts/repair-options-volume.ts`:

- the default is a dry run, which writes nothing to the database it reads (`DATABASE_URL`, production in `.env.local`) and writes a plan file under its backup folder;
- `--apply --plan <file>` plans again and refuses unless every date, its stored values and its inputs match the file; it writes a backup first, then every date in one transaction;
- a plan that covers more than one date needs `--all`, so one date goes first;
- `--undo-file <backup> --apply` restores a backup.

`npx tsx scripts/repair-morning-features.ts --help` has the options. Spec: `docs/superpowers/specs/2026-11-26-ml-morning-features-design.md`.

### Volatility (4 features)

`vix`, `vix1d`, `vix1d_vix_ratio`, `vix_vix9d_ratio`

### GEX (6 features)

`gex_oi_t1/t2`, `gex_vol_t1/t2`, `gex_dir_t1/t2`

### Greek Exposure (4 core + 2 charm OI in clustering)

`agg_net_gamma`, `dte0_net_charm`, `dte0_charm_pct`, `charm_slope_10ct` (`GREEK_10CT_FEATURES`), `charm_oi_t1/t2`

`GREEK_FEATURES_CORE` keeps its four members, with the end-of-day `charm_slope`, for research readers.

### Flow Checkpoints (32 features in clustering, 20 in phase2)

Market Tide, SPX/SPY/QQQ net flow, ETF Tide, 0DTE flow, delta flow at T1-T2 (and T3-T4 in some scripts).

### Flow Aggregates (6 features)

`flow_agreement_t1/t2`, `etf_tide_divergence_t1/t2`, `ncp_npp_gap_spx_t1/t2`

### Per-Strike Greek Features (6 features, phase2 only; plus the charm pattern in both models)

`gamma_wall_above_dist_10ct`, `gamma_wall_below_dist_10ct`, `neg_gamma_nearest_dist_10ct`, `gamma_asymmetry_10ct`, `charm_max_pos_dist_10ct`, `charm_max_neg_dist_10ct` (`STRIKE_10CT_FEATURES`), and the categorical `charm_pattern_10ct` (`CHARM_PATTERN_COL` in clustering, `CATEGORICAL_FEATURES` in phase2). Clustering one-hot encodes it as `charm_10ct_<value>` (`dummy_prefix`).

The unsuffixed columns (`gamma_wall_above_dist` and the rest, `charm_pattern`) are the day's last ladder: end of day, read by `eda.py` and `visualize.py` only.

### Dark Pool (7 features)

`dp_total_premium_10ct`, `dp_cluster_count_10ct`, `dp_top_cluster_dist_10ct`, `dp_support_premium_10ct`, `dp_resistance_premium_10ct`, `dp_support_resistance_ratio_10ct`, `dp_concentration_10ct` (`DARK_POOL_10CT_FEATURES`)

`DARK_POOL_FEATURES` is the same seven names without the suffix, over every print of the day: end of day, for `eda.py` analysis 5 and the dark-pool plots.

Source: `dark_pool_prints` (SPY and QQQ off-lit prints from the uw-stream `off_lit_trades` channel; SPX levels are scaled from SPY), read through `api/_lib/dark-pool-query.ts` and aggregated daily by `build-features.ts`.

### Options Volume & Premium (two groups, by when each figure is known)

The same 15 figures are stored for the day itself (`opt_*`) and for the previous trading day (`prev_day_opt_*`). The models predict at 10:00 CT, so the question is when a figure is known.

**Morning-safe: `OPTIONS_VOLUME_FEATURES` (15, known at 10:00 CT).** The only options-volume features the models (`phase2_early.py`, `clustering.py`) read:

- today's open interest, as of today's open: `opt_call_oi`, `opt_put_oi`, `opt_oi_pcr`
- the previous trading day's final figures: `prev_day_opt_call_volume`, `prev_day_opt_put_volume`, `prev_day_opt_call_premium`, `prev_day_opt_put_premium`, `prev_day_opt_bullish_premium`, `prev_day_opt_bearish_premium`, `prev_day_opt_call_vol_ask`, `prev_day_opt_put_vol_bid`, `prev_day_opt_vol_pcr`, `prev_day_opt_premium_ratio`, `prev_day_opt_call_vol_vs_avg30`, `prev_day_opt_put_vol_vs_avg30`

**End of day: `OPTIONS_VOLUME_EOD_FEATURES` (12, known only after the close).** The same day's totals: `opt_call_volume`, `opt_put_volume`, `opt_call_premium`, `opt_put_premium`, `opt_bullish_premium`, `opt_bearish_premium`, `opt_call_vol_ask`, `opt_put_vol_bid`, `opt_vol_pcr`, `opt_premium_ratio`, `opt_call_vol_vs_avg30`, `opt_put_vol_vs_avg30`. No model reads them. After-the-fact research may compare a day's totals with that day's outcome (`eda.py` analysis 6 and the correlation and stationarity plots in `visualize.py`), and it labels them end of day.

`ml/tests/test_options_volume_groups.py` fails if an end-of-day column reaches either model's feature list or one of `clustering.py`'s name reads.

Notes:

- `opt_premium_ratio` and `prev_day_opt_premium_ratio` are bullish / (bullish + bearish) premium, a value between 0 and 1. They are not call premium / put premium.
- The previous day's open interest (`prev_day_opt_call_oi`, `prev_day_opt_put_oi`, `prev_day_opt_oi_pcr`) is stored but is in neither group: today's open interest is already known at the open.
- `avg_30_day_*`, behind the `vs_avg30` ratios, leaves out the day itself.

Source: Unusual Whales `/stock/SPX/options-volume` via `build-features.ts`, which writes both groups from one reply (the day's row and the previous trading day's). Spec: `docs/superpowers/specs/2026-11-26-options-volume-prev-day-design.md`.

### PCR (6 features), IV Dynamics (no model reads them)

The models read `PCR_10CT_FEATURES`: `pcr_open`, `pcr_trend_t1_t2`, `pcr_max_10ct`, `pcr_min_10ct`, `pcr_range_10ct`, `pcr_spike_count_10ct`.

`IV_PCR_FEATURES` (12) is unchanged, for research readers: `iv_open`, `iv_max`, `iv_range`, `iv_crush_rate`, `iv_spike_count`, `iv_at_t2`, `pcr_open`, `pcr_max`, `pcr_min`, `pcr_range`, `pcr_trend_t1_t2`, `pcr_spike_count`. Of these, `pcr_max`, `pcr_min`, `pcr_range` and `pcr_spike_count` are end of day. `iv_open` and `iv_at_t2` are retired (source stopped 2026-04-30), and `iv_max`, `iv_range`, `iv_spike_count` and `iv_crush_rate` are end-of-day figures from the same dead source. `eda.py` analysis 7 and the plots label them so.

Source: `iv_monitor` and `flow_ratio_monitor`, aggregated by `api/_lib/build-features-monitor.ts`. `flow_ratio_monitor` is written by `api/cron/monitor-flow-ratio.ts`. `iv_monitor` has had no live writer since 2026-04-30; only `scripts/backfill-iv-monitor.mjs` fills it.

### Max Pain (2 features)

`max_pain_0dte`, `max_pain_dist`

Source: Unusual Whales `/stock/SPX/max-pain`, through `addMaxPainFeatures` in `api/_lib/build-features-phase2.ts`. Despite the name, `max_pain_0dte` is the nearest monthly expiry's max pain (UW lists SPX monthlies only); `max_pain_dist` is that minus the SPX open.

### OI Change (11 features), Vol Surface (1 feature)

`oic_*` open-interest change and premium features, used by clustering and phase2.

The models read one vol-surface feature, `prev_day_iv_rank` (`VOL_SURFACE_PREV_DAY_FEATURES`). `VOL_SURFACE_FEATURES` (7) keeps the day's own figures for research readers: IV term structure (`iv_ts_slope_0d_30d`, `iv_ts_contango`, `iv_ts_spread`), realized vol (`uw_rv_30d`, `uw_iv_rv_spread`, `uw_iv_overpricing_pct`) and `iv_rank`. They are read after the close, and the six besides `iv_rank` have no morning version.

### NOPE (7 features, nope_eda.py only)

`nope_t1`..`nope_t4`, `nope_am_mean`, `nope_am_sign_flips`, `nope_am_cum_delta`

### Futures (33 features, defined but unused)

ES/NQ/VX/ZN/RTY/CL/ES-options groups exist in `utils` and as nullable `training_features` columns. No ML script uses them and nothing populates them: there is no producer in `build-features`, and the VX and ES-options sources ended with Databento on 2026-09-29.

### Phase 2 Temporal Features (10 features, phase2 only)

`prev_day_range_pts`, `prev_day_vix_change`, `prev_day_realized_vol_5d`, `prev_day_realized_vol_10d`, `rv_iv_ratio_10ct` (`REALIZED_VOL_PREV_DAY_FEATURES`), `vix_term_slope`, `vvix_percentile`, `is_fomc`, `is_opex`, `days_to_next_event`

`realized_vol_5d`, `realized_vol_10d` and `rv_iv_ratio` include the day's own settlement, so they are end of day.

### Regime & Calendar (6-8 features)

`cluster_mult`, `dow_mult`, `sigma`, `regime_zone` (categorical), `day_of_week`, `is_friday`, `is_event_day`

### Calculator Outputs (3-4 features)

`ic_ceiling`, `put_spread_ceiling`, `call_spread_ceiling`, `sigma`

## Script Details

### explore.py

Pulls all data from `training_features` + `outcomes` + `day_labels` and prints summary statistics. Supports `--csv` export and date filtering.

### eda.py

Seven analysis sections, then a key-findings summary:

1. **Rule Validation** -- tests trading rules (GEX -> range, VIX1D inversion, charm patterns, flow agreement). The charm-pattern rule reads the end-of-day `charm_pattern` and says so
2. **Feature Importance** -- Kruskal-Wallis of each numeric column against the range category, with FDR correction. It ranks every numeric column, so each name that is not known at 10:00 CT carries `[after 10:00 CT]`, or the retired note, in its rows and takeaways
3. **Charm Pattern Deep Dive (end of day)** -- range and settlement bias per pattern, charm x GEX interaction effects, over the day's last ladder
4. **Flow Source Reliability** -- per-source direction prediction accuracy with Wilson CIs
5. **Dark Pool Signal (end of day)** -- support/resistance ratio vs range, concentration analysis, over every print of the day
6. **Options Volume & Premium (end of day)** -- the same day's end-of-day totals: PCR vs settlement, bullish/bearish premium splits, unusual volume detection. After-the-fact research; these totals are not known at 10:00 CT
7. **IV & PCR Dynamics (IV monitor retired)** -- spike count vs range, PCR trend vs settlement. The IV subsections say "end of day" and "retired (source stopped 2026-04-30)", and only cover days up to then

These analyses compare a day's own end-of-day columns with that day's outcome, which is after-the-fact research, and none of them changes the columns it reads. None reads the review grade: the confidence-calibration and structure-outcome analyses, the correctness predictors and the accuracy findings were pulled on 2026-12-04 (see "Data Flow"). `eda.dataset.labeled_days` counts the days with a range label.

### clustering.py

Phase 1 unsupervised analysis:

- Runs KMeans, GMM, and Hierarchical clustering for k=2..min(6, n-1)
- PCA inside an impute → scale → PCA pipeline. Components = about one per 8 samples, clamped to 3-15 (and to the sample and feature counts)
- Silhouette, Calinski-Harabasz, Davies-Bouldin metrics
- Leave-one-out stability check
- Permutation test (is clustering better than chance?)
- Chi-squared outcome association tests, against the range category and the settlement direction
- Cluster profiles include: volatility, GEX, flow, dark pool and charm pattern (the 10:00 CT versions, labeled "(10:00 CT)"), previous-day options PCR, calendar, outcomes. The profile and the cluster heatmap read no end-of-day or retired column, and a test spies on them
- Reads no end-of-day or retired column. `charm_pattern_10ct` is one-hot encoded, and clustering has no strike-ladder or realized-vol group

### phase2_early.py

Phase 2 supervised classification:

- Walk-forward expanding-window validation (no lookahead bias)
- 5 models compared: XGBoost, Logistic Regression, Random Forest, Naive Bayes, Decision Tree
- 3-class target: CCS / PCS / IC
- Reads only what was known by 10:00 CT: the morning groups above, with the six strike-ladder `_10ct` columns and the previous day's realized vol that clustering does not use. `INPUT_COLUMNS` lists every numeric and categorical column it reads
- Per-class F1, log loss, majority-class and previous-day baselines
- XGBoost feature importance; SHAP beeswarm plots with `make early-shap` (`--shap`)
- Experiment results saved to `ml/experiments/`

### visualize.py

Eleven plots saved to `ml/plots/`:

1. **correlations.png** -- feature correlation heatmap (incl. end-of-day dark pool, options, charm slope and IV columns, labeled `(EOD)` or `(retired)`)
2. **range_by_regime.png** -- range by charm pattern (`(EOD)`), VIX regime, GEX regime
3. **flow_reliability.png** -- flow source direction accuracy with Wilson CIs
4. **flow_by_vix.png** -- flow signal reliability by VIX regime bucket
5. **gex_vs_range.png** -- GEX scatter colored by charm pattern (`(EOD)`)
6. **timeline.png** -- 4-panel daily overview (range, VIX, GEX, flow agreement). A range bar is orange from 100 points, the EXTREME cut
7. **day_of_week.png** -- range distribution by day of week
8. **stationarity.png** -- rolling means for VIX, GEX, flow, dark pool premium (EOD), options PCR (end of day), IV open (retired). Each end-of-day panel is titled "End-of-day total: not known at 10:00 CT" and the retired one "Retired: source stopped 2026-04-30"
9. **dark_pool_vs_range.png** -- dark pool premium (end of day) vs range, colored by support/resistance ratio
10. **cone_consumption.png** -- distribution of the opening-range cone consumed at entry, over every day with the figure
11. **prev_day_transition.png** -- previous day range/VIX change vs current day outcomes

Six charts that drew the review grade were deleted on 2026-12-04 (structure accuracy by VIX, rolling accuracy, structure and confidence, the failure heatmap, confidence over time, and the feature-importance comparison, whose left panel ranked features against the grade), and five lost their grade panels or markers (`gex_vs_range`, `timeline`, `dark_pool_vs_range`, `cone_consumption`, `prev_day_transition`).

### health.py

Five pipeline health checks:

1. **Data Freshness** -- are training_features, outcomes, day_labels current?
2. **Feature Completeness Trend** -- is completeness stable or declining?
3. **Label Extraction Health** -- label coverage vs feature coverage
4. **Column Coverage** -- null rates for the key features the models read (charm pattern, previous-day realized vol, the 10:00 CT dark pool columns, max pain), plus the options-volume PCR feed. `iv_open` is no longer watched: its source stopped on 2026-04-30
5. **Stationarity Alerts** -- regime shift detection via z-scores on rolling means (VIX, GEX, flow agreement, the 10:00 CT dark pool premium, both options PCR columns)

### pin_analysis.py

Settlement pin risk analysis:

- Queries `strike_exposures` for per-strike gamma profiles at multiple time horizons
- Measures how often settlement lands near peak gamma strike
- Compares gamma-weighted centroid vs peak gamma as predictors
- Gamma asymmetry vs settlement direction analysis
- Section 4 adds three SPXW 0DTE open-interest predictors, read from the cache `pin_0dte_cache.py` fills (`ml/data/pin_0dte/`, one JSON per day from UW's `/api/stock/SPXW/option-contracts`) and measured at the same T-30min snapshot as the gamma methods:
  - `SPXW 0DTE max pain`: max pain over every cached strike
  - `SPXW 0DTE OI pin` and `SPXW 0DTE OI centroid`: the strike with the most call + put open interest, and the open-interest-weighted mean strike, over the strikes inside the gamma profile's strike range at that snapshot
- All three read UW's `open_interest`, which the 2026-12-22 check showed is the start-of-day figure (`prev_oi` is never used)
- They are stored in `pin_accuracy_by_method` as `spxw_max_pain`, `spxw_oi_pin` and `spxw_oi_centroid`, each with its own `n_days`: a day with no cache file has no value, so a predictor's `n_days` can be smaller than the gamma methods'
- "Snapshot price (baseline)", the distance from settlement to the price the gamma methods read at the snapshot, is no predictor, so it is left out of "Best" and the winner counts. Section 4 tests "Best" against it over the shared days (a paired comparison with a verdict), and its takeaway follows that verdict
- The baseline is stored as `snapshot_price_baseline`: the five fields of one `pin_accuracy_by_method` entry, over the days that have a 2:30 PM CT snapshot with a price (`null` when no day does)
- `prox_centroid_vs_snapshot_price` stores the paired comparison of the prox centroid with that price over the same days: `n_days`, `mean_diff` (prox centroid miss minus price miss, in pts), `ci95` (its 95% percentile bootstrap interval), `hl_estimate` (Hodges-Lehmann), `wilcoxon_p`, `tied_days`, `within_10_days` (`prox_centroid` and `snapshot_price`), `mcnemar_p` and `verdict`. `verdict` is `beats` (Wilcoxon p under 0.05, with the Hodges-Lehmann estimate and the interval's upper end below 0), `worse` (the mirror: both above 0), `mixed` (p under 0.05 but the interval does not agree), `no_better` (p of 0.05 or more) or `untested` (fewer than 2 days, or every difference 0: neither test runs, so both p values are `null`). `mcnemar_p` is also `null` when no day has only one of the two within 10 pts. With no day at all, `n_days` is 0 and every other figure is `null`
- The key findings' RECOMMENDATION block and the "Stick with 0 DTE prox-centroid" lines of sections 7 and 8 follow that verdict: under `beats` they read as they always did, and under any other a sentence states the verdict. When any day has both readings it gives both means, the days and the Wilcoxon p (or "not tested"); with no such day it gives the verdict only, since there are no means
- Section 4 also prints the days every row shares, and a count of the analysis days with no cache file. "Best" and the takeaway are ranked over those shared days (with no shared day, none is named), so a predictor scored on fewer days is not compared on days the others lack; the winner counts stay per day

## Other modules

One line each, from each module's docstring. "Root `make`" means the repo-root `Makefile`, which sets `PYTHON := ml/.venv/Scripts/python` on Windows (`ml/.venv/bin/python` elsewhere, chosen by `$(OS)`) and `SHELL := /bin/bash`.

| Module                                                                                                                                 | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                     | How it runs                                                                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `src/nope_eda.py`                                                                                                                      | SPY NOPE EDA: directional, agreement and regime plots                                                                                                                                                                                                                                                                                                                                                                                       | `make nope`                                                                                                               |
| `src/flow_eda.py`                                                                                                                      | Flow Alerts EDA: distributions, time-of-day, direction, returns                                                                                                                                                                                                                                                                                                                                                                             | `make flow`                                                                                                               |
| `src/takeit/` (`build_training_set`, `train`, `export_model`, `shap_explainer`, `generate_parity_fixture`, `generate_ci_parity_model`) | Take-It score: per-alert calibrated XGBoost win probability for Lottery and Silent Boom fires. Writes `ml/data/takeit/` and `ml/findings/takeit-v1-<date>/`. `scripts/upload_takeit_bundles.mjs` uploads the bundles to private Blob for the TS scorer (via the `takeit/latest.json` manifest) and the sidecar's SHAP route (which loads the classifier JSON of each row's own version and never uses the manifest to choose a row's model) | from the repo root: `PYTHONPATH=. ml/.venv/bin/python -m ml.src.takeit.build_training_set`, then `-m ml.src.takeit.train` |
| `src/takeit_drift_monitor.py`                                                                                                          | Daily Take-It drift and validation: rolling AUC and reliability; writes `takeit_health_daily` and `plots/takeit-drift/`                                                                                                                                                                                                                                                                                                                     | root `make takeit-drift` (also run by root `make update`)                                                                 |
| `src/lottery_scoring.py`                                                                                                               | Lottery fire score training (rescore-v1). Trains the weights for the nightly `lottery-refit` step on an explicit 90-day window; run by hand with `--through YYYY-MM-DD` it prints a dry run and writes no JSON                                                                                                                                                                                                                              | root `make refit` (part of `make update`)                                                                                 |
| `src/score_components.py`                                                                                                              | V2 lottery score component recovery                                                                                                                                                                                                                                                                                                                                                                                                         | library                                                                                                                   |
| `src/lottery_exit_policies.py`                                                                                                         | Exit-policy math for realized outcomes (trail Act-30/Trail-10, hard stop 30m, tier-50 hold EoD, EoD) plus peak ceiling and minutes to peak; reused by `scripts/enrich_silent_boom_outcomes.py`. The lottery outcome writer is `scripts/enrich_lottery_outcomes.py`                                                                                                                                                                          | nightly enrich-outcomes step; manual via root `make enrich`                                                               |
| `src/setups_backtest/`                                                                                                                 | Walk-forward harness, point-in-time features and metrics for 8 futures setups (NQ OFI extreme, NQ-leads-ES, overnight sweep, basis stress, zero-gamma magnet, CVD divergence, flight to safety, mega-cap earnings)                                                                                                                                                                                                                          | `cd ml && .venv/bin/python -m src.setups_backtest.cli run --setup N --start ... --end ... --out ...`                      |
| `src/day_analog_parity.py`                                                                                                             | Parity check: frozen Databento archive vs `futures_bars` for day analogs                                                                                                                                                                                                                                                                                                                                                                    | manual                                                                                                                    |
| `src/eod_flow_*.py`, `src/flow_archive.py`, `src/flow_outliers.py`, `src/flow_outcomes.py`                                             | Bot EOD options-flow archive: ingest, baselines, bursts, decomposition, forward returns, outliers                                                                                                                                                                                                                                                                                                                                           | manual                                                                                                                    |
| `src/moc_*.py`, `src/imbalance/`                                                                                                       | MOC / closing-auction imbalance study (phases 1-7)                                                                                                                                                                                                                                                                                                                                                                                          | manual                                                                                                                    |
| `src/nq_flow_leadership/`                                                                                                              | NQ flow leadership: flow features vs forward NQ returns, QQQ sweep backtest                                                                                                                                                                                                                                                                                                                                                                 | manual                                                                                                                    |
| `src/periscope_eda/`, `src/periscope_gamma_wall_lib.py`, `src/compute_realized_outcomes.py`                                            | Periscope read calibration and gamma-level studies (see [`periscope_eda/README.md`](src/periscope_eda/README.md))                                                                                                                                                                                                                                                                                                                           | manual                                                                                                                    |
| `src/microstructure_eda.py`, `src/features/microstructure.py`                                                                          | Microstructure (TBBO/OFI) features over the local archive. The OFI finding was superseded on 2026-10-28 (see Docs)                                                                                                                                                                                                                                                                                                                          | manual                                                                                                                    |
| `src/options_features/`                                                                                                                | Per-bar options features, event calendars, VIX family series                                                                                                                                                                                                                                                                                                                                                                                | library                                                                                                                   |
| `src/cross_section_eda*.py`, `src/payoff_eda_probe.py`, `src/vega_spike_eda.py`, `src/whale_plots.py`                                  | Lottery/Silent Boom cross-section EDA, payoff probe, vega spike EDA, whale-move plots                                                                                                                                                                                                                                                                                                                                                       | manual; `whale_plots.py` via root `make plots`                                                                            |
| `src/load_flow_alerts.py`                                                                                                              | Loaders for `flow_alerts`                                                                                                                                                                                                                                                                                                                                                                                                                   | library                                                                                                                   |
| `src/utils/r2.py`                                                                                                                      | R2 parquet read helper for the UW Full Tape archive                                                                                                                                                                                                                                                                                                                                                                                         | none (no active callers)                                                                                                  |

On Windows, use `ml/.venv/Scripts/python` (or `.venv/Scripts/python` from `ml/`) in place of the `bin/python` paths above.

## Database Tables Used

| Table                                        | Script                                                                                                              | Usage                                                   |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `training_features`                          | Classic scripts                                                                                                     | Daily feature vector (primary data source)              |
| `outcomes`                                   | Classic scripts                                                                                                     | Settlement, OHLC, VIX close for labeling                |
| `day_labels`                                 | Classic scripts                                                                                                     | Range and settlement labels, review grade               |
| `strike_exposures`                           | pin_analysis.py                                                                                                     | Per-strike gamma profiles at time checkpoints           |
| `oi_per_strike`                              | none (the `fetch-oi-per-strike` cron still writes it)                                                               | Daily open interest by strike, summed over every expiry |
| `lottery_finder_fires`, `silent_boom_alerts` | `takeit/build_training_set.py`, `lottery_scoring.py`, `scripts/enrich_lottery_outcomes.py`, `cross_section_eda*.py` | Fire features and outcomes                              |
| `takeit_health_daily`                        | `takeit_drift_monitor.py`                                                                                           | Drift metrics (write)                                   |
| `periscope_analyses`                         | `compute_realized_outcomes.py`, `periscope_eda/`                                                                    | Periscope read outcomes                                 |
| `flow_alerts`                                | `load_flow_alerts.py`                                                                                               | Flow alerts                                             |
| `futures_bars`                               | `day_analog_parity.py`, `setups_backtest/`, `nq_flow_leadership/`                                                   | 1-min futures bars                                      |
| `economic_events`                            | `cross_section_eda*.py`                                                                                             | Event calendar                                          |
| `ml_findings`                                | `utils.save_section_findings`                                                                                       | Findings (write; one section per save)                  |

## Database Tables NOT Yet Used by ML

These tables contain data that could be engineered into future features:

| Table                                     | Frequency | Potential Features                                                    |
| ----------------------------------------- | --------- | --------------------------------------------------------------------- |
| `futures_bars` (beyond the studies above) | 1-min     | Overnight price action, pre-market momentum (ES, NQ, RTY, CL, GC, ZN) |
| `iv_monitor`                              | 1-min     | Intraday IV time-series dynamics. No live writer since 2026-04-30     |
| `flow_ratio_monitor`                      | 1-min     | Intraday PCR dynamics (beyond daily aggregates)                       |
| `market_alerts`                           | On-demand | Alert frequency/severity as a feature                                 |
| `dark_pool_prints`                        | Per print | Intraday dark-pool cluster formation (SPY, QQQ)                       |
| `dark_pool_snapshots`                     | On-demand | Point-in-time DP state at analysis time                               |
| `lessons`                                 | Weekly    | Semantic similarity to current conditions (vector embeddings)         |
| `positions`                               | On-demand | Real vs simulated P&L validation                                      |

## Adding New Features

1. Add the column to `training_features` with a new migration in `api/_lib/db-migrations.ts` (and update `api/__tests__/db.test.ts`).
2. Compute it in `api/cron/build-features.ts` or one of its helpers (`api/_lib/build-features-*.ts`). If it can be NULL, add it to `NULLABLE_FEATURE_KEYS` in `api/_lib/build-features-upsert.ts`.
3. Add the column name to the right feature group in `ml/src/utils/__init__.py`.
4. Scripts that compose that group (clustering, phase2_early, eda) pick it up automatically.
5. For a categorical feature, add it to `CATEGORICAL_FEATURES` in `ml/src/clustering.py` and `ml/src/phase2_early.py`.
6. Optionally add it to `KEY_FEATURE_COLUMNS` in `ml/src/health.py` for monitoring.
7. Ask when it is known. If the column holds data from after 10:00 CT (a whole-day total, a checkpoint after T2, the day's last snapshot), add it to `POST_CUT_COLUMNS` in `ml/src/utils/__init__.py`, and give the models a `_10ct` or `prev_day_*` version instead: `ml/tests/test_feature_timing.py` fails when a post-cut, retired or outcome column reaches a model.

## Tests

`ml/tests/test_feature_timing.py` is the guard for the 10:00 CT rule (see "When each feature is known"); `ml/tests/test_options_volume_groups.py` guards the options-volume groups. `make test` (pytest over `ml/tests/`), `make test-cov` (70% floor; the run-once research scripts are omitted from coverage, see `pyproject.toml`), `make review` (ruff auto-fix + test-cov). CI's ML Quality Gate runs `ruff format --check .` (ruff is pinned in `requirements.txt`, so bump it with a reformat), then `make review`, on Python 3.13 whenever `ml/**` changes. `make lint` and `make format` run `ruff format .` over all of `ml/`, the same scope as the CI check. On Windows add `PYTHON=.venv/Scripts/python`.

## Automation

`.github/workflows/ml-pipeline.yml` was built to run `make lint` and `make all` on a schedule (01:45 UTC Tue–Sat), upload `ml/plots/*.png` to private Vercel Blob under `ml-plots/latest/`, ask the app for a Claude read of each plot, and commit `findings.json` and the plots. A second job retrains the Take-It models, warns when a model's out-of-fold Brier score is above 0.27, and uploads new bundles. **The workflow is disabled (`disabled_manually`); its last run was 2026-04-17.** Run the steps by hand with `make all`. The workflow's `make all` step has only `DATABASE_URL` in its env and no step restores or saves `ml/data/pin_0dte/`, so re-enabling it needs `UW_API_KEY` in that env and a persisted cache, or each run refetches the whole window.

The daily research refresh lives in the repo-root `Makefile`: `make nightly` (EOD options-flow ingest, plots, enrichment) and `make update` (enrich, refit, Take-It drift).

## Docs

- [docs/ROADMAP.md](docs/ROADMAP.md): phase plan and model list
- [docs/PHASE-0-DATA-INFRASTRUCTURE.md](docs/PHASE-0-DATA-INFRASTRUCTURE.md), [PHASE-1](docs/PHASE-1-DAY-TYPE-CLUSTERING.md), [PHASE-1.5](docs/PHASE-1.5-EXPLORATORY-ANALYSIS.md), [PHASE-2](docs/PHASE-2-STRUCTURE-CLASSIFICATION.md)
- [docs/FULL-TAPE-ML-ROADMAP.md](docs/FULL-TAPE-ML-ROADMAP.md), [docs/MOC-IMBALANCE-FINDING.md](docs/MOC-IMBALANCE-FINDING.md), [docs/PRESENTING-THE-DATA.md](docs/PRESENTING-THE-DATA.md)
- [docs/MICROSTRUCTURE-OFI-FINDING.md](docs/MICROSTRUCTURE-OFI-FINDING.md): the NQ order-flow (OFI) result, **superseded** by [docs/OFI-POINT-IN-TIME-2026-10-28.md](docs/OFI-POINT-IN-TIME-2026-10-28.md), a point-in-time test that found no predictive edge

## Dependencies

```bash
ml/.venv/bin/pip install -r ml/requirements.txt   # Windows: ml/.venv/Scripts/pip install -r ml/requirements.txt
```

Includes the test and lint tools (pytest, pytest-cov, hypothesis, ruff) and `shap`. The `xgboost` pin here writes every Take-It classifier JSON, and XGBoost promises a model loads in the version that wrote it and later ones, so the sidecar's `xgboost` must never be older. To move this pin, raise the sidecar's `xgboost` (the floor in `sidecar/requirements.in`, then re-run the compile command in `sidecar/requirements.txt`'s header so the lock moves) and add a fixture in `sidecar/tests/fixtures/takeit/`, in the same commit; `api/__tests__/takeit-model-sync.test.ts` fails otherwise. `scikit-learn` is pinned for `ml/`'s own local joblibs; the sidecar no longer pins it or loads anything pickled with it (`shap` still pulls it in). Dependabot ignores both pins in this folder.
