# Take-It model guards in the local gate

**Goal:** an edit that breaks the Take-It schema or version rule fails `npm run review` locally, not only CI. The two drift guards become Vitest tests the gate already knows how to run.

**Status:** reviewed 2026-12-22. Owner ask, same day: "fix the local gate gap too".

## The gap

The JSON-model work (`2026-12-21-takeit-sidecar-json-model-design.md`, Task 4) added two cross-file guards as sidecar pytest files:

- `sidecar/tests/test_takeit_schema_parity.py` checks that three files list the same supported classifier-JSON schemas:
  - `SUPPORTED_XGB_JSON_SCHEMAS` in `api/_lib/takeit-score.ts`;
  - `SUPPORTED_XGB_JSON_SCHEMA` in `ml/src/takeit/export_model.py`;
  - `SUPPORTED_XGB_JSON_SCHEMAS` in `sidecar/src/takeit_bundles.py`.
- `sidecar/tests/test_takeit_version_rule.py` checks two things:
  - the `xgboost==` pin in `ml/requirements.txt` is not newer than the sidecar's installed xgboost;
  - `sidecar/tests/fixtures/takeit/xgb-<pin>_classifier.json` exists.

The local gate runs no pytest. That was an owner decision in `2026-12-04-gate-tiers-design.md` ("The local gate doesn't run them, as today"), and every `ml/**` and `sidecar/**` path is in the seal-only `python` area (`AREA_PATTERNS.python` in `scripts/_lib/gate-plan.mjs`). So editing `ml/src/takeit/export_model.py` or `ml/requirements.txt` into disagreement passes `npm run review`, and only CI's sidecar job catches it after the push.

An edit to `api/_lib/takeit-score.ts` is not affected. It is an `app` path, and an `app` path makes the plan full (`buildPlan`), so every Vitest file runs.

## Approach

The gate tiers already handle a non-JS file that a test reads. The file goes in the `guarded` area, a `RULES` row names the Vitest file that reads it, and the gate runs that test when the file changes. Twelve `RULES` rows work this way today, e.g. `ml/src/options_features/calendar.py` → `api/__tests__/fomc-schedule.test.ts`.

So the two guards move to one Vitest file, and their inputs join `guarded`.

**Rejected: run pytest in the local gate.**

- It reverses the gate-tiers owner decision.
- It would need a working sidecar venv in every worktree, and most have none: this worktree needed one built by hand.

**Rejected: keep the pytest copies beside the new test.**

- Two copies of one rule drift apart.
- The JS test runs in CI anyway. CI's app jobs run on every push to `main` (gate-tiers Design 5). On a pull request they run when a file in the `app:` paths filter changes, and step 2 adds the five guarded files there.

**Consequence, accepted:** the guards move from CI's sidecar job, which doesn't hold the Vercel deploy, into App Tests, which do (`deploy-gate` needs `changes`, `app` and `e2e`). After the change, a drift edit to `sidecar/` or `ml/` alone fails the Deploy Gate of every later push until it's fixed. The other guarded rules already behave this way, and a Vercel scorer that disagrees with the sidecar about schemas is worth holding a deploy for. The real-model test stays in the sidecar job, so the JSON-model plan's "Known risk" note about it still holds.

## Design

1. **New test `api/__tests__/takeit-model-sync.test.ts`** (app Vitest). It reads each file as text from the repo root, as `fomc-schedule.test.ts` does.
   - **Schema parity.** Every pattern is anchored at a line start (`m` flag), so a comment that mentions the name can't be parsed in place of the assignment:
     - Parse the TS set with `^(?:export\s+)?const\s+SUPPORTED_XGB_JSON_SCHEMAS\b[^=]*=\s*new Set\(\[([^\]]*)\]\)`.
     - Parse the sidecar set with `^SUPPORTED_XGB_JSON_SCHEMAS\b[^=]*=\s*frozenset\(\s*\{([^}]*)\}\s*\)`. The `\s*` admits the multi-line shape `ruff format` writes for a set with a trailing comma.
     - Pull the values out of a set's body with a quoted-string pattern (single or double quotes), so a trailing comma or a line break inside is fine.
     - Parse the ml value with `^SUPPORTED_XGB_JSON_SCHEMA\s*=\s*"([^"]+)"`.
     - The TS set equals the sidecar set, and the ml value is in it. A failure names both sets.
     - A pattern that matches nothing fails, naming the file.
   - **Version rule:**
     - Read the pin from `^xgboost==(\S+)` in `ml/requirements.txt`, and the sidecar's version from the same pattern in `sidecar/requirements.txt`, its compiled lock. The Dockerfile installs that file, and CI installs it through `requirements-dev.txt`'s `-r requirements.txt`, so the lock is the installed version.
     - Assert pin ≤ lock. Compare dot-separated integers, padding the shorter with zeros, so `3.4` equals `3.4.0`, as PEP 440 has it.
     - A version that isn't `^\d+(\.\d+)*$` fails the test by name, rather than being compared wrong.
     - Assert `sidecar/tests/fixtures/takeit/xgb-<pin>_classifier.json` exists.
     - Keep the pytest file's failure messages: "raise the sidecar first", "write one with generate_fixture.py before ml/ pins …".
   - **Self-tests**, on made-up text, so each rule is seen to fire:
     - each parser fails naming its file on input with no match;
     - a comment line mentioning `SUPPORTED_XGB_JSON_SCHEMAS = frozenset({"2.0"})` above the real line is not what's parsed;
     - a two-value set parses in both languages, as does the multi-line `ruff format` shape;
     - a TS set that differs from the sidecar set fails;
     - the version compare orders `3.10.0` above `3.9.9`, and `3.4` equal to `3.4.0`;
     - a pre-release such as `3.5.0rc1` is refused;
     - pin > lock fails with "raise the sidecar first";
     - a missing `xgb-<pin>_classifier.json` fails with the generate_fixture message.

     The checks are plain functions in the test file. They take each file's text and the fixture folder's file names, so the self-tests call them directly on made-up input. No seam exists for tests (R3).
2. **`scripts/_lib/gate-plan.mjs`:** add to `AREA_PATTERNS.guarded`, each with a `RULES` row naming the new test and a `why`:
   - `ml/src/takeit/export_model.py`
   - `ml/requirements.txt`
   - `sidecar/src/takeit_bundles.py`
   - `sidecar/requirements.txt`
   - `sidecar/tests/fixtures/takeit/xgb-*_classifier.json`. This is the only fixture name the test reads, so `generate_fixture.py` and the `_golden.json` files stay seal-only.

   `guarded` comes before `python` in `AREAS`, so these paths stop being seal-only. The existing guarded-area tests in `gate-plan.test.mjs` then require a row per pattern, an existing test file, and a sealed area. In `gate-plan.test.mjs`:
   - move the `classifyPath` row `['sidecar/requirements.txt', 'python']` to the guarded rows, and use `sidecar/requirements.in` as the python example in its place;
   - add guarded rows for `sidecar/tests/fixtures/takeit/xgb-3.4.1_classifier.json`, and python rows for `sidecar/tests/fixtures/takeit/xgb-3.4.1_golden.json` and `sidecar/tests/fixtures/takeit/generate_fixture.py`;
   - add a `buildPlan` case: a change to only `ml/requirements.txt` gives a plan that is not full, with `extraTests` = the new test and `vitest` = `['vitest']`.

   In `.github/workflows/ci.yml`, add the five paths to the `app:` filter, under the existing guarded-files comment, with a comment naming the new test. Without them, a pull request touching only these files would run neither guard. (`api/_lib/takeit-score.ts` is already covered there by `api/**`.)
3. **Delete the pytest copies and what only they used:**
   - delete `sidecar/tests/test_takeit_schema_parity.py` and `sidecar/tests/test_takeit_version_rule.py`;
   - drop `packaging>=26.4` and its comment from `sidecar/requirements-dev.txt`, since nothing else in `sidecar/` imports it;
   - drop the three paths, and their comments, that Task 4 added to the `sidecar:` filter in `.github/workflows/ci.yml`, since no sidecar test reads them now;
   - point the comment above `SUPPORTED_XGB_JSON_SCHEMAS` in `sidecar/src/takeit_bundles.py` at the new test (comment only).

   `test_takeit_real_model.py` and its fixtures stay: they need real xgboost and shap, which only pytest has.
4. **Docs.** Task 5 of the JSON-model plan is not built yet, so its instructions change, not just its status:
   - `docs/superpowers/plans/2026-12-21-takeit-sidecar-json-model.md`:
     - Task 5's Consumes line and its Steps 2 and 4 name `api/__tests__/takeit-model-sync.test.ts` in place of `test_takeit_version_rule.py`;
     - Task 4 gets an "As built" note saying where both guards moved.
   - `docs/superpowers/specs/2026-12-21-takeit-sidecar-json-model-design.md`: name the new test where it says `test_takeit_version_rule.py` enforces the rule (Phase 2 step 7, the Phase 3 bullet and the summary). Its Phase 2 file list gets an "As built" note.

## Phases

Two commits, in this order, so the guards are never missing:

- **A: add the guard.** It creates the test and modifies `gate-plan.mjs`, `gate-plan.test.mjs` and `ci.yml` (the `app:` filter additions). That's 4 files. Until B lands, both copies run, which is harmless. None of these files is a sidecar or nightly watch path, so A can push at any hour.
- **B: remove the pytest copies.** It deletes the 2 pytest files and modifies `requirements-dev.txt`, `takeit_bundles.py` (comment) and `ci.yml` (the `sidecar:` filter removals). That's 5 files, plus the doc edits from step 4. B touches `sidecar/**`, the sidecar's Railway watch path (`sidecar/README.md`, "Deployment"), so it redeploys the sidecar. Push it after 15:00 CT and before 18:00 CT.

## Constants

| name | value | why |
| --- | --- | --- |
| supported schemas | `{"2.1"}` | unchanged, today's value in all three files |
| version form | `^\d+(\.\d+)*$` | refuses a pre-release instead of misordering it |
| new test | `api/__tests__/takeit-model-sync.test.ts` | app Vitest, beside `takeit-score.parity.test.ts` |

## Review tier

Full, for each commit. Commit A changes gate tooling (`scripts/_lib/gate-plan.mjs` is `global`), so its gate runs in full. It is not an owner read: the `takeit_bundles.py` edit is a comment, and no trade math changes.

## Open questions (default picks)

1. **Should `sidecar/src/takeit_bundles.py` be guarded?** Every edit to it would then need a gate run before commit. Default: yes. That's the price of catching a schema-set edit there, and the file holds the sidecar's half of the rule. The other guarded files (`ml/src/utils/__init__.py`, `nightly/src/main.py`) are equally central.
2. **Does a pull request that edits only a guarded Take-It file run the guard?** Yes, once step 2 adds the five paths to CI's `app:` filter. Without them it wouldn't: the app jobs start on a PR only when a file in that filter changes. Today no xgboost PR is expected. `.github/dependabot.yml` ignores xgboost for both `/sidecar` (until JSON-model Task 5) and `/ml`, and this repo applies Dependabot bumps on `main` rather than merging the PRs. The filter is there for whatever PR comes next.

## As reviewed

The spec review (2026-12-22) changed:

- the CI `app:` filter additions (step 2) and open question 2;
- Task 5's instructions and the JSON-model spec's Phase 3 text (step 4);
- the moved `gate-plan.test.mjs` row;
- the self-tests that show each rule fire;
- the zero-padded compare;
- the anchored patterns;
- the narrower fixture pattern;
- the deploy-gate consequence;
- the push window;
- the split into commits A and B.
