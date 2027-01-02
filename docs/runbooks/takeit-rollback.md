# TAKE-IT bundle rollback

When a freshly-promoted TAKE-IT bundle is producing bad scores in production,
roll back by pointing the loader's manifest at a prior bundle path.

## Read the current active manifest

```bash
make takeit-rollback
```

Prints the current `takeit/latest.json` contents (lottery + silentboom paths).

## What the crons do while an entry is bad

An entry is bad when any later run would fail on it too: its file is not the
model its feed and path say, or is damaged; its path names no file; the manifest
is missing, is not a JSON object or has no entry for the feed; or Blob refuses
the read. A Blob that doesn't answer is not a bad entry.

While it is bad:

- the loader scores with the last good model: the one the instance has cached,
  else the one at the path recorded in Upstash
  (`takeit:last-good:v1:lottery` or `takeit:last-good:v1:silentboom`);
- a detect cron run that has ticks reports `error` and its check-in goes red (a
  run with no ticks reports `skipped`). Sentry gets an event, and the log line
  `bad Take-It manifest entry; scoring with last good model <version>` names the
  version;
- with no last good model, such a run still reports `error`, and its rows get a
  NULL `takeit_prob`.

An instance that read the manifest less than 15 minutes ago doesn't look again
yet, so it goes on scoring and reporting `success` until that time is up. Once
the entry is fixed, the next run that reads the manifest uses it.

The rollback script below can replace a wrong or missing entry, but it stops on
a manifest that is missing or isn't JSON. Only the uploader rewrites the
manifest then. From Blob, download the file each feed should be scoring with,
save the two as `ml/data/takeit/lottery_classifier.json` and
`ml/data/takeit/silentboom_classifier.json`, and run:

```bash
set -a && source .env.local && set +a && node scripts/upload_takeit_bundles.mjs
```

It points both feeds at those two files.

## Find a prior bundle path

`scripts/upload_takeit_bundles.mjs` uploads each bundle's JSON to
`takeit/lottery_classifier_{version}.json` and
`takeit/silentboom_classifier_{version}.json`. The version is the UTC time of
the export, `vYYYY-MM-DDTHHMMSSZ` (`ml/src/takeit/export_model.py`); older files
carry the date only, `vYYYY-MM-DD`. A path is written once: an upload never
changes a file that is already there. The manifest points at these JSON paths,
and the SHAP sidecar loads the same files. The
`takeit/{feed}_joblib_*.joblib` files beside them stay in Blob only for a
sidecar rolled back past the change that moved it to the JSON; they are not what
you roll back to. The uploader no longer writes a joblib, so a version uploaded
since it stopped has none. A sidecar rolled back past the JSON loader reports
`unknown_version` for those versions, and their SHAP flags stay empty.
List prior blobs in the Vercel Blob console at the project's Blob store, or
via the Vercel CLI:

```bash
vercel blob list --prefix takeit/lottery_classifier_
vercel blob list --prefix takeit/silentboom_classifier_
```

## Flip the pointer

```bash
make takeit-rollback FEED=lottery PATH_OVERRIDE=takeit/lottery_classifier_<version>.json
make takeit-rollback FEED=silentboom PATH_OVERRIDE=takeit/silentboom_classifier_<version>.json
```

Dry-run first (`DRY_RUN=1`) to verify the JSON you're about to write.

Before it prints or writes the new manifest, a dry run included, the script
downloads `PATH_OVERRIDE` and refuses it unless:

- a file is there;
- its `alert_type` is `FEED`;
- its `version` gives that path, and is 1 to 64 characters from
  `A-Za-z0-9._-`.

A refusal exits 1 and writes nothing, and there is no override.

The script doesn't check the model's structure; the loader does. If the target
is damaged, the loader scores with the last good model, and after a flip that is
normally the model you are rolling back (the cached one, or the recorded one),
so the bad scores go on. The crons report `error`, and the log line above names
the version still scoring. Pick another target.

Lottery only: a model doesn't record which formula made its `score` input. That
input is `computeLotteryScore` (`api/_lib/lottery-score-weights.ts`, and its
copy in `ml/src/takeit/build_training_set.py`), not a version in the weights
store, so moving a weights pointer changes nothing a model is fed. If the retrain
you're undoing changed that formula, revert the code along with the model, or the
older model is fed the newer formula's score.

The SHAP sidecar needs no flip of its own. It explains each row with the model
of the version that row names, loaded from
`takeit/{feed}_classifier_{version}.json` (the same file the TS scorer reads),
and never uses the manifest to choose a row's model (at boot it reads the
manifest only to load and check the versions it names). If that file is gone,
the earlier version's rows come back `unknown_version` and their SHAP flags stay
empty until it is uploaded again.

The code has a rollback order too: once the sidecar requires each row's
`version`, never roll Vercel back past the `takeit-fill-shap` change that sends
it (an Instant Rollback to the older cron) without rolling the sidecar back
first, or every tick's request is a 400 and every tick reports `error`.

## An upload undoes a rollback

The uploader, which the ML workflow's `takeit-retrain` job runs, replaces both
manifest entries. The next upload therefore points a rolled-back feed at the new
export. It prints each entry's old and new path.

## Confirm propagation

The bundle loader reads the manifest again 15 minutes after its last look, so
wait that long (or restart a warm Vercel container). The detect crons don't log
the version they score with on a good run. Check `takeit_model_version` instead,
on rows written 15 minutes or more after the flip (earlier ones can still carry
the old version): `lottery_finder_fires` for the lottery feed,
`silent_boom_alerts` for silentboom.

## Audit trail

The script writes `rolled_back_at` (UTC ISO timestamp) into the manifest.
Nothing reads it, and the next upload drops it.
