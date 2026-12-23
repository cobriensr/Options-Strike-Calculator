# Take-It sidecar JSON model: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** the sidecar explains Take-It rows from `takeit/{alert_type}_classifier_{version}.json`, the file Vercel scores from, and never unpickles a Take-It file. Each deploy loads the live models at boot, and a CI test fails any xgboost or shap version that cannot load or explain a model the way production does today.

**Architecture:**
- **Loading.** `takeit_bundles._download_bundle` fetches the classifier JSON instead of the joblib. It validates the document, loads `xgb_model` into an `xgboost.Booster`, and attaches `shap.TreeExplainer(booster)`.
- **Unchanged.** The cache, the failure memory and `_explain_group` stay as they are.
- **Boot warm-up.** A daemon thread loads each version named in `takeit/latest.json`, so a load failure surfaces at deploy time.
- **CI guard.** Committed fixture models, written by XGBoost 3.2.0 and 3.4.1, with golden SHAP values from the served stack, guard upgrades in CI.

**Tech Stack:** Python 3.12, xgboost 3.4.1, shap 0.54.1, pandas, numpy, pytest, ruff (sidecar `make review`). Node scripts and the GitHub Actions paths filter for the last tasks.

**Spec:** `docs/superpowers/specs/2026-12-21-takeit-sidecar-json-model-design.md`. Read it with this plan: it carries the why, the parity numbers and the owner's decisions.

## Global Constraints

- Supported `xgb_json_schema` values: `{"2.1"}`, the same set as `export_model.SUPPORTED_XGB_JSON_SCHEMA` and `SUPPORTED_XGB_JSON_SCHEMAS` in `api/_lib/takeit-score.ts`.
- Blob path the sidecar loads: `takeit/{alert_type}_classifier_{version}.json`, matched by exact pathname. The manifest is `takeit/latest.json`, mapping each alert type to that path. Keys that are not alert types are ignored (the rollback script adds `rolled_back_at`). It is read only to warm the cache, never to choose the model that explains a row.
- INFO lines meant for the production logs go through `logger_setup.log` (the `sidecar` logger). Module loggers (`logging.getLogger(__name__)`) have no handler and drop INFO; their WARNING and ERROR still reach stderr and Sentry.
- Booster load: `booster.load_model(bytearray(json.dumps(doc["xgb_model"]).encode("utf-8")))`. This is the exact form the parity probe proved bit-identical.
- `booster.feature_names` must equal `feature_cols`, or the load fails.
- The cached bundle holds `model`, `feature_cols` and `explainer`. It holds no parsed document, no raw bytes and no `isotonic`.
- Version rule: `ml/`'s xgboost pin is never newer than the sidecar's installed xgboost, and a fixture written by that pin exists. A test enforces both.
- Sidecar floors after Task 5: `xgboost>=3.4.1`, `shap>=0.54.1`.
- Fixture writers: xgboost 3.2.0 and 3.4.1. Golden values come from xgboost 3.4.1 with shap 0.54.1.
- Fixture tolerance: absolute 1e-6 on SHAP values and `expected_value`. Top-3 names must be exact.
- Fixture tie rule: within each sign, gaps between ranks 1–2, 2–3 and 3–4 are at least 1e-3, and each top-3 value is at least 1e-3 from 0. Keep 20 rows from a pool of 2,000.
- Fixtures are added, never replaced.
- Push anything under `sidecar/` from 15:00 to 18:00 CT: after the live feed, before Neon sleeps (the sidecar's boot probes Neon). A read of production Neon runs 05:00–18:00 CT only.
- Tasks 2–4 together are an owner read: they are held on this branch until the owner says yes.
- No test touches a real database, Blob or outside host. Test data is synthetic. No committed file contains a home path: use a placeholder such as `<scratch>`.

## Review Focus

These are inputs the spec implies but that no existing test exercises. Each line names the test that pins it.

1. **A Blob file that is not JSON** (a truncated or HTML error body). Expected: `load_failed`, remembered, no cache entry. Test: Task 2's `test_a_malformed_document_is_refused_and_remembered[not-json]`.
2. **A document whose `version` or `alert_type` disagrees with its path** (a file uploaded under the wrong name). Expected: refused, never explained with the wrong model. Test: `...[version-mismatch]` and `...[alert-type-mismatch]`.
3. **A newer schema (`"2.2"`) or a missing one.** Expected: refused, as Vercel refuses it. Test: `...[schema-2.2]` and `...[schema-missing]`.
4. **A Booster whose feature names are reordered, or absent.** Expected: refused. shap would otherwise explain the wrong columns silently. Test: `...[names-reordered]` and `...[names-missing]`.
5. **A manifest that is missing, not JSON, or names a path that is not a classifier JSON of its own type, and one after a rollback, which carries `rolled_back_at`.** Expected: the first kind is reported once and loads nothing, and requests are unaffected; the rollback manifest warms normally. Test: Task 3's `test_current_versions_refuses_a_malformed_manifest`, `test_current_versions_ignores_keys_that_are_not_alert_types` and `test_warm_up_reports_an_unreadable_manifest_once`.

---

### Task 1: Delete the one-off repair script (spec Phase 1)

Ships on its own, after review, in the push window. Tonight is fine if the window allows.

**Files:**
- Delete: `sidecar/src/repair_top_features.py`
- Delete: `sidecar/tests/test_repair_top_features.py`
- Modify: `sidecar/README.md`
- Modify: `docs/superpowers/specs/2026-12-20-sidecar-shap-version-and-sentry-dedupe-design.md` (an "As built" note only)

**Interfaces:**
- Consumes: nothing.
- Produces: nothing later tasks use. After this task, no `sidecar/src` file reads `calibrator`, `predict_proba` or `get_booster`.

- [ ] **Step 1: Confirm nothing else uses it.** Run `git grep -n "repair_top_features"` from the repo root. Expected: hits only in the two files being deleted, `sidecar/README.md`, and specs under `docs/superpowers/`.
- [ ] **Step 2: Delete the two files** with `git rm`, which also stages the deletions.
- [ ] **Step 3: Edit `sidecar/README.md`.**
  - Remove the section `## Repairing stored SHAP flags (one-off)`, all of it, up to the next `## ` heading.
  - Remove the `repair_top_features.py` line from "Source layout".
  - In the paragraph after "What it does", replace the sentence "The running sidecar writes nothing to Postgres; the one-off repair script (see "Repairing stored SHAP flags" below), run by hand, is the only code here that does." with "Nothing in `sidecar/` writes to Postgres."
  - In "Operational notes", end the `psycopg2` line after "backs the `/health` DB probe."
- [ ] **Step 4: Add the "As built" note.** In the 12-20 spec, under the Task 6 heading, add one line: `As built: the dry run on 2026-12-21 found no damaged flag (one planned row, an exact SHAP tie, left unapplied by the owner), and the script was deleted on 2026-12-21 (2026-12-21-takeit-sidecar-json-model-design.md, Phase 1).` Use Edit, not Write.
- [ ] **Step 5: Verify.**
  - Run `make review PYTHON=.venv/Scripts/python` in `sidecar/`. Expected: ruff clean, all tests pass.
  - Then run `npm run review` from PowerShell at `F:`. Expected: exit 0.
- [ ] **Step 6: Commit.**

```bash
git add sidecar/README.md docs/superpowers/specs/2026-12-20-sidecar-shap-version-and-sentry-dedupe-design.md && git commit -m "chore(sidecar): Delete the one-off SHAP-flag repair script, whose dry run found nothing to repair"
```

### Task 2: The sidecar loads the classifier JSON (spec Phase 2, steps 1–6 and 9)

**Files:**
- Modify: `sidecar/src/takeit_bundles.py`. Change the module docstring, the `FAILURE_TTL_S` comment and `BundleNotFoundError`'s docstring. Replace `_check_bundle` with `_check_document`, and change `_download_bundle` and the `load_bundle` docstring.
- Modify: `sidecar/src/takeit_server.py` (module docstring, `is_enabled`)
- Modify: `sidecar/tests/takeit_fakes.py`, `sidecar/tests/conftest.py`
- Modify: `sidecar/tests/test_takeit_bundles.py`, `sidecar/tests/test_takeit_server.py`
- Modify: `sidecar/README.md` (the "Loading", "Response" and "Failure memory" bullets)
- Modify: `docs/runbooks/takeit-rollback.md` (the two joblib passages)
- Modify: `ml/README.md`, the `src/takeit/` row: "which loads the joblib of each row's own version" becomes "which loads the classifier JSON of each row's own version".
- Modify: `api/cron/takeit-fill-shap.ts`, comments only. The three that say "would not unpickle" each become "could not be loaded or parsed, or fails its checks".

**Interfaces:**
- Consumes: nothing from Task 1.
- Produces:
  - `takeit_bundles.SUPPORTED_XGB_JSON_SCHEMAS: frozenset[str] = frozenset({"2.1"})`, with a comment naming its two mirrors.
  - `takeit_bundles.load_bundle(alert_type: str, version: str) -> dict` (signature unchanged). It returns `{"model": xgboost.Booster, "feature_cols": list[str], "explainer": shap.TreeExplainer}`.
  - `takeit_bundles._check_document(doc: object, alert_type: str, version: str, path: str) -> None`. It raises `ValueError` naming `path` and the rule that failed.
  - Fixture `blob_store` (conftest): a `Blobs` with only `_list_blob`, `_fetch_blob` and `BLOB_READ_WRITE_TOKEN` patched.
  - Fixture `blobs` (conftest): `blob_store` plus `sys.modules["xgboost"]` and `sys.modules["shap"]` set to the fakes. `joblib` is no longer faked.
  - `Blobs` API:
    - `path(alert_type, version) -> "takeit/{alert_type}_classifier_{version}.json"`;
    - `add(alert_type, version, contributions=(0.5, -0.5)) -> path`, which serves a valid document (below);
    - `put(path: str, body: bytes) -> None`, which serves raw bytes at `path` and is used for the not-JSON case, the manifest (Task 3) and the fixtures (Task 4);
    - `replaced: dict[str, Any]`, served as `json.dumps(value).encode()` in place of the default document;
    - `unloadable: set[str]`, paths whose fake `Booster.load_model` raises `ValueError`;
    - `explain_errors` (unchanged);
    - `.xgboost` and `.shap`, the module fakes.
  - The default document `add` serves: `{"version": version, "alert_type": alert_type, "xgb_json_schema": "2.1", "feature_cols": ["f1", "f2"], "xgb_model": {"fake_model": path, "feature_names": ["f1", "f2"]}}`.
  - The fake `xgboost.Booster`:
    - `load_model(buf: bytearray)` records `buf` as `loaded_from`, parses it, raises `ValueError` if `fake_model` is in `unloadable`, and sets `source = fake_model` and `feature_names = parsed.get("feature_names")`;
    - the fake `shap.TreeExplainer(booster)` looks up contributions by `booster.source`.

- [ ] **Step 1: Rewrite the fakes and fixtures to the interface above.** Then run `make test PYTHON=.venv/Scripts/python` in `sidecar/`. Expected: the loader tests fail. The loader still asks for `_joblib_` paths, so `list_calls` and the returned models differ. That shows the tests read the new contract.
- [ ] **Step 2: Re-express every existing loader test over JSON**, in `test_takeit_bundles.py` and `test_takeit_server.py`. Each keeps its meaning:
  - Where a test compared `bundle["model"] == path`, it now compares `bundle["model"].source == path`.
  - Where it asserted `TreeExplainer.assert_called_once_with(path)`, it now asserts one call whose argument's `.source == path`.
  - Path literals change from `takeit/{t}_joblib_{v}.joblib` to `takeit/{t}_classifier_{v}.json`. The `.bak` stray-entry case becomes `..._v1.json.bak`.
  - `test_load_bundle_propagates_a_download_failure_and_caches_nothing` stays the fetch-failure case. The `unloadable` tests now mean "XGBoost cannot load the `xgb_model`".
- [ ] **Step 3: Write the new failing tests** in `test_takeit_bundles.py`:

```python
def test_load_bundle_fetches_the_classifier_json_at_the_exact_path(blobs: Blobs) -> None:
    blobs.add("silentboom", "v2026-05-23")
    takeit_bundles.load_bundle("silentboom", "v2026-05-23")
    assert blobs.list_calls == ["takeit/silentboom_classifier_v2026-05-23.json"]
    assert blobs.fetch_calls == ["https://blob.test/takeit/silentboom_classifier_v2026-05-23.json"]

def test_load_bundle_loads_the_booster_from_the_documents_xgb_model(blobs: Blobs) -> None:
    path = blobs.add("lottery", "v1")
    bundle = takeit_bundles.load_bundle("lottery", "v1")
    expected = {"fake_model": path, "feature_names": ["f1", "f2"]}
    assert bundle["model"].loaded_from == bytearray(json.dumps(expected).encode("utf-8"))
    assert set(bundle) == {"model", "feature_cols", "explainer"}

@pytest.mark.parametrize("case", [
    "not-json", "not-a-dict", "version-mismatch", "alert-type-mismatch",
    "schema-2.2", "schema-missing", "feature-cols-empty", "feature-cols-not-str",
    "feature-cols-missing", "xgb-model-not-a-dict", "xgb-model-missing",
    "names-reordered", "names-missing",
])
def test_a_malformed_document_is_refused_and_remembered(blobs: Blobs, case: str) -> None:
    ...  # build the default document for ("lottery", "v1"), break it per `case`
         # (not-json: blobs.put(path, b'{"version": '); names-*: edit xgb_model.feature_names),
         # serve it, then:
    with pytest.raises(ValueError):
        takeit_bundles.load_bundle("lottery", "v1")
    with pytest.raises(takeit_bundles.CachedFailureError):
        takeit_bundles.load_bundle("lottery", "v1")
    assert takeit_bundles.loaded_bundle_names() == []
    blobs.shap.TreeExplainer.assert_not_called()  # every check runs before the explainer is built
```

  In `test_takeit_server.py`:
  - Add `test_is_enabled_needs_no_joblib`. Use `patch.dict(sys.modules, ...)` with `MagicMock()` for numpy, pandas, shap and xgboost, as the two existing `is_enabled` tests do, plus `"joblib": None`. Set `TAKEIT_SERVER_ENABLED=1` and the secret. Then `is_enabled()` is `True`. Real shap imports joblib, so the module fakes are what keep this test independent of test order.
  - Drop `"joblib"` from the two existing `is_enabled` dep patches.
  - Re-express the malformed-bundle test (one event, other version still explained) with a document that fails `_check_document`.

  Run: `make test PYTHON=.venv/Scripts/python`. Expected: the new tests FAIL.
- [ ] **Step 4: Implement it in `takeit_bundles.py`.**
  - The path is `f"takeit/{alert_type}_classifier_{version}.json"`, with the same exact-pathname match.
  - Parse with `json.loads(_fetch_blob(...))`.
  - Call `_check_document(doc, alert_type, version, path)`. It applies the dict, `version`, `alert_type`, schema, `feature_cols` and `xgb_model` rules, in that order.
  - Import `xgboost as xgb` lazily.
  - Build `booster = xgb.Booster()`, then call `booster.load_model(bytearray(json.dumps(doc["xgb_model"]).encode("utf-8")))`.
  - If `booster.feature_names != doc["feature_cols"]`, raise `ValueError`.
  - Import `shap` lazily and return `{"model": booster, "feature_cols": list(doc["feature_cols"]), "explainer": shap.TreeExplainer(booster)}`. Do not keep `doc`.
  - In `takeit_server.py`, `is_enabled` drops `import joblib`, and its warning reads "install xgboost/shap in the sidecar venv".
  - Update every docstring and comment that says joblib, unpickle or pickle in both files to the JSON path. Keep the existing explanation of why the explainer is built once. Leave the "reads no manifest" wording for Task 3, which changes it.
- [ ] **Step 5: Run the tests.** Run `make review PYTHON=.venv/Scripts/python` in `sidecar/`. Expected: all pass, ruff clean.
- [ ] **Step 6: Make the doc and comment edits** listed under Files.
  - In the runbook, the sidecar's file becomes `takeit/{feed}_classifier_{version}.json`, the same file the TS scorer reads.
  - The `_joblib_` files stay in Blob for a sidecar rolled back past this change.
  - Then run `git grep -n -i "unpickl" -- sidecar/src sidecar/README.md api/cron docs/runbooks/takeit-rollback.md` and expect no hits.
- [ ] **Step 7: Verify.** Run `npm run review` from PowerShell at `F:`. Expected: exit 0.
- [ ] **Step 8: Commit.**

```bash
git add sidecar/src/takeit_bundles.py sidecar/src/takeit_server.py sidecar/tests/takeit_fakes.py sidecar/tests/conftest.py sidecar/tests/test_takeit_bundles.py sidecar/tests/test_takeit_server.py sidecar/README.md docs/runbooks/takeit-rollback.md ml/README.md api/cron/takeit-fill-shap.ts && git commit -m "feat(sidecar): Load each Take-It model from its classifier JSON instead of unpickling the joblib"
```

### Task 3: Warm the live models at boot (spec Phase 2, step 10)

**Files:**
- Modify: `sidecar/src/takeit_bundles.py` (add `MANIFEST_PATH`, `current_versions`)
- Modify: `sidecar/src/takeit_server.py` (add `warm_current_versions`)
- Modify: `sidecar/src/main.py` (start the warm-up thread)
- Modify: `sidecar/tests/test_takeit_bundles.py`, `sidecar/tests/test_takeit_server.py`, `sidecar/tests/test_main.py`
- Modify: `sidecar/README.md` (one new bullet under the Take-It SHAP server, "Warm-up", and the "Loading" bullet's "reads no manifest")
- Modify: `docs/runbooks/takeit-rollback.md` and `ml/README.md` (their "reads no manifest" clauses)

**Interfaces:**
- Consumes (Task 2): `load_bundle`, `BundleNotFoundError`, the `blobs` fixture, `Blobs.put`.
- Produces:
  - `takeit_bundles.MANIFEST_PATH = "takeit/latest.json"`.
  - `takeit_bundles.current_versions() -> dict[str, str]`, mapping alert type to version.
    - It lists and fetches `MANIFEST_PATH` by exact pathname, and raises `BundleNotFoundError` if it is absent.
    - The manifest must be a dict holding at least one of `lottery` and `silentboom`. Other keys are ignored (the rollback script adds `rolled_back_at`). Each alert type's value must fullmatch `takeit/(lottery|silentboom)_classifier_([A-Za-z0-9._-]{1,64})\.json`, with the captured type equal to the key. Anything else raises `ValueError`.
    - The version class mirrors `takeit_server._VERSION_RE`; say so in a comment.
  - `takeit_server.warm_current_versions() -> None`. It never raises.
    - When `is_enabled()` is false it returns without a Blob call.
    - Otherwise it calls `current_versions()`. On any exception it logs `logger.exception("takeit warm-up: manifest unreadable")` and returns.
    - For each `(alert_type, version)`, in sorted order, it calls `_load_or_reason`. On a reason, the failure was already reported, so it moves on.
    - It explains `[{"alert_id": "warm-up", "features": {}}]` with `_explain_group`. On an exception it logs `logger.exception("takeit warm-up explain failed: %s@%s", ...)` and moves on.
    - On success it logs `log.info("takeit bundle warmed: %s@%s", ...)` with `log` from `logger_setup`, so the line reaches the production logs. Failures keep `logger.exception`, the module logger, which Sentry captures.
  - `main.main()` starts `threading.Thread(target=takeit_server.warm_current_versions, name="takeit-warm-up", daemon=True)` after `start_health_server` and the signal handlers, before the DB probe.

- [ ] **Step 1: Write the failing tests.**
  - In `test_takeit_bundles.py`:
    - `test_current_versions_reads_the_manifest`. Serve `{"lottery": "takeit/lottery_classifier_v1.json", "silentboom": "takeit/silentboom_classifier_v2.json"}` at `takeit/latest.json`. It returns `{"lottery": "v1", "silentboom": "v2"}`.
    - `test_current_versions_raises_bundle_not_found_without_a_manifest`.
    - `test_current_versions_refuses_a_malformed_manifest`, parametrized over: not JSON; a list; an empty dict; a path for the other type; a `_joblib_` path; a version with `/`.
    - `test_current_versions_ignores_keys_that_are_not_alert_types`: a manifest with `"rolled_back_at": "2026-12-21T22:00:00Z"` beside the two alert types returns the two versions.
    - Rewrite `test_load_bundle_reads_the_version_it_is_given_and_never_the_manifest`. It now asserts that a load lists and fetches only the exact classifier path, and never `MANIFEST_PATH`, since the constant now exists.
  - In `test_takeit_server.py`, with `blobs`, `TAKEIT_SERVER_ENABLED=1`, a secret, and the module fakes for the import check:
    - `test_warm_up_loads_and_explains_each_manifest_version`: `loaded_bundle_names() == ["lottery@v1", "silentboom@v2"]`, and no ERROR. The `sidecar` logger emits two `takeit bundle warmed` records. Capture them with a handler attached to that logger, without lowering any level: a test that lowers the level would hide a line production drops.
    - `test_warm_up_reports_a_load_failure_once_and_warms_the_rest`: lottery `unloadable`. One Sentry event (`sentry_events` fixture) naming `lottery@v1`, and silentboom warmed.
    - `test_warm_up_reports_an_unreadable_manifest_once`: no manifest. One event, and no bundle loaded.
    - `test_warm_up_reports_an_explain_failure_once`: `explain_errors` set for lottery. One event, and no warmed line for lottery.
    - `test_warm_up_does_nothing_when_disabled`: the env var unset, `blobs.blob_calls == 0`.
  - In `test_main.py`, add `threading.Thread` (as `main` sees it) to the `patched_subsystems` fixture, so no existing test starts a real warm-up thread. Then add `test_main_starts_the_takeit_warm_up_after_the_server`. Record the order: the server start, then the thread start with `target=takeit_server.warm_current_versions` and `daemon=True`, then the DB probe.

  Run: `make test PYTHON=.venv/Scripts/python`. Expected: these FAIL.
- [ ] **Step 2: Implement** the three functions and the `main.py` wiring to the interface above.
- [ ] **Step 3: Update the text.**
  - Add the README bullet: at boot the sidecar loads and explains one empty row with each version named in `takeit/latest.json`; a failure is one Sentry event at deploy time; the manifest is never used to choose the model that explains a row.
  - Reword every "reads no manifest" to "never uses the manifest to choose a row's model". It appears in the `takeit_bundles.py` and `takeit_server.py` module docstrings, the README "Loading" bullet, `docs/runbooks/takeit-rollback.md` and the `ml/README.md` `src/takeit/` row.
  - Then run `git grep -n "reads no manifest"` and expect no hits outside `docs/superpowers/`.
- [ ] **Step 4: Verify.**
  - Run `make review PYTHON=.venv/Scripts/python`. Expected: all pass.
  - Run `npm run review`. Expected: exit 0.
- [ ] **Step 5: Commit.**

```bash
git add sidecar/src/takeit_bundles.py sidecar/src/takeit_server.py sidecar/src/main.py sidecar/tests/test_takeit_bundles.py sidecar/tests/test_takeit_server.py sidecar/tests/test_main.py sidecar/README.md docs/runbooks/takeit-rollback.md ml/README.md && git commit -m "feat(sidecar): Load and explain the live Take-It models at boot, so a load failure surfaces at deploy"
```

### Task 4: The CI guard: fixture models, golden values, real-model, schema and version-rule tests (spec Phase 2, steps 2 and 7)

**Files:**
- Create: `sidecar/tests/fixtures/takeit/generate_fixture.py`
- Create: `sidecar/tests/fixtures/takeit/xgb-3.2.0_classifier.json`, `sidecar/tests/fixtures/takeit/xgb-3.2.0_golden.json`
- Create: `sidecar/tests/fixtures/takeit/xgb-3.4.1_classifier.json`, `sidecar/tests/fixtures/takeit/xgb-3.4.1_golden.json`
- Create: `sidecar/tests/test_takeit_real_model.py`, `sidecar/tests/test_takeit_schema_parity.py`, `sidecar/tests/test_takeit_version_rule.py`
- Modify: `.github/workflows/ci.yml` (the `sidecar` paths filter)

**Interfaces:**
- Consumes (Task 2):
  - `takeit_bundles.load_bundle`;
  - `takeit_bundles.SUPPORTED_XGB_JSON_SCHEMAS`;
  - the `blob_store` and `fresh_bundle_state` fixtures;
  - `Blobs.put(path, body)`;
  - `takeit_server._explain_group(bundle, rows)`.
- Produces: the fixture naming `xgb-<writer version>_classifier.json` / `xgb-<writer version>_golden.json`. Task 5's version rule depends on it.

- [ ] **Step 1: Write the schema parity test.** In `test_takeit_schema_parity.py`:
  - `REPO = Path(__file__).resolve().parents[2]`.
  - Parse `api/_lib/takeit-score.ts` with `SUPPORTED_XGB_JSON_SCHEMAS[^=]*=\s*new Set\(\[([^\]]*)\]\)` and take the quoted strings.
  - Parse `ml/src/takeit/export_model.py` with `^SUPPORTED_XGB_JSON_SCHEMA\s*=\s*"([^"]+)"` (multiline).
  - Assert that the TS set `== set(takeit_bundles.SUPPORTED_XGB_JSON_SCHEMAS)`, and that the ml value is in it.
  - A pattern that matches nothing fails with a message naming the file.

  Prove it bites: set the sidecar constant to `{"2.2"}` locally, run the test and see it FAIL, then restore it.
- [ ] **Step 2: Write the version-rule test `test_takeit_version_rule.py`.**
  - Read `REPO / "ml/requirements.txt"`.
  - Take the pin from `^xgboost==(\S+)` (multiline). If there is no match, fail naming the file.
  - Assert `Version(pin) <= Version(xgboost.__version__)`, with `packaging.version.Version`, which shap installs.
  - Assert that `fixtures/takeit/xgb-<pin>_classifier.json` exists.

  It fails until Step 5 writes the 3.4.1 fixture.
- [ ] **Step 3: Add the CI filter.** Under `sidecar:` in `.github/workflows/ci.yml`, add `'api/_lib/takeit-score.ts'`, `'ml/src/takeit/export_model.py'` and `'ml/requirements.txt'`. Give them a comment in the style of the `uw_stream` entries, naming the two tests that read them.
- [ ] **Step 4: Write the generator `generate_fixture.py`.** It has two subcommands. The docstring names the venv each needs, using placeholder paths, and says CI never runs it.
  - **`write --out DIR`**, in any venv with xgboost, scikit-learn, numpy and pandas (`XGBClassifier` needs scikit-learn):
    - Use seed `20261221` and 8 features `f0`–`f7`. Make 3,000 training rows, about 20% of values NaN, with labels from a nonlinear rule plus noise.
    - Train `XGBClassifier(n_estimators=50, max_depth=4, learning_rate=0.1, random_state=20261221, tree_method="hist")` on a named DataFrame.
    - Write `xgb-<xgboost.__version__>_classifier.json` as `{"version": "vfixture-<xgboost version>", "alert_type": "lottery", "xgb_json_schema": "2.1", "feature_cols": [...], "xgb_model": json.loads(booster.save_raw(raw_format="json"))}`.
  - **`golden --fixture FILE`**, in the sidecar venv:
    - Assert the installed xgboost and shap equal the versions pinned in `sidecar/requirements.txt`. Hard-coded versions would stop the generator after the first floor raise.
    - Load the document exactly as Task 2's loader does.
    - Draw a seeded pool of 2,000 rows (NaNs included) and compute `explainer.shap_values`.
    - Keep the first 20 rows that pass the tie rule in Global Constraints. Use top-4 by descending value and top-4 by ascending value.
    - Write the matching `_golden.json` with:
      - `writer_xgboost`;
      - `golden_stack` (the installed xgboost and shap versions; today `{"xgboost": "3.4.1", "shap": "0.54.1"}`);
      - `expected_value`;
      - per row: `features` (name → float or null), `shap_values` (list) and the `top_positive` and `top_negative` names. Derive the names from the vector by `_explain_group`'s rule: `argsort`, first 3, kept when `> 0` or `< 0`.
    - Fail if fewer than 20 rows pass.
- [ ] **Step 5: Write the failing test `test_takeit_real_model.py`.** Before the fixtures exist, `test_there_is_at_least_one_fixture` fails (an empty parametrize list would only skip).

```python
FIXTURES = sorted((Path(__file__).parent / "fixtures" / "takeit").glob("xgb-*_classifier.json"))

def test_there_is_at_least_one_fixture() -> None:
    assert FIXTURES

@pytest.mark.parametrize("fixture", FIXTURES, ids=lambda p: p.name)
def test_a_real_model_loads_and_explains_as_its_golden_file(
    blob_store: Blobs, fresh_bundle_state: None, fixture: Path
) -> None:
    import xgboost  # the real package: this test asks for no module fakes
    doc = json.loads(fixture.read_bytes())
    golden = json.loads(fixture.with_name(fixture.name.replace("_classifier", "_golden")).read_bytes())
    blob_store.put(f"takeit/{doc['alert_type']}_classifier_{doc['version']}.json", fixture.read_bytes())
    bundle = takeit_bundles.load_bundle(doc["alert_type"], doc["version"])
    assert isinstance(bundle["model"], xgboost.Booster)
    frame = pd.DataFrame([r["features"] for r in golden["rows"]], columns=doc["feature_cols"]).astype(float)
    np.testing.assert_allclose(np.asarray(bundle["explainer"].shap_values(frame)),
                               [r["shap_values"] for r in golden["rows"]], rtol=0, atol=1e-6)
    np.testing.assert_allclose(float(np.ravel(bundle["explainer"].expected_value)[0]),
                               golden["expected_value"], rtol=0, atol=1e-6)
    rows = [{"alert_id": i, "features": r["features"]} for i, r in enumerate(golden["rows"])]
    for got, want in zip(takeit_server._explain_group(bundle, rows), golden["rows"], strict=True):
        assert [f["name"] for f in got["top_positive"]] == want["top_positive"]
        assert [f["name"] for f in got["top_negative"]] == want["top_negative"]
```

  Run: `make test PYTHON=.venv/Scripts/python`. Expected: `test_there_is_at_least_one_fixture` and the version-rule test FAIL.
- [ ] **Step 6: Generate the fixtures.**
  - Create a scratch venv outside the repo and install `xgboost==3.2.0 scikit-learn==1.8.0 numpy pandas`. Run `write --out sidecar/tests/fixtures/takeit`: this writes the 3.2.0 fixture.
  - Run `write` again with the sidecar venv: this writes the 3.4.1 fixture.
  - Run `golden` on each with the sidecar venv.
  - Record the commands in the generator's docstring with placeholder paths (`<scratch>/xgb320/Scripts/python`), never a real home path.
- [ ] **Step 7: Run the tests.** Run `make review PYTHON=.venv/Scripts/python`. Expected: all pass.
  - Prove the guard bites: change one golden SHAP value by 1e-5 locally, run it and see it FAIL, then restore the file.
  - Then run `git status` and expect only the files listed above.
- [ ] **Step 8: Run the real-model test on Linux.** The golden values come from Windows, and CI runs Linux. With Docker Desktop running:

```bash
docker run --rm -v "<worktree>/sidecar:/sidecar" -w /sidecar python:3.12-slim sh -c "pip install -q -r requirements-dev.txt && python -m pytest -q tests/test_takeit_real_model.py"
```

  Expected: PASS. A failure means a platform difference above 1e-6. Report the measured maximum difference rather than widening the tolerance yourself. If Docker is not running, report that; the controller decides.
- [ ] **Step 9: Verify.** Run `npm run review` from PowerShell at `F:`. Expected: exit 0.
- [ ] **Step 10: Commit.**

```bash
git add sidecar/tests/fixtures/takeit/generate_fixture.py sidecar/tests/fixtures/takeit/xgb-3.2.0_classifier.json sidecar/tests/fixtures/takeit/xgb-3.2.0_golden.json sidecar/tests/fixtures/takeit/xgb-3.4.1_classifier.json sidecar/tests/fixtures/takeit/xgb-3.4.1_golden.json sidecar/tests/test_takeit_real_model.py sidecar/tests/test_takeit_schema_parity.py sidecar/tests/test_takeit_version_rule.py .github/workflows/ci.yml && git commit -m "test(sidecar): Guard xgboost and shap upgrades with fixture models written by 3.2.0 and 3.4.1, a schema check and the version rule"
```

**As built (2026-12-22):** the schema-parity and version-rule guards (Steps 1–2) moved to the Vitest test `api/__tests__/takeit-model-sync.test.ts`, which the local gate runs. Their pytest files and the `sidecar` CI filter paths of Step 3 are gone; the `app:` filter lists the guarded files instead. See `docs/superpowers/specs/2026-12-22-takeit-guards-in-local-gate.md`.

### Shipping Tasks 2–4 (controller steps, not an implementer task)

1. **Whole-branch review.** Review Tasks 2–4 together with `code-reviewer`, Strict tier, on Sonnet, re-reviewing each fix until `pass`.
2. **Production parity run.** It reads Neon, so run it 05:00–18:00 CT. It is a scratch script in the session scratchpad. It must not be committed.
   - It reads `DATABASE_URL` and `BLOB_READ_WRITE_TOKEN` from the main checkout's `.env.local` without printing them.
   - It queries Neon itself, in a psycopg2 session set `readonly=True`, SELECT only.
   - It loads `lottery` and `silentboom` at `v2026-05-16` through this branch's `takeit_bundles.load_bundle`, from production Blob.
   - For comparison, it downloads the same version's `takeit/{type}_joblib_v2026-05-16.joblib` from Blob into memory with `_list_blob` and `_fetch_blob`.
   - It compares the two on the 2,000 most recent v2026-05-16 rows per type.
   - Pass: SHAP max |diff| 0 and top-3 differences 0 for both types.
   - The same script counts the cron's backlog by version: rows with `takeit_top_features IS NULL` and `takeit_prob`, `takeit_features` and `takeit_model_version` all non-null, with the version cut at the first `+`, as `api/cron/takeit-fill-shap.ts` `sendableVersion` cuts it. Any version other than v2026-05-16 stops the ship until its Blob JSON is checked.
   - It reads `takeit/latest.json` from Blob and prints its keys and paths, not the URL. Both alert types should name a `v2026-05-16` classifier JSON. Extra keys such as `rolled_back_at` are fine.
3. **Owner read.** Send one message:
   - what the sidecar does today and will do, with one example;
   - what goes wrong if it is mistaken;
   - the parity result;
   - the diff of `sidecar/src/takeit_bundles.py`, `sidecar/src/takeit_server.py` and `sidecar/src/main.py`.

   Hold the branch until the owner says yes.
4. **Push.** On the owner's yes, between 15:00 and 18:00 CT (a later yes ships the next day):
   - rebase onto `origin/main`;
   - run `npm run review`;
   - push to `main`;
   - confirm the Railway deploy succeeded.
5. **Read the boot logs once, as with every sidecar push.**
   - Expected: `takeit bundle warmed: lottery@v2026-05-16` and `silentboom@v2026-05-16`, no sidecar Sentry event, and no XGBoost "serialized model" warning.
   - On a warm-up failure, redeploy the previous Railway deployment, then report.
6. **Known risk.** Task 4 runs the real-model test on Linux in Docker before the push, so CI should agree. If CI still fails on the 1e-6 tolerance, that is a test failure, not a production one, and the sidecar job does not hold the Vercel deploy (`deploy-gate` needs only `changes`, `app` and `e2e`). Widen the tolerance to the measured difference and record it. Regenerating on Windows would write the same values. Do not revert the loader for it.

### Task 5: Dependencies and the version rule (spec Phase 3)

Starts after Tasks 2–4 have been live through one market session with no `load_failed` Sentry event for the sidecar. Pushed in the window.

**Files:**
- Modify: `sidecar/requirements.in`, `sidecar/requirements.txt` (recompiled, never hand-edited)
- Modify: `ml/requirements.txt` (comments only)
- Modify: `.github/dependabot.yml`
- Modify: `sidecar/README.md` ("Dependencies")
- Modify: `ml/README.md` ("Dependencies")

**Interfaces:**
- Consumes: Task 4's fixture naming and `api/__tests__/takeit-model-sync.test.ts`.
- Produces: nothing later tasks use.

- [ ] **Step 1: Confirm nothing imports joblib or sklearn.** Run `git grep -nE "^\s*(import|from) (joblib|sklearn)" -- sidecar/src`. Expected: no hits.
- [ ] **Step 2: Edit `sidecar/requirements.in`.**
  - Delete the `joblib>=1.3.0` line, and the `scikit-learn==1.8.0` line with its comment.
  - `shap>=0.45.0` becomes `shap>=0.54.1`, with a comment: the version the 2026-12-21 parity was proven on.
  - The Phase 0 `xgboost==3.4.1` line and its comment become `xgboost>=3.4.1`. The new comment says:
    - the sidecar loads the classifier JSON, which XGBoost promises loads in the writer's version and later;
    - the floor is at least `ml/requirements.txt`'s pin, and `api/__tests__/takeit-model-sync.test.ts` enforces that;
    - `tests/test_takeit_real_model.py` fails a bump that changes a load or a SHAP value.
- [ ] **Step 3: Recompile** with the command in `sidecar/requirements.txt`'s header, without `--upgrade` or `-P`. Then run `git diff -U0 sidecar/requirements.txt | grep -E '^[-+][a-z0-9]'`. Expected: no output. No pin changes, only `# via` annotations.
- [ ] **Step 4: Edit `ml/requirements.txt` comments.**
  - The xgboost comment states the version rule: this pin writes every Take-It JSON; the sidecar's xgboost must never be older; moving it means raising the sidecar's floor and adding a fixture in the same commit; `api/__tests__/takeit-model-sync.test.ts` fails otherwise.
  - Add a comment above `scikit-learn==1.8.0`: the pin is for `ml/`'s own local joblibs, and the sidecar no longer depends on it.
- [ ] **Step 5: Edit `.github/dependabot.yml`.**
  - Delete the `/sidecar` ignores for `scikit-learn` and `xgboost`.
  - Reword the `/ml` ignore comments: xgboost per the version rule; scikit-learn for ml's local joblibs. Neither says the sidecar loads them.
- [ ] **Step 6: Edit the READMEs.**
  - In `ml/README.md` "Dependencies", replace the scikit-learn lockstep sentence (the one that points at `sidecar/requirements.in`) and the xgboost lockstep sentence with the version rule, in one or two sentences.
  - In `sidecar/README.md` "Dependencies", add: "Apply a Dependabot PR for this folder only after its CI on GitHub is green: a local gate on a venv that was not reinstalled tests the old versions."
- [ ] **Step 7: Verify.** Reinstall the sidecar venv from `requirements-dev.txt`, then:
  - run `make review PYTHON=.venv/Scripts/python`;
  - run `npm run review`.

  Expected: both pass.
- [ ] **Step 8: Commit.**

```bash
git add sidecar/requirements.in sidecar/requirements.txt ml/requirements.txt .github/dependabot.yml sidecar/README.md ml/README.md && git commit -m "build(sidecar): Float xgboost and shap above the proven versions, now that the models load from JSON"
```

### Task 6: The uploader stops writing joblibs (spec Phase 4)

Ships with or after Task 5, and only once Tasks 2–4 are live. It changes no running service.

**Files:**
- Modify: `scripts/upload_takeit_bundles.mjs`
- Modify: `docs/runbooks/takeit-rollback.md`

**Interfaces:**
- Consumes: nothing.
- Produces: nothing.

- [ ] **Step 1: Edit the uploader.** In `uploadBundle`, delete the joblib block: the trust-model comment, the `existsSync(joblibPath)` upload and the "joblib missing" warning. The JSON upload and the return value are unchanged. Drop `existsSync` from the imports only if nothing else uses it.
- [ ] **Step 2: Edit the runbook.** A sidecar rolled back past the JSON loader reports `unknown_version` for any version uploaded after this change, because that version has no joblib. The existing `_joblib_` files stay in Blob.
- [ ] **Step 3: Verify.**
  - `node --check scripts/upload_takeit_bundles.mjs` passes.
  - `npm run review` exits 0.
  - The script has no test harness (it is listed in `scripts/_lib/unchecked-writers-waivers.json`), and this change only deletes a branch.
- [ ] **Step 4: Commit.**

```bash
git add scripts/upload_takeit_bundles.mjs docs/runbooks/takeit-rollback.md && git commit -m "chore(takeit): Stop uploading the joblib now that the SHAP sidecar loads the classifier JSON"
```
