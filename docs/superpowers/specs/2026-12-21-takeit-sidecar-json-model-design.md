# Take-It sidecar: load the model from XGBoost's own JSON, not a pickle

**Goal:** the sidecar explains Take-It rows (SHAP flags) from the classifier JSON that Vercel already scores from. Then no XGBoost or shap upgrade can stop the flags by making a pickle unloadable.

**Status:** design, 2026-12-21. The owner picked this approach ("your pick is fine", 15:47 CT 12-21) over pinning plus a test, and over waiting for the next retrain. Phase 0 is shipped (235fea117). Owner decisions, 16:09 CT 12-21 ("your recommendations are fine"): delete the repair script (Phase 1), and Phase 2 is an owner read.

## Why

- **The pickle can stop loading.**
  - The sidecar unpickles `takeit/{alert_type}_joblib_{version}.joblib` (`sidecar/src/takeit_bundles.py` `_download_bundle`, `joblib.load`).
  - The v2026-05-16 models were written by XGBoost 3.2.0. The Blob JSON's `xgb_model.version` is `[3, 2, 0]`; the sidecar runs 3.4.1.
  - Every load logs XGBoost's warning that a serialized (pickled) model from an older version should be re-exported with `Booster.save_model`. It appears in the sidecar's Railway logs at 2026-12-21 14:26:45Z, once per bundle.
  - XGBoost promises that its own JSON/UBJSON format loads in later versions. It makes no such promise for pickles (`xgboost.readthedocs.io/en/stable/tutorials/saving_model.html`).
- **Before Phase 0, nothing held the versions back, and nothing would catch a break.**
  - `sidecar/requirements.in` read `xgboost>=2.1.0` and `shap>=0.45.0`, and Dependabot's weekly `sidecar-minor-patch` group (`.github/dependabot.yml`) took minor updates.
  - The sidecar tests fake `joblib` and `shap` (`sidecar/tests/takeit_fakes.py`, the `blobs` fixture in `sidecar/tests/conftest.py`). No test loads a Take-It file the way production does.
  - A bump that broke unpickling would pass CI. In production every version would then report `load_failed`, and new alerts would get no SHAP flags.
  - Take-It probabilities are not at risk: Vercel scores from the JSON (`api/_lib/takeit-bundle-loader.ts` fetches it, `api/_lib/takeit-score.ts` scores it).
- **Unpickling runs code.** A tampered joblib in Blob would run code on the sidecar. Parsing JSON cannot.
- **The calibrator pickle ties scikit-learn's version to `ml/`.** `scikit-learn==1.8.0` is pinned in `sidecar/requirements.in` and `ml/requirements.txt` so the pickled `IsotonicRegression` loads. The sidecar's SHAP path never uses the calibrator. Only `sidecar/src/repair_top_features.py` does (`_calibrated_probs`, via `calibrator.transform`).

## What already exists

Blob already holds each version's model in XGBoost's own format, and Vercel scores from it.

- **Path:** `takeit/{alert_type}_classifier_{version}.json` (`api/_lib/takeit-bundle-loader.ts` `pathnameForVersion`).
- **Writers:** `ml/src/takeit/export_model.py` `build_bundle` builds the file. `scripts/upload_takeit_bundles.mjs` `uploadBundle` uploads it beside the joblib, under the same version string.
- **Contents:**
  - `version` and `alert_type`;
  - `xgb_json_schema` (`"2.1"`, `export_model.SUPPORTED_XGB_JSON_SCHEMA`; Vercel refuses any other value through `SUPPORTED_XGB_JSON_SCHEMAS` in `api/_lib/takeit-score.ts`);
  - `feature_cols`;
  - `xgb_model`, which is `booster.save_raw(raw_format="json")`, parsed (`_xgb_to_json`);
  - `isotonic` knots `{x_thresholds, y_thresholds, out_of_bounds: "clip"}` (`_isotonic_to_json`);
  - plus metadata.
- **Sizes for v2026-05-16:** lottery 3,650,699 bytes, silentboom 1,941,510.

**Parity probe (2026-12-21, read-only, the sidecar venv: xgboost 3.4.1, shap 0.54.1).**
- For each type it took 2,000 recent v2026-05-16 rows' stored `takeit_features`.
- It loaded `xgb_model` into an `xgb.Booster` with `load_model(bytearray(json.dumps(xgb_model).encode()))` and compared that against the pickled `XGBClassifier`.
- The spec reviewer reproduced it independently: the same results, an identical `expected_value`, and 0.12–0.15 s per load including the explainer.

| | lottery (74 features) | silentboom (49) |
|---|---|---|
| `feature_cols` equal to the joblib's | yes | yes |
| SHAP max \|diff\| | 0 | 0 |
| rows whose top-3 positive/negative names or order differ | 0 | 0 |
| raw margin max \|diff\| | 0 | 0 |
| calibrated prob, joblib calibrator vs `np.interp` on the JSON knots | 6.0e-08 | 6.0e-08 |
| JSON prob vs stored `takeit_prob` (the TS scorer) | ≤ 5.1e-05 | ≤ 2.1e-05 |

So for SHAP the JSON gives the sidecar the same model, bit for bit.

## Approaches

1. **Load the classifier JSON that already exists (chosen).**
   - The sidecar reads the file Vercel scores from, so one file defines the model for both readers.
   - Nothing new is exported or uploaded, and training code is unchanged.
2. **Export a second native file (`save_model` to `.ubj`) and upload it beside the joblib.** Rejected:
   - It is a second copy of what the JSON already holds.
   - It changes `ml/src/takeit/` training code, which is an owner read.
3. **Pin XGBoost exactly and add a load test against the real joblibs.** Kept only as the Phase 0 stopgap:
   - Pickles still stop loading eventually.
   - CI would need the real models committed.
   - The code-execution risk stays.

## Goals, non-goals, anti-goals

- **Goals:**
  - The sidecar never unpickles a Take-It file.
  - A CI test fails any XGBoost or shap version that can no longer load a model written by the training version, or that explains it differently.
  - Dependabot can update xgboost and shap in the sidecar again.
- **Non-goals:**
  - Changing Vercel scoring or the JSON format.
  - Retraining.
  - Changing `ml/`'s local joblib output. `ml/src/takeit/train.py` still writes `{alert_type}_classifier.joblib`, and `ml/` workflows and `ml/src/takeit/shap_explainer.py` read it locally.
  - Deleting anything from Blob.
  - Shrinking the sidecar image. `shap` depends on `scikit-learn`, which depends on `joblib`, so both stay installed whatever `requirements.in` lists.
- **Anti-goals:**
  - Any change in a stored or served SHAP flag from this migration. Its bar is the parity above: SHAP values bit-identical between the joblib and the JSON on the same stack. Later xgboost or shap bumps are held to the fixture test instead (Phase 2 step 7: 1e-6 and an identical top-3).
  - Any window in which SHAP flags stop filling.

## Phases

### Phase 0: stopgap pin (SHIPPED, 235fea117, live 15:55 CT 12-21)

- `xgboost==3.4.1` in `sidecar/requirements.in` and `ml/requirements.txt`.
- Dependabot ignores xgboost in `/sidecar` and `/ml`.
- It protects the pickle path until Phase 2 ships. Phase 3 relaxes it.

### Phase 1: delete the one-off repair script (owner decided)

`sidecar/src/repair_top_features.py` is the only other sidecar code that reads a joblib. Task 6 of `2026-12-20-sidecar-shap-version-and-sentry-dedupe-design.md` ran its dry run on 2026-12-21.
- It found no flag damaged by the old model bug.
- It planned one row: lottery 928105, an exact SHAP tie between two features.
- The owner left that row unapplied.

Phase 1 ships before Phase 2, because Phase 2 stops the loader returning what the script needs (`model.predict_proba`, `model.get_booster`, `calibrator`).

The bug it repaired cannot recur, because Task 5 explains each row with its own version. Delete:
- `sidecar/src/repair_top_features.py` and `sidecar/tests/test_repair_top_features.py`;
- in `sidecar/README.md`:
  - its section, "Repairing stored SHAP flags";
  - its line in the source layout;
  - the end of "What it does", which says the repair script is the only code here that writes to Postgres. It becomes: nothing in `sidecar/` writes to Postgres;
  - its mention in the `psycopg2` line under "Operational notes". psycopg2 stays for the `/health` probe.

No test, config or other code imports it (grep of the repo for `repair_top_features`, 12-21). The 12-20 spec's Task 6 section stays as history, with an "As built" note that the script was deleted.

The rejected alternative was to keep the script, adapted to the JSON bundle: a Booster `predict` and `np.interp` on the `isotonic` knots in place of `predict_proba` and the pickled calibrator.

### Phase 2: the sidecar loads the JSON

Files:
- `sidecar/src/takeit_bundles.py`;
- `sidecar/src/takeit_server.py` (`is_enabled`, the module docstring);
- `sidecar/tests/takeit_fakes.py` and `sidecar/tests/conftest.py`;
- `sidecar/tests/test_takeit_bundles.py`, `sidecar/tests/test_takeit_server.py` and `sidecar/tests/test_takeit_routes.py`;
- new under `sidecar/tests/fixtures/takeit/`: the fixture model, its golden SHAP values, and its generator script;
- a new `sidecar/tests/test_takeit_real_model.py`;
- a new `sidecar/tests/test_takeit_schema_parity.py`, a new `sidecar/tests/test_takeit_version_rule.py`, and the `sidecar` paths filter in `.github/workflows/ci.yml`;
- `sidecar/src/main.py` and `sidecar/tests/test_main.py` (the boot warm-up, step 10);
- `sidecar/README.md`;
- `docs/runbooks/takeit-rollback.md`;
- `ml/README.md` (the `src/takeit/` row of its source table);
- the comments in `api/cron/takeit-fill-shap.ts` that say a file "would not unpickle".

**As built (2026-12-22):** the schema-parity and version-rule guards moved from the two pytest files above to the Vitest test `api/__tests__/takeit-model-sync.test.ts`, which the local gate runs, and the `sidecar` paths filter additions went with them (`2026-12-22-takeit-guards-in-local-gate.md`). Step 2 below keeps the original design as history; step 7's version-rule bullet and Phase 3 name the new test.

That is more than five files, which CLAUDE.md treats as a soft limit. They are one change: the loader, its fakes, and the text that describes it.

1. **Fetch.** `_download_bundle(alert_type, version)` lists and fetches `takeit/{alert_type}_classifier_{version}.json`.
   - It matches the pathname exactly, as today.
   - If no entry matches, it raises `BundleNotFoundError`, so `unknown_version` keeps its meaning.
2. **Validate.** Parse with `json.loads`, then validate before anything is cached (`_check_bundle`'s role). The document must be a dict, and:
   - `version` equals the requested version, and `alert_type` the requested type;
   - `xgb_json_schema` is in `SUPPORTED_XGB_JSON_SCHEMAS = {"2.1"}`. It mirrors `export_model.SUPPORTED_XGB_JSON_SCHEMA` and `SUPPORTED_XGB_JSON_SCHEMAS` in `api/_lib/takeit-score.ts`, so both readers refuse the same files.
     - `test_takeit_schema_parity.py` reads those two files from the repo and fails when their values differ from the sidecar's. Without it, a schema bump in the writer and in Vercel alone would make every row of the new version `load_failed`.
     - The `sidecar` paths filter in `.github/workflows/ci.yml` adds `api/_lib/takeit-score.ts` and `ml/src/takeit/export_model.py`, with a comment naming the test, so an edit to either runs the sidecar job. This follows the `uw_stream` filter's precedent.
   - `feature_cols` is a non-empty list of str;
   - `xgb_model` is a dict.

   Any failure raises `ValueError`. `load_bundle` remembers it as a failure, and `takeit_server._load_or_reason` reports it once through `logger.exception` (the Sentry event) and returns `load_failed`, exactly as an unloadable pickle does today.
3. **Load.**
   - `xgboost` and `shap` are imported lazily inside `_download_bundle`, as `joblib` and `shap` are today, so the module imports without them.
   - Build `booster = xgb.Booster()`, then `booster.load_model(bytearray(json.dumps(doc["xgb_model"]).encode("utf-8")))`, then `shap.TreeExplainer(booster)`.
   - After `load_model` and before caching, `booster.feature_names` must equal `feature_cols`; anything else (including no names) raises `ValueError`. shap calls XGBoost with `validate_features=False`, so a misordered `feature_cols` would otherwise explain the wrong features without an error. Both production files carry names equal to their `feature_cols`, and the export trains on a named DataFrame.
   - The cached bundle holds `model` (the Booster), `feature_cols` and `explainer`.
   - It does not hold the parsed document or the raw bytes (R1: the LRU keeps up to 4 bundles, and the JSON is up to 3.7 MB). It does not hold `isotonic` either: with the repair script gone, nothing in the sidecar reads it.
4. **Explain.** `_explain_group` (`takeit_server.py`) is unchanged: it reads `feature_cols` and `explainer`. Threads are unchanged too: the unpickled production Booster and the JSON-loaded one both report `nthread` 0 (all cores) in `save_config()`.
5. **Imports.** `is_enabled` stops importing `joblib`, and its missing-dependency message names xgboost and shap only.
6. **Fakes.**
   - `takeit_fakes.py` serves JSON documents instead of joblib bytes. The Blob listing and fetch fakes stay.
   - `conftest.py` splits today's `blobs` fixture in two: a Blob-only fixture that fakes the two Blob functions, and `blobs`, which builds on it and also puts the module fakes in `sys.modules`. The real-model test uses the Blob-only one.
   - The module fakes replace `sys.modules["xgboost"]` with a fake whose `Booster` records the bytes it was loaded from and reports `feature_names`. The `shap` fake is asserted to have been called with that Booster.
   - Every existing loader case is re-expressed over JSON: not found, failure memory, LRU, the eviction log, and the malformed bundle. The malformed case now covers each validation rule in step 2.
7. **The CI guard, a committed fixture model.** The generator script is committed and run by hand; CI never runs it. It has two steps, each in the venv its docstring names:
   - **Write the model, in a scratch venv with `xgboost==3.2.0`,** the version that wrote the production models. It trains a small classifier on seeded synthetic data with NaNs, as a named DataFrame. It exports it the way `export_model.build_bundle` does: `version`, `alert_type`, `xgb_json_schema`, `feature_cols`, and an `xgb_model` from `save_raw(raw_format="json")`.
   - **Compute the golden file, in the sidecar venv** (its locked xgboost 3.4.1 and shap 0.54.1, what production serves today). It loads the document the way Phase 2 does. For each kept row it writes the full SHAP vector, the explainer's `expected_value`, and the top-3 positive and negative names as `_explain_group` returns them.
   - **It keeps about 20 rows that are clear of ties.** Within each sign, the gaps between ranks 1–2, 2–3 and 3–4 are each at least 1e-3, and each top-3 value is at least 1e-3 from 0, because `_explain_group` splits on `> 0` and `< 0`. Near-ties are common: in the reviewer's probe, 376 of 2,000 lottery rows had a top-4 gap under 1e-3. So the script scores a pool of about 2,000 candidate rows and keeps the first 20 that pass.
   - `test_takeit_real_model.py` uses real xgboost and shap, with no fakes for either. It serves the fixture through the Blob-only fixture and loads it with `load_bundle`. It asserts:
     - `bundle["explainer"].shap_values` and `expected_value` match the golden file within an absolute 1e-6. The tolerance is deliberate: the golden values come from Windows, and CI runs Linux;
     - `_explain_group` returns the golden top-3 exactly.
   - This is the guard. A Dependabot bump of xgboost or shap that cannot load a 3.2.0-written model, or that moves a SHAP value or a top-3, fails CI.
   - **Two fixtures ship in Phase 2:** one written by 3.2.0, the writer of the live models, and one written by 3.4.1, `ml/`'s pin since Phase 0 and so the writer of the next retrain.
   - **Fixtures are added, never replaced.** When `ml/`'s xgboost pin moves, a fixture written by the new pin is added in the same commit. Old models stay in Blob, so their fixtures stay too.
   - **`api/__tests__/takeit-model-sync.test.ts` enforces the version rule** (Phase 3). It reads `ml/requirements.txt`'s xgboost pin and asserts two things: the pin is no newer than the xgboost `sidecar/requirements.txt` locks, and a fixture written by the pin exists. The local gate runs it when `ml/requirements.txt` changes, and CI's `app:` paths filter lists that file, so a pin bump alone runs it.
8. **Before the push, a read-only parity run against production models:**
   - It uses Phase 2's `load_bundle` against Blob, and the joblib for comparison, on 2,000 recent v2026-05-16 rows per type.
   - It must show SHAP max |diff| 0 and no top-3 difference. This bit-identical bar is for this migration only (see Anti-goals).
   - It reads Neon, so it runs 05:00–18:00 CT, on any day before the push.
   - It is a scratch script, not committed. Its result goes in the commit message and the owner-read message.
9. **Docs.**
   - `sidecar/README.md` describes the JSON path and the boot warm-up.
   - `docs/runbooks/takeit-rollback.md` names the JSON as the file the sidecar loads.
   - `ml/README.md`'s `src/takeit/` row says the sidecar's SHAP route loads the classifier JSON of each row's version, not the joblib.
   - The `takeit-fill-shap.ts` comments say "could not be loaded or parsed" in place of "would not unpickle".
10. **Boot warm-up.** The sidecar loads models lazily, so without this the first load on a new image waits for the next alert, often the next morning. After the HTTP server is up, and only when `takeit_server.is_enabled()`, a daemon thread does the following:
    - It reads `takeit/latest.json`, the manifest the uploader writes and Vercel reads: `{"lottery": "takeit/lottery_classifier_<version>.json", ...}`. From each alert type's path it takes the version. Other keys are ignored: `scripts/takeit-rollback.mjs` adds `rolled_back_at`.
    - For each type, it loads that version through `_load_or_reason` and explains one row with every feature missing.
    - A success logs one INFO line, `takeit bundle warmed: <type>@<version>`, through the `sidecar` logger (`logger_setup.log`). Module loggers such as `takeit_server.logger` have no handler and drop INFO in production.
    - A failure is reported the way a request's failure is: `logger.exception` (one Sentry event) for a load or explain error, and a WARNING for a missing file. An unreadable or malformed manifest is one `logger.exception`.
    - It never raises out of the thread and never blocks the server.

    The manifest is read only to warm the cache. Explaining still uses the version each row names, never the manifest's.

### Phase 3: dependencies

Files: `sidecar/requirements.in`, its compiled `sidecar/requirements.txt`, `ml/requirements.txt`, `.github/dependabot.yml`, `sidecar/README.md` ("Dependencies"), `ml/README.md`.

- **Sidecar requirements.**
  - Remove the direct `joblib` and `scikit-learn` lines once a grep shows nothing in `sidecar/src` imports them.
  - Both stay installed through `shap`. scikit-learn then moves with shap's own floor instead of an exact pin, which is harmless, because the sidecar no longer unpickles anything of scikit-learn's.
  - Recompile `requirements.txt` without `--upgrade`. Only the annotations should change: no package drops or moves.
- **Version floors.**
  - Replace the stopgap `xgboost==3.4.1` with `xgboost>=3.4.1`, the version the parity run and the fixture test proved. The models were written by 3.2.0. XGBoost promises that a model loads in newer versions, not older ones, so the floor is never lowered below the version that wrote the live models.
  - `shap>=0.54.1`, the version parity was proven on.
- **Dependabot.** Remove the `/sidecar` ignores for xgboost and scikit-learn. A sidecar xgboost or shap bump now has to pass the Phase 2 fixture test.
  - That only bites if the PR's CI is read first. `sidecar/README.md` "Dependencies" says these PRs are applied on main by hand. It gains one sentence: apply a sidecar Dependabot PR only after its CI on GitHub is green, because a local gate on a venv that was not reinstalled tests the old versions.
- **`ml/` and the version rule.**
  - The rule: **`ml/`'s xgboost pin is never newer than the sidecar's locked xgboost.** XGBoost promises a model loads in its own and later versions, not earlier ones, so every reader must be at least as new as the writer.
  - When `ml/`'s pin moves, in the same commit: raise the sidecar's floor to at least the new pin, and add a fixture written by it (Phase 2 step 7). `api/__tests__/takeit-model-sync.test.ts` fails a commit that forgets either.
  - `ml/requirements.txt` keeps its exact xgboost pin and its Dependabot ignore, so the writer moves only by hand. Its comment states the rule above, in place of the pickle reason Phase 0 gave.
  - It keeps the `scikit-learn==1.8.0` pin, and gains a comment: the pin is for `ml/`'s own local joblibs, and the sidecar no longer depends on it.
- **Stale text Phase 3 also fixes.**
  - `.github/dependabot.yml`, `/ml`: the xgboost and scikit-learn ignore comments say the pickles are loaded by the sidecar and that `/sidecar` ignores them too. They are reworded to the reasons above.
  - `ml/README.md` "Dependencies": the scikit-learn sentence that points at `sidecar/requirements.in` and the xgboost lockstep sentence Phase 0 added are replaced by the rule above.

### Phase 4: the uploader and docs

Files: `scripts/upload_takeit_bundles.mjs`, `docs/runbooks/takeit-rollback.md`. `docs/ARCHITECTURE.md` needs nothing: it never names the joblib (grep, 12-21).

- `uploadBundle` stops uploading the joblib. Its trust-model comment and its "joblib missing" warning go. The JSON upload is unchanged.
- The existing `takeit/*_joblib_*.joblib` blobs stay in Blob: a sidecar rolled back past Phase 2 needs them.
- The runbook says that a sidecar rolled back past Phase 2 reports `unknown_version` for any version uploaded after Phase 4, because that version has no joblib.

## Rollout

- **Push timing.** Phases 1–3 redeploy the sidecar, so push after 15:00 CT (CLAUDE.md). Phase 4 changes no running service.
- **Order.**
  1. Phase 1 ships first.
  2. Phase 2 ships alone, after its parity run and the owner's yes (it is an owner read).
  3. Phase 3 follows once Phase 2 is live, because it removes what a rollback of Phase 2 would need: the direct pins and the Dependabot ignores.
  4. Phase 4 also waits until Phase 2 is live. A version uploaded without a joblib before then would be `unknown_version` to the pickle-loading sidecar: an `error` and a Sentry event on every cron tick.
- **The first JSON load happens at deploy, through the boot warm-up (Phase 2 step 10).** A Linux-only load or explain failure is a Sentry event minutes after the push, not at about 08:30 CT the next morning on live alerts. It replaced a manual smoke request, which needed the sidecar's secret on disk and ran against the owner's automate-don't-operate rule. It also covers every later deploy, including Dependabot bumps after Phase 3.
- **Push window: 15:00–18:00 CT.** After 15:00 for the live feed. Before 18:00 because the sidecar's boot probes Neon, which sleeps 18:00–05:00 CT. A yes that comes later ships the next day.
- **After that, the signals are automated:**
  - If a version fails to load, the sidecar sends a Sentry event through `logger.exception`, and `takeit-fill-shap` reports `partial` on its own monitor.
  - If a version is missing, the cron reports `error` and sends its own Sentry event.
  - The deploy's boot logs are read once, as with every sidecar push. They should show `takeit bundle warmed` for both types, and no XGBoost "serialized model" warning: that warning came from unpickling.
- **Rollback of Phase 2.** Redeploy the previous sidecar deployment in Railway. The joblibs are still in Blob, the Phase 0 pins still hold until Phase 3, and the cron is unchanged.

## Data dependencies

- No migrations.
- No new env vars: `BLOB_READ_WRITE_TOKEN` is already set on the sidecar.
- Blob paths `takeit/{lottery,silentboom}_classifier_v2026-05-16.json` exist; the 12-21 probe read both.

## Decisions

- **Q1 (owner, 16:09 CT 12-21): delete `repair_top_features.py`.** See Phase 1.
- **Q2 (owner, 16:09 CT 12-21): Phase 2 is an owner read.**
  - CLAUDE.md lists `takeit-*` under `api/_lib/` and `takeit/` under `ml/src/` as trade math. On 12-20 the sidecar's own Take-It loader change (Task 5) was handled as an owner read.
  - SHAP flags explain a score rather than being one, and they are proven bit-identical. But the owner reads them while trading.
- **Author calls from the second review:**
  - the `feature_names` check (Phase 2 step 3);
  - the schema parity test and CI filter (step 2);
  - goldens computed on the served stack (step 7);
  - the boot warm-up (Phase 2 step 10, Rollout). It replaces a manual smoke request, per the owner's automate-don't-operate rule;
  - the version rule (Phase 3), enforced by `api/__tests__/takeit-model-sync.test.ts`, with a 3.4.1 fixture beside the 3.2.0 one.

## Constants

| Constant | Value | Why |
|---|---|---|
| `SUPPORTED_XGB_JSON_SCHEMAS` (sidecar) | `{"2.1"}` | mirrors `export_model.SUPPORTED_XGB_JSON_SCHEMA` and `api/_lib/takeit-score.ts` |
| xgboost floor (sidecar) | `>=3.4.1` | proven by the parity run and the fixture; at least `ml/`'s pin |
| version rule | `ml/` xgboost pin ≤ the sidecar's locked xgboost | a model loads in its writer's and later versions only |
| shap floor (sidecar) | `>=0.54.1` | the version parity was proven on |
| fixture writer versions | xgboost 3.2.0 and 3.4.1 | the writer of the live models, and `ml/`'s current pin |
| golden-value stack | xgboost 3.4.1, shap 0.54.1 | what production serves today |
| fixture SHAP tolerance | absolute 1e-6 | golden values from Windows, CI on Linux |
| fixture tie gap | ≥ 1e-3 between ranks 1–2, 2–3, 3–4 and from 0 | keeps a last-bit difference from reordering a golden top-3 |
| fixture rows | about 20, from a pool of about 2,000 | near-ties are common |
| production parity bar (this migration) | SHAP max \|diff\| 0, top-3 diffs 0 | what the 12-21 probe measured |
