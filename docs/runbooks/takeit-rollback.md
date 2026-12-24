# TAKE-IT bundle rollback

When a freshly-promoted TAKE-IT bundle is producing bad scores in production,
roll back by pointing the loader's manifest at a prior bundle path.

## Read the current active manifest

```bash
make takeit-rollback
```

Prints the current `takeit/latest.json` contents (lottery + silentboom paths).

## Find a prior bundle path

`scripts/upload_takeit_bundles.mjs` uploads each bundle's JSON to
`takeit/lottery_classifier_vYYYY-MM-DD.json` and
`takeit/silentboom_classifier_vYYYY-MM-DD.json` (the version comes from
`ml/src/takeit/export_model.py`). The manifest points at these JSON paths, and
the SHAP sidecar loads the same files. The `takeit/{feed}_joblib_*.joblib` files
beside them stay in Blob only for a sidecar rolled back past the change that
moved it to the JSON; they are not what you roll back to. The uploader no longer
writes a joblib, so a version uploaded after that change has none. A sidecar
rolled back past the JSON loader reports `unknown_version` for those versions,
and their SHAP flags stay empty.
List prior blobs in the Vercel Blob console at the project's Blob store, or
via the Vercel CLI:

```bash
vercel blob list --prefix takeit/lottery_classifier_
vercel blob list --prefix takeit/silentboom_classifier_
```

## Flip the pointer

The script writes `PATH_OVERRIDE` into the manifest without checking that the
blob exists, so copy a path from the list above.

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

```bash
make takeit-rollback FEED=lottery PATH_OVERRIDE=takeit/lottery_classifier_vYYYY-MM-DD.json
make takeit-rollback FEED=silentboom PATH_OVERRIDE=takeit/silentboom_classifier_vYYYY-MM-DD.json
```

Dry-run first (`DRY_RUN=1`) to verify the JSON you're about to write.

## Confirm propagation

The bundle loader caches the manifest with a 15-minute TTL. Wait up to
15 minutes (or restart a warm Vercel container) for the next cron tick to
pick up the new pointer. The detect crons log the bundle version they're
scoring against; check Vercel Function logs for the next `detect-lottery-fires`
or `detect-silent-boom` invocation to confirm the rollback landed:

```bash
vercel logs --app strike-calculator --filter function=/api/cron/detect-lottery-fires
```

(swap `detect-lottery-fires` for `detect-silent-boom` when rolling back the
silentboom feed.)

## Audit trail

The script writes `rolled_back_at` (UTC ISO timestamp) into the manifest.
Future loads carry that field in memory; it's not surfaced anywhere else
yet. Once the Phase 2 `audit-takeit-health` cron ships, `rolled_back_at`
will land in the `takeit_health_daily` table for historical visibility.
