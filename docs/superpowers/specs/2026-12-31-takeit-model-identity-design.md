# Take-It: score only with the model that was asked for

Status: draft, 2026-12-31. Owner request, 2026-12-31 16:56 CT: "fix the two Take-It bugs together".

**Goal:** a live Take-It score never comes from the wrong model, a bad manifest entry doesn't stop the scoring, and a second export on one day reaches every instance.

## The two bugs

Both were found on 2026-12-29 by reading code. Neither has changed a score: they were counted in production on 2026-12-31.

### 1. The live loader never checks that it got the model it asked for

- `fetchBundleByPath` in `api/_lib/takeit-bundle-loader.ts` downloads the path the manifest gives and runs `assertBundleCompat`, which checks the structure. Nothing compares the file's `alert_type` or `version` with the alert type and path that were asked for.
- Example: the manifest's `lottery` entry holds the silentboom path. Lottery fires are scored with the silentboom model, and nothing reports it.
- Correcting the manifest may not help a warm instance. `refreshBundle` rebuilds the lottery path from the cached bundle's `version` (`pathnameForVersion`). When both files carry one version, as today's do (`v2026-05-16`), that path equals the corrected entry, so the wrong model stays cached.
- The sidecar doesn't catch this one for a row. It never reads a row's model from the manifest: `load_bundle(alert_type, version)` in `sidecar/src/takeit_bundles.py` builds the path from the row. In the example it loads the real lottery model and explains a score that another model gave. Only when it starts does it read the manifest, to load both models early (`current_versions`): there it logs the swapped path and loads neither until a row needs one.
- Two writers can create a bad manifest. `scripts/takeit-rollback.mjs` writes `PATH_OVERRIDE` without comparing it with `FEED`. `scripts/upload_takeit_bundles.mjs` takes the alert type from the file's name and never reads the one inside.

### 2. A second export on one day never reaches a warm instance

- `build_bundle` in `ml/src/takeit/export_model.py` names a version by date (`v2026-05-16`).
- The uploader writes the second file over the first (`allowOverwrite: true`).
- `refreshBundle` sees the path it already holds and keeps the first model. The sidecar caches by version too, so it keeps the first one as well.
- Rows scored before and after the second export carry one version string, so nobody can tell later which model scored them.
- Open question 2 of `2026-12-20-sidecar-shap-version-and-sentry-dedupe-design.md` left write-once uploads for the owner, because a second export on one day would need a new version string. Decision D2 below gives it one by itself.

## Production state (checked read-only on 2026-12-31)

- Blob holds one classifier JSON per alert type, both `v2026-05-16`. In each, `alert_type` and `version` match the path. The manifest names those two paths. So the new check passes on what is live.
- The `takeit-retrain` job is in the `ML Pipeline` workflow, which has been disabled since 2026-04-16. The next retrain is the first time either bug can matter.

## What a missing score costs

This is why D1 doesn't simply stop scoring.

- Both panels open at a 0.70 floor (`DEFAULT_TAKEIT_FLOOR` in `src/constants/takeit.ts`), and the feeds drop a NULL score below any floor. `api/silent-boom-feed.ts` drops the alert. `api/lottery-finder.ts` drops it unless another fire on the same contract cleared the floor (`chain_max_takeit`).
- `detect-silent-boom.ts` lowers a gated alert's stored tier unless its score is at least `TAKEIT_GATE_EXEMPT_MIN_PROB` (`effectiveTier`). With no score, the lower tier is stored.
- A Silent Boom score can't be filled in later: `scripts/backfill-takeit-scores.mjs` is Lottery only, and `scripts/backfill_takeit.py`, which took both, is disabled. A Lottery score can be, but only on a row that has the three macro columns in `STRICT_CLEAN_WHERE`.

## Decisions

### D1. A bad entry is refused, and the last good model scores instead (owner, 2026-12-31)

The owner made two choices on 2026-12-31: score with the last good model rather than write alerts without a score, and remember that model across restarts. Otherwise a night or a deploy would empty every instance's memory, and the next session would start without scores.

**The check.** `fetchBundleByPath` requires `bundle.alert_type === alertType` and `pathnameForVersion(alertType, bundle.version) === blobPath`. It compares them before `assertBundleCompat`, so a wrong model is reported as the wrong one even when it is also damaged. A file whose `alert_type` or `version` isn't a string is left to `assertBundleCompat`, which refuses it. A miss throws a new `BundleIdentityError`, defined in the loader. Its message names the path, the alert type asked for, and the alert type and version found. It is not retried.

**What each refresh does:**

| The refresh found                            | Scores with                                 | Reports                                                          |
| -------------------------------------------- | ------------------------------------------- | ---------------------------------------------------------------- |
| the entry's model, and it passes both checks | that model, which becomes the last good one | nothing                                                          |
| no answer from Blob (kind `transient`)       | the cached model, if any                    | as today: nothing when a cached model serves, else `transient`   |
| a bad entry                                  | the last good model, if there is one        | kind `error`, with `servedVersion` when a last good model serves |

"A bad entry" is every failure that the next run would hit too:

- the file is the wrong model (`BundleIdentityError`);
- the file is damaged (`BundleSchemaError`);
- anything `fetchFailureKind` already calls `error`: the path names no file, the manifest is missing or isn't JSON, Blob refuses the read;
- the manifest is JSON but not an object, such as `null`, which today throws a `TypeError` outside every fallback;
- the manifest has no entry for this alert type.

The owner was asked about the wrong model. The others get the same treatment because each has the same cost, and a typo in a hand edit or a damaged upload is likelier than a swapped feed. A damaged file is still never scored with, which is what `2026-05-28-takeit-reliability-hardening.md` (1.1) asked for.

**The last good model** is, in this order:

1. the bundle this instance has cached, whatever its age;
2. the bundle at the path recorded in Upstash, loaded through the same two checks. It is skipped when it is the path that just failed.

**The record.** Whenever the manifest names a model that passed both checks, the loader writes its path under `takeit:last-good:v1:<alertType>`, through `writeLastGood` in `api/_lib/last-good-cache.ts`. That is after a fresh download, and also after a refresh that kept the cached bundle because the path is the same. The second matters after a rollback: an instance that still holds the old model never downloads it again, and without the write the record would go on naming the model that was just withdrawn.

- The write isn't awaited, so it adds no time to a run. It never throws.
- It expires after 30 days. Every cold start and every 15-minute refresh writes it again, so a long weekend is well inside that. One key per alert type, so nothing piles up.
- The last write wins (R6), and it is one path, so a repeat changes nothing. Around a rollback, a slow write from an instance that still held the withdrawn model can land last. The next refresh of any instance on the current model corrects it. A model loaded from the record doesn't write it.
- `readLastGood` doesn't check what it returns, so the loader ignores a value that isn't a string. The two checks cover the rest.
- `last-good-cache.ts` uses the default Redis client, which can take about a minute to give up. So the loader reads through `untilDeadline`, and `untilDeadline` changes: it rejects at once when the signal has already aborted. Today it only listens for the abort, which is enough because nothing calls it later. The fallback would: `withRetry` can throw a bad-entry error after the deadline has passed (attempt 1 finds no file, attempt 2 hangs), and the read would then have no limit and could outlast the cron's 60 s. A read that misses the deadline counts as nothing recorded.
- With that, the record, the second download and everything before them stay inside `BUNDLE_LOAD_DEADLINE_MS` (10 s).

**In the loader's cache.** A bad entry leaves a cached bundle as it was, `fetchedAt` included. A bundle loaded from the record is cached as already expired (`fetchedAt: 0`). So an instance tries the manifest again on every run while the entry is bad: each run that gets an answer from Blob reports it, the last good model isn't downloaded twice, and the first run after the correction loads the right one.

**What `getBundle` tells its caller.** `BundleUnavailable` gets an optional `servedVersion`: the version `getBundle` returns in place of the entry's. With no last good model, a bad entry ends as it does today: null and a report of kind `error`, or a thrown `BundleSchemaError` for a damaged file.

**In `loadTakeitDetectContext`** (`api/_lib/takeit-detect.ts`). `TakeitPrefetchFailure` gets the same optional `servedVersion`. The helper calls `onPrefetchFailure` at most once:

| `getBundle` gave  | The prefetch | Returns                        | Reports                                       |
| ----------------- | ------------ | ------------------------------ | --------------------------------------------- |
| a last good model | worked       | the context, so the run scores | `error`, the loader's reason, `servedVersion` |
| a last good model | failed       | null                           | `error`, both reasons, no `servedVersion`     |
| nothing           | didn't run   | null                           | the loader's report, as today                 |

- The second row is why the helper holds the loader's report instead of passing the callback through. The crons keep only the last report, so a Neon timeout reported after it would turn the run from `error` to `partial`.
- A caller that passes no `onPrefetchFailure` gets null instead of a last good model, because it couldn't hear that the model isn't the manifest's. Those callers are `backfill-takeit-scores.mjs`, which then stops as it does today, and the dated replay scripts.

**In the two detect crons.** Kind `error` already makes the run `error`. Only the log line and the comments change: with `servedVersion` set, the line says the run scored with that version, instead of "takeit_prob left null".

**Sentry.** The loader sends one event for the bad entry, as today. It sends a second, a warning, when a recorded path exists but can't be loaded.

**What this costs, and accepts:**

- An instance that refreshed less than 15 minutes ago doesn't look at the manifest, so it scores with the last good model and reports `success` until its time runs out.
- If Blob stops answering while an entry is bad, an instance that holds a last good model scores with it and that run reports `success`, as it does for any stale model. Sentry still gets the loader's event, and the next run that gets an answer reports `error` again.
- For a short while after a retrain, an instance can hold an older good model than the record does. If the entry goes bad in that window, two versions score side by side. Each row names its own.
- "Last good" means the last one that passed both checks, not one that scores well. If someone edits the manifest by hand to leave a bad model and gets the entry wrong, the bad model goes on scoring. D4 makes the rollback script refuse that.
- With Upstash down as well, or nothing recorded, a cold instance has no scores, as today.
- A model doesn't record which lottery weights it was trained on. If a retrain moves the `takeit` weights pointer, an older lottery model from this fallback is fed the newer weights' score, as `make takeit-rollback` and a warm instance's stale model already are. No code moves that pointer today, so this can only matter at a retrain.
- A lottery run whose scan finds no ticks returns `skipped` before it looks at the report. It writes no rows, the loader's Sentry event is still sent, and the next run with ticks is marked.
- While the entry is bad, every run on an expired instance downloads the wrong file again (about 3.5 MB; lottery runs once a minute), sends the loader's Sentry event and a `cron-status-error` event, and turns the check-in red. A damaged file does the same today.

### D2. Every export gets its own version (settled by the owner's request)

- The default becomes the UTC time of the export, to the second: `v2026-12-31T224501Z` (`v%Y-%m-%dT%H%M%SZ`).
- It fits the pattern the cron and the sidecar accept (`[A-Za-z0-9._-]{1,64}`), and it sorts by time.
- Nothing parses the version as a date. Searched `takeit_model_version`, `takeitModelVersion`, `VERSION_PATTERN` and `bundle_versions_seen` in `src/`, `api/`, `ml/`, `sidecar/`, `scripts/` and `nightly/`.
- An explicit `version=` argument still wins; the fixture generators pass one.
- One training run gives its two models different versions. No reader pairs them.
- `trained_on_date` and the findings folder keep the machine's local date (`date.today()` in `train.py`). On an evening run in Central time, the version's date is one day ahead of both.

### D3. A versioned path is written once (settled by the owner's request)

The uploader:

1. reads and checks both files before it uploads anything: the `alert_type` inside equals the one in the file's name, and `version` matches the pattern;
2. for each path that already exists, compares the bytes: the same bytes count as uploaded, so a rerun after a partial failure works; different bytes stop the run with the path named;
3. uploads a new path with `allowOverwrite: false`, so Blob also refuses a file that appears in between;
4. reads the current manifest and prints each entry's old and new path. An upload replaces both entries, so it also undoes a rollback, and today nothing says so;
5. writes the manifest last, and only when both bundles are in place. The manifest stays overwritable.

What step 4 finds decides what it prints, and only one case stops the run:

| The manifest                                        | Old path printed                      | Then                                                            |
| --------------------------------------------------- | ------------------------------------- | --------------------------------------------------------------- |
| is missing                                          | "none" (a first upload)               | written                                                         |
| is there, but isn't JSON or lacks a path for a feed | "unreadable", or "none" for that feed | written, because this script is the only one that can repair it |
| can't be fetched (the Blob request fails)           | nothing                               | the run stops, manifest untouched; a rerun is safe              |

### D4. The rollback script checks its target

Before it prints or writes the new manifest, dry run included, it downloads `PATH_OVERRIDE` and applies D1's check: the file exists, is for `FEED`, and its version gives that path and matches the version pattern. A miss exits 1 and writes nothing. There is no override flag.

### D5. No loader change for bug 2

With D2 and D3, one path always means one set of bytes, so the "same path, skip the download" shortcut is right.

### D6. The two scripts check identity, not structure

They don't run `assertBundleCompat`, which lives in `api/`. A file with the right name and a broken structure can still be uploaded; the loader refuses it and D1's fallback applies.

## Not in this change

- `sidecar/`: its own check (`_check_document`) already compares both fields with the path it asked for. Leaving it alone avoids a redeploy.
- Renaming the live `v2026-05-16` files, or changing a stored `takeit_model_version`.
- Stopping an upload when the Brier gate warns (`research-integrity-safeguards-2026-12-22.md` covers it).
- A way to refill Silent Boom scores.
- Porting the two scripts to TypeScript. Both keep their waiver in `scripts/_lib/unchecked-writers-waivers.json`.
- The `vYYYY-MM-DD` examples in the `Makefile` comments. The live files still have that form, and an edit there would put the branch on the full gate for a comment.

## Phases

Each is one commit on `fix/takeit-model-identity`. They ship in one push.

### Phase 1: the loader and the helper (D1)

- Modify: `api/_lib/takeit-bundle-loader.ts`, `api/_lib/takeit-detect.ts`, `api/__tests__/takeit-bundle-loader.test.ts`, `api/__tests__/takeit-detect.test.ts`, `api/__tests__/takeit-detect-malformed-bundle.test.ts` (it runs the real loader, so it needs the new mock), and one comment in `api/_lib/takeit-bundle-schema.ts` that says what a `BundleSchemaError` leads to.
- The comments that state the old contract change with it: the loader header's "Failure modes", and the docs of `BundleUnavailable`, `getBundle`, `TakeitPrefetchFailure` and `loadTakeitDetectContext`.
- The tests mock `api/_lib/last-good-cache.ts` at its module boundary.
- Loader tests, each failing first:
  - refused with nothing cached and nothing recorded: null, one report of kind `error` with no `servedVersion`, one Sentry exception, one bundle download. Cases: the lottery entry names the silentboom path; the file at the lottery path says `alert_type: 'silentboom'`; the file at `…_v2.json` says version `v1`; a silentboom file with an unsupported `xgb_json_schema`;
  - refused with a good bundle cached and expired: the cached bundle, with its version in `servedVersion`, and the record isn't read. The next call tries again and reports again. When the entry is right again, the next call returns the right model with no report. Both files carry one version here, which is the case that sticks today;
  - refused with nothing cached and a good path recorded: the recorded bundle and one report with its version. The next call doesn't download it again, and still reports;
  - the same recorded fallback for each other bad entry: a damaged file, a path with no file, no entry for the alert type, a manifest that isn't JSON, a manifest that is `null`;
  - the recorded path is the one that failed: not downloaded again. The recorded file is itself wrong, damaged or missing: null, and a Sentry warning. The recorded value isn't a string: ignored;
  - the record's read hangs: `getBundle` still ends at its deadline. Also when the deadline has already passed: the first attempt finds no file, the retry hangs to the deadline, and the record's read hangs too;
  - a good download records its path, and so does a refresh that kept the cached bundle because the path is the same. A model loaded from the record, a refused file and a fresh cache hit record nothing;
  - Blob gives no answer and nothing is cached: `transient`, and the record isn't read.
- Loader tests that pass before and after: the silentboom entry with a silentboom file loads (no test loads that alert type today), and a damaged file with no last good model still throws `BundleSchemaError`.
- Helper tests, each failing first: the first two rows of the helper's table (in the second, the prefetch fails by timeout and the kind is still `error`), and no callback with a last good model: null.

### Phase 2: the two crons (D1)

- Modify: `api/cron/detect-lottery-fires.ts`, `api/cron/detect-silent-boom.ts`, `api/__tests__/detect-lottery-fires.test.ts`, `api/__tests__/detect-silent-boom.test.ts`.
- Tests, for each cron: the helper returns a context and reports `error` with `servedVersion`. The rows are written with a score and that version, the run is `error`, and the log line names the version and doesn't say "left null".
- The status comments in both crons gain the new case.

### Phase 3: the version (D2)

- Modify: `ml/src/takeit/export_model.py`, `ml/tests/test_takeit_export.py`.
- Tests: the default is the export's UTC time in the format above; it matches a copy of the sidecar's pattern in the test, with a comment naming `VERSION_PATTERN` in `sidecar/src/takeit_bundles.py`; two exports at different seconds of one day differ; an explicit version is kept. `test_export_bundle_version_defaults_to_today` is replaced.

### Phase 4: the uploader (D3)

- Create: `scripts/_lib/takeit-bundles.mjs`, `scripts/_lib/takeit-bundles.test.mjs`, `scripts/_lib/upload-takeit-bundles.test.mjs`.
- Modify: `scripts/upload_takeit_bundles.mjs`, the Take-It line of `scripts/README.md`.
- The module holds what both scripts share: the path rule, the version pattern, the identity check, and reading a blob by its exact path (absent, or its bytes, or an error). It imports `list` from `@vercel/blob` and Node built-ins, nothing else, so the retrain job, which runs `npm install @vercel/blob@3.0.1` for this step, needs no other package. It doesn't import `put`: `unchecked-writers.test.mjs` fails on a new `.mjs` that does, and the uploads stay in the two scripts that are already waived.
- The tests of a script import it with `@vercel/blob`, `fetch` and its input files mocked at the module boundary. So the scripts wait for their work with a top-level `await` and set `process.exitCode` instead of calling `process.exit`.
- The uploader's header stops recommending a hand edit of the manifest and names `make takeit-rollback`, which checks its target.
- Upload tests: both new; one already there with the same bytes; one there with different bytes (nothing written, manifest untouched); the wrong `alert_type` in a file (nothing uploaded); a bad version; a failed `put` (manifest untouched); a failed read of the existing file (stops, never "treat as absent"); the old and new paths are printed; a missing manifest prints "none" and is written; a manifest that isn't JSON prints "unreadable" and is replaced; a failed manifest request stops the run (manifest untouched).

### Phase 5: the rollback script (D4)

- Create: `scripts/_lib/takeit-rollback.test.mjs`.
- Modify: `scripts/takeit-rollback.mjs`, `docs/runbooks/takeit-rollback.md` (what the crons do while an entry is bad; the path form; the script now checks the target; an upload undoes a rollback; if a retrain moved the `takeit` weights pointer, move it back with the model; "Confirm propagation" says the detect crons log the version they score with, and they don't, so it points to `takeit_model_version` on new rows instead).
- Same environment variables, output and exit codes as today, plus the new refusal.
- Tests: a good flip; the other feed's path; a missing blob; a file whose version doesn't give its path; a dry run with a bad target exits 1; a dry run with a good one writes nothing; no arguments only prints.

## As built (2026-12-31)

- Phase 1 also changed the header comment of `api/_lib/last-good-cache.ts`, which named one caller of `readLastGood`. `fetchFailureKind` returns `error` for a refused file before it reaches the Blob `instanceof` checks.
- Phase 3 also changed the path comment in the loader's header.
- The uploader's missing-token message now starts with `upload failed:`, as its other failures do.
- The detect crons' `takeitPrefetchFailures` count is 1 for a run that scored with a last good model.
- A last small commit: a model loaded from the record never replaces one that another run cached meanwhile, and the crons' log line says "scoring with" because it is written before anything is scored.

## Data dependencies

One new Upstash key per alert type, `takeit:last-good:v1:<alertType>`, in the store the crons already use. No migration, no new environment variable, no new package.

## Rollout

- Owner read before the push: `api/_lib/takeit-bundle-loader.ts`, `api/_lib/takeit-detect.ts` and `ml/src/takeit/export_model.py` are on the owner-read list.
- The push deploys Vercel only. No file here is on a Railway watch path.
- After the deploy, on the next trading morning: `detect-lottery-fires` and `detect-silent-boom` report `success`, and new rows in both tables have a `takeit_prob` with version `v2026-05-16`.
- Undo: revert the push. No stored row changes, the Upstash keys expire by themselves, and the old loader reads new-style versions too.

## Open questions

None. At the owner read, D1's list of bad entries is the part to look at: it covers more than the wrong model the owner was asked about.
