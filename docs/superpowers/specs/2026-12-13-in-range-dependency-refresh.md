# In-range dependency refresh (2026-12-13)

**Goal:** move every npm direct dependency to its newest version inside its declared range, and land the open Python Dependabot PRs, except the items held below, with no change in app behavior.

**Source:** the read-only audit of 2026-12-13 (npm: `audit-ci`, `npm audit`, `npm outdated`; Python: `pip-audit` against each lock and the ml venv, `uv pip compile --upgrade` into scratch). On 2026-12-13 the owner approved the in-range work, which is Phases 1–3 here. Majors and the decision items are out of scope (last section).

**Python transitives stay where the locks have them.** The audit's upgraded locks would also move fonttools (nightly), nvidia-nccl-cu13 (sidecar) and idna (uw-stream, nightly), all old enough for the cooldown. They are left to Dependabot, which bumps direct dependencies and lets their transitives follow.

## How the work runs

- One worktree off `origin/main`: `.worktrees/deps-refresh`. Other sessions commit to `main` while this runs, so rebase onto `origin/main` before each push.
- One implementer at a time (`implementer` agent). The main session reviews and pushes after each phase or group.
- The gate is `npm run review`. For a Python-only change it runs no check and only writes the seal. In `scripts/_lib/gate-plan.mjs`, the `python` area of `AREA_PATTERNS` is not one of the `SEALED_AREAS`, so the gate reports `nothing to check`. The pre-commit hook doesn't require a seal for docs or Python paths. With no pytest suite run, Phase 1 gets its evidence another way (below).
- **Cooldown:** a direct target must be at least 7 days old on the day it is installed, matching the 7-day cooldown in `.github/dependabot.yml`. Why: a malicious or broken release is usually pulled within days. If the newest in-range version is younger, take the newest one that is old enough. Transitive versions are whatever the resolver picks. One exception: a version that fixes a listed advisory may be younger than 7 days.
- **Owner-read files:** if fallout from a bump (type, lint or format errors) forces an edit to a file under CLAUDE.md "Owner reads" (login and tokens, migrations, trade math), that group gets Strict review and the owner-read stop. The alternative is to drop the package from the group and report it.

## Phase 1: Python Dependabot PRs (five commits)

| PR | Files | Change |
| --- | --- | --- |
| #330 | `sidecar/requirements.in`, `sidecar/requirements.txt` | pandas 3.1.1 → 3.1.2, pydantic-settings 2.16.3 → 2.16.4; raises the floors for pandas (`>=2.1.0` → `>=3.1.2`) and pydantic-settings |
| #331 | `uw-stream/requirements.in`, `uw-stream/requirements.txt` | pydantic-settings 2.16.3 → 2.16.4, with its floor |
| #332 | `nightly/requirements.in`, `nightly/requirements.txt` | boto3 1.44.12 → 1.44.19, botocore 1.44.18 → 1.44.23, pydantic-settings → 2.16.4; raises the floors for boto3 and pydantic-settings |
| #326 | `nightly/requirements-dev.txt` | pytest-cov floor `>=6` → `>=7.1.0` |
| #334, #296, #297 | `ml/requirements.txt` | hypothesis floor → `>=6.170.29`; shap floor `>=0.45` → `>=0.54.1`; charset-normalizer `==3.4.7` → `==3.5.3`. One commit, because all three edit the same file |

One extra change, in #331's commit: #332 raises nightly's boto3 floor to `>=1.44.19`. That makes the comment on uw-stream's `boto3>=1.44.12,<2` line ("same floor as nightly") false. Raise uw-stream's floor to `>=1.44.19` as well. uw-stream's lock already has 1.44.22, so the lock doesn't change.

Method:

1. Apply each PR's diff onto the worktree (`git diff <merge-base>..origin/<branch> -- <files> | git apply --3way`), not a file checkout, so changes made on `main` since the branch was cut survive.
2. Evidence the change is right, since the gate runs no pytest:
   - **Per-PR diff:** the change applied for each PR has the same lines as that PR's own diff. A difference is allowed only where `main` changed the file after the branch was cut (explain it) or for the uw-stream floor above.
   - **Lock:** in the worktree, from the service folder, re-run the lock's header command in place (`uv pip compile --universal --python-version 3.12 requirements.in -o requirements.txt`). Then `git diff --exit-code -- requirements.txt` must show nothing beyond the PR's change. uv reads the existing lock as its preferences, so a lock that matches its `requirements.in` reproduces itself. Don't compile to a scratch path: uv writes the `-o` path into the header, so the files would never match.
   - **CI:** the PR's own Quality Gate for that service is green (`gh pr checks <n>`). If it isn't, stop.
3. Run `npm run review` once on the combined tree (for these paths it reports `nothing to check`), then commit the five subsets by path. Dependabot closes each PR by itself once `main` carries the change.

**Push:**

- **Today, Sunday:** push between 15:00 and 17:00 CT. The market is closed all day, so the `uw-stream/` and `sidecar/` rule allows any time before 17:00, when futures reopen and uw-stream starts writing futures bars (a redeploy drops its websocket for a few seconds). The branch also changes `nightly/requirements.txt`, a nightly watch path, and CLAUDE.md asks for nightly pushes after 15:00 CT.
- **If Phase 1 isn't ready by 17:00 CT:** push Monday between 16:00 and 17:00 CT, during the futures halt. That is after the 15:00 CT close and outside nightly's 07:15–12:30 UTC run.

After the push:

- Each Railway build installs exactly its lock and `pip check` passes.
- Sidecar `/health` returns 200.
- uw-stream's lease handover completes in the logs.
- CI is green on `main`.

**Not taken** (each under 7 days old; Dependabot's next weekly pass brings them):

- sentry-sdk 2.78.0 in all three services.
- uw-stream's boto3 and botocore 1.44.23.
- nightly's boto3 1.44.23.

botocore 1.44.23 does reach nightly, as the transitive that #332's boto3 1.44.19 resolves to. The transitive rule above accepts it.

## Phase 2: refresh the local ml venv (no commit)

This runs after Phase 1 is pushed and the main folder has fast-forwarded, so the venv matches the `ml/requirements.txt` that includes #334, #296 and #297. The audit found `ml/.venv` behind that file:

- matplotlib 3.10.8, where the file pins `==3.11.2`
- sqlalchemy 2.1.1, where it asks for `>=2.1.8`
- anthropic 1.11.0, where it asks for `>=2.8.0`
- soupsieve 2.10, with three advisories, fixed in 3.0.2 and 4.0.0. It is an unpinned transitive of beautifulsoup4.

1. **Precondition:** no test or script is running from `ml/.venv`. The VS Code Python language servers (autopep8, black, pylint, isort) also run on that interpreter. They don't import the packages being replaced, so they can keep running.
2. **Install,** applying the cooldown with pip's `--uploaded-prior-to <run date minus 7 days>`:
   - `ml/.venv/Scripts/python.exe -m pip install --uploaded-prior-to <date> -r ml/requirements.txt`
   - then `-m pip install --uploaded-prior-to <date> -U soupsieve`. pip's default upgrade strategy leaves a satisfied transitive alone, which is why soupsieve needs its own command.
   - If the newest soupsieve that is old enough is below 4.0.0, install the oldest 4.x instead. It fixes a listed advisory, which is the cooldown's exception.
3. **Check:**
   - `pip check` is clean.
   - `uvx pip-audit --path ml/.venv/Lib/site-packages` reports nothing.
   - Every entry in `ml/requirements.txt` is satisfied.

Out of scope here: the venv runs Python 3.14.8 while ml CI runs 3.13.

## Phase 3: npm in-range bumps (one commit per group)

**Target per package:** the newest version inside its current `package.json` range that is at least 7 days old on the day the group runs (`npm view <pkg> time --json`). The `wanted` column of `npm outdated` on 12-13 is the ceiling. On 12-13 the cooldown put several targets below `wanted`. For example, `@anthropic-ai/sdk` would go to 1.17.0, not 1.20.0, and tsx would stay at its installed 4.23.15. A package whose target equals its installed version is skipped.

| Group | Packages | Extra checks |
| --- | --- | --- |
| 3a Data clients | `@neondatabase/serverless`, `@upstash/redis`, `@aws-sdk/client-s3`, `@vercel/blob`, `@dsnp/parquetjs` (#310) | Read the changelogs for neon, Upstash and blob from the installed version to the target, and list anything that touches our calls. `npm ls undici` still shows the override under `@vercel/blob`. `api/__tests__/gexbot-parquet-deps.test.ts` passes: thrift's uuid must stay at 11 or below, because parquetjs 1.9.4 brings thrift 0.24.0, which asks for `uuid ^14`. Post-deploy smoke test (below) |
| 3b AI SDKs | `@anthropic-ai/sdk`, `openai` | Read both changelogs from the installed version to the target, and list anything that touches our calls |
| 3c Observability | `pino` (#315), `@axiomhq/js` (within 1.x), `@sentry/node` and `@sentry/react` (within 10.x) | `npm ls @opentelemetry/instrumentation-http`: does the pinned override start matching again? `@sentry/vite-plugin` stays at 5.3.0 |
| 3d Vercel client libs | `@vercel/speed-insights`, `@vercel/toolbar`, `botid` | `npm ls @tinyhttp/send` still shows the override under `@vercel/toolbar`. `botid-protect-sync.test.ts` passes. Post-deploy smoke test (below) |
| 3e React | `react`, `react-dom`, `@types/react`, `@types/react-dom` (#313; its CI failed in the Review step on 12-03, the log has expired, and the PR bumped react without react-dom) | `npm run test:e2e` |
| 3f Browser libs and build | `lightweight-charts`, `vite` (within 7.x), `rollup-plugin-visualizer` | `npm run test:e2e`; esbuild install-script pins (below) |
| 3g Test and dev tools | `@testing-library/react`, `@testing-library/user-event`, `@playwright/test` (then `npx playwright install`), `@axe-core/playwright`, `@electric-sql/pglite` (within 0.5.x), `tsx`, `audit-ci`, `@types/node` (within 25.x) | `npm run test:e2e` |
| 3h Lint leaves | `eslint-config-prettier`, `eslint-plugin-react-refresh` (within 0.5.x), `globals` | A lint error from a rule or globals change is fixed in the same commit, or that package is dropped from the group and reported |
| 3i Prettier output (#323) | `prettier`, `prettier-plugin-tailwindcss` (within 0.8.x), `tailwindcss`, `@tailwindcss/vite` | Runs last. Rebase onto `origin/main` immediately before, so the reformat covers current files. `npm run format` rewrites files across the repo: stage every rewritten file in the same commit (dependency-upgrade skill, step 4). This commit may exceed 5 files (owner choice 2026-12-05). `npm run test:e2e`, because a Tailwind change can move colors under the axe contrast specs |

Every group:

- **Install** with `npm install <pkg>@<version>` (`-D` for dev deps), so `package.json` and `package-lock.json` move together. No `--force`, `--legacy-peer-deps` or `npm audit fix`.
- **Install-script pins:**
  - If a bump moves the installed version of `esbuild`, `@sentry/cli` or `unrs-resolver`, read that version's install script, run `npm install-scripts approve <pkg>`, then `npm install-scripts prune`.
  - `NPM_CONFIG_USERCONFIG=<empty file> npm install-scripts ls` must print "No packages with unreviewed install scripts."
  - The `allowScripts` change goes in the group's commit.
- **Audit:** `node node_modules/audit-ci/dist/bin.js --config audit-ci.jsonc` passes with no new advisory and prints no "Consider not allowlisting" line. If it does print one, remove that entry in the same commit.
- **Lock diff:** read the whole diff. Report before committing any transitive that moves a major, and any override that stops applying.
- **Gate:** `npm run review` is green on the final tree; then commit.
- **Review:** Light tier (`code-reviewer`, Sonnet) on the lock diff and any code fallout. Full tier if the group changed code under `api/`. Strict tier and the owner-read stop for an owner-read file (see "How the work runs").
- **Push** per group, within the push hours in open question 4. After each push, the Vercel production deploy must reach READY.

Post-deploy checks, for code that only runs in production:

- **After 3a and 3d,** a one-time smoke test on the production app:
  - it loads in a browser with no console errors;
  - a DB-backed endpoint returns 200;
  - `/api/auth/schwab-status` answers;
  - a BotID-protected request passes;
  - after 3a, `GET /api/ml/plots` and one `/api/ml/plot-image` return 200. Both read Blob.

  Then check Vercel runtime errors for the new deployment. The tests mock the Neon, Upstash and Blob clients, and BotID runs only on Vercel, so the gate can't see a break in them.
- **After 3c,** confirm that a production Sentry event or cron check-in still arrives. Sentry runs only when `VERCEL_ENV === 'production'`.

If a group fails the gate after two fix attempts, drop the package that breaks it, commit the rest, and report the dropped package. To find the breaking package, install the group one package at a time.

Heads-up for other sessions: after 3i lands, a branch rebased onto `main` picks up prettier 3.10. Its gate may then reformat lines in files that branch edits.

### As built: 3a notes (2026-12-13)

- **Neon defers URL validation, since 1.2.x (installed 1.2.2).** `neon(url)` no longer throws on a malformed `DATABASE_URL`; the first query does, and that message carries the whole connection string. To keep the redaction, `getDb` (`api/_lib/db.ts`) now runs the same two `new URL` parses as that first query (`hi()` in the package's `index.mjs`) before calling `neon()`, and `api/__tests__/db-real-driver.test.ts`, which runs the real package, covers it. It does not use the driver's `parseIntoClientConfig`: that parser (the Pool and Client one) refuses URLs the driver sends and accepts URLs the driver leaks. The tests mock `neon`, so the gate could not see the change.
- **zod GHSA-mrhx-c7xc-m3w5 is allowlisted, not overridden.** `@vercel/blob` 2.4.1 and later depend on `@vercel/oidc` 3.x, which pins `@vercel/cli-config` 0.3.1, and cli-config pins `zod` 4.1.11. cli-config's entry bundles that zod, so an `overrides` entry would change only the audit, not the code that runs. The reachability argument is in `audit-ci.jsonc`.
- **Blob 2.9.0 auth:** every call without a `token:` option first tries Vercel OIDC, and uses OIDC only when `BLOB_STORE_ID` is set. On 2026-12-13 the production env (63 variables, names only) had `BLOB_READ_WRITE_TOKEN` and no `BLOB_STORE_ID`, so our calls keep using the token.
- **`@dsnp/parquetjs` 1.9.4** declares `engines.node >=24.18.0` and uses `zlib.zstdCompressSync` lazily, for zstd only, which we don't use. Nothing enforces engines here, and CI and local run Node 24.22.
- **Transitive majors from parquetjs 1.9.4:** it exact-pins `@zenfs/core` 2.3.8, which moves `utilium` from 3.x to 2.x and `memium` from 1.x to 0.x. It also brings in `@xterm/xterm`. All of these sit behind parquetjs's `browser` field; its Node entry, `dist/parquet.js`, loads none of them.
- **Transitive majors from thrift 0.24.0:** its `ws` moves from 5.x to 8.x. Our code never uses the WebSocket transport.

### As built: 3b–3i notes (2026-12-13 to 12-15)

Every group below was pushed on its own (3g with the semver fix), and each production deploy reached READY with no runtime errors. The commit messages hold the full changelog reading.

- **3b** (`20626bc21`): `@anthropic-ai/sdk` 1.12.0 → 1.17.0, `openai` 6.41.0 → 6.49.0. SDK 1.17.0 wraps a stream cut mid-response in `APIConnectionError`, so `isSocketTerminatedError` (`api/_lib/anthropic-call.ts`) stopped matching and the one-shot fallback retry stopped firing. The real-SDK contract test caught it; the guard now also accepts a cause that `isBodyCutOff` recognises.
- **3c** (`494afee3a`, plus two Sentry test commits): `pino` 10.4.0, `@axiomhq/js` 1.8.0, `@sentry/node` and `@sentry/react` 10.78.0. The owner approved `real-require` 0.2.0 → 1.0.0 (pino asks for `^1.0.0`). The Sentry envelope test now feeds a `signature` query parameter, because the SDK filters `token` itself. After the deploy, 10.78.0 spans and cron check-ins arrived. Axiom was checked only through the absence of `axiom:` warnings in the deployment logs.
- **3d** (`3f728414a`): `@vercel/toolbar` 0.2.8, `botid` 1.5.14. botid 1.5.14 adds an XHR `setRequestHeader` patch and moves from MIT to Vercel's terms, which allow use with BotID. `@vercel/speed-insights` 2.1.1 is held back: its optional peer `@sveltejs/kit` 3.5.2 needs vite 8 (ERESOLVE), so it moves with the vite 8 major.
- **3e** (`dd400f4b2`): React 19.3.1 with its types and `scheduler` 0.28.0. e2e: three Windows WebKit failures (`panel-reorder.spec.ts` "Done button…", `toolbar-export-row.spec.ts` ×2) also fail on 19.2.7, so they predate the bump.
- **3f** (`8d0fd6eaa`): `lightweight-charts` 5.3.0, `vite` 7.3.8, `rollup-plugin-visualizer` 7.3.0. The owner approved `string-width` 7 → 8 nested inside the visualizer's CLI. A pixel diff of the charts on 5.2.0 and 5.3.0 differed in 0 of 378,000 pixels.
- **3g** (`970c551a0`): Playwright 1.65.2 (browsers Chromium 159, Firefox 159, WebKit 27.2), `@axe-core/playwright` 4.14.1, `pglite` 0.5.17, `audit-ci` 7.1.1, `@testing-library/*`, `@types/node` 25.9.12; `tsx` waits for the cooldown. `pre-market.spec.ts:144` and `responsive.spec.ts:141` are load-sensitive WebKit flakes that also fail on 1.60. Follow-up: Playwright 1.61+ installs on Ubuntu 26.04, so `ci.yml` (e2e) and `e2e-nightly.yml` can drop their `ubuntu-24.04` pin once a 26.04 run is green.
- **semver** (`a25a5d404`, not a planned group): GHSA-rfgr-cjwv-66j6, published 2026-12-15, turned CI's Security Audit red on `main`. It covers 6.x below 6.3.2 as well as 7.x below 7.8.6, so `npm update semver` moved six nested 7.8.1 copies to 7.8.6 and the root 6.3.1 (Babel's) to 6.3.2, lockfile only.
- **3h** (`1c0184a79`): `eslint-config-prettier` 10.2.0 (58 rules added, all `off`, none for a plugin we register), `eslint-plugin-react-refresh` 0.5.8, `globals` 17.15.0. A full uncached ESLint run gave 0 errors and 0 warnings before and after.
- **3i** (`34ad6f7b5`): Prettier 3.10.2, `prettier-plugin-tailwindcss` 0.8.1, Tailwind and `@tailwindcss/vite` 4.3.5. The reformat rewrote 69 files (api 30, scripts 21, src 18), formatting only: whitespace-and-punctuation-stripped text is byte-identical in all 69. The owner approved `magic-string` 0.30 → 1.5 nested under `@tailwindcss/node`, which uses it only in its CSS optimize step. The built CSS changes only as Tailwind 4.3.1–4.3.5 and lightningcss 1.33 explain (`calc(var(--spacing) * 0)` → `0`, `none` hue on the neutral colors, `rounded-full` 2147483647px).

## As built: 12-16 Python batch (2026-12-17)

The Python in-range updates from Dependabot's 12-16 pass (#337, #339–#341, #343, #346, #347), applied by hand on `build/deps-1216-python`, one commit per service. sentry-sdk 2.78.0 is the Phase 1 "Not taken" item, now past the cooldown. boto3 1.44.23 still waits, and so does botocore 1.44.23 for ml and uw-stream, which take the 1.44.22 pair; nightly's lock already had botocore 1.44.23 as a transitive and keeps it. Pushed 2026-12-17 after the 15:00 CT close (outside nightly's 07:15–12:30 UTC run). No cap changed, so `.github/dependabot.yml` is untouched.

- **ml** (`74a4cd9ee`): psycopg2-binary 2.9.13; boto3 and botocore together at 1.44.22. #339 alone cannot install, because boto3 1.43.121 asks for `botocore<1.44.0`. 1.44.22 is the newest 1.44.x at least 7 days old (1.44.23 was 6).
- **nightly** (`222cc999e`): boto3 1.44.22, sentry-sdk 2.78.0, `moto[s3]>=5.2.7`; botocore stays 1.44.23. The lock needed `-P boto3==1.44.22`, because a bare recompile picked 1.45.2. The psycopg2-binary floor also moves to `>=2.9.13`, so the "ml pin" comment above it stays true (lock unchanged).
- **uw-stream** (`7abe71064`): sentry-sdk 2.78.0, and the boto3 floor to `>=1.44.22` to match its "same floor as nightly" comment (lock unchanged).
- **sidecar** (`28baec6b5`): sentry-sdk 2.78.0.
- **statsmodels 0.15.0** (`d0c18281b`, ml): applied. The five calls we make (`multipletests`, `proportion_confint`, `mcnemar`, `tt_ind_solve_power`, `tt_solve_power`) give identical output on 0.14.6 and 0.15.0 (14 multipletests cases, 58 Wilson intervals, 12 McNemar tables, 10 power solves), with warnings as errors. A wider run in review (17, 52, 100 and 50 cases) found one difference: at count = n = 5000, 0.15.0 clips Wilson's upper bound to 1.0 where 0.14.6 gave 1.0000000000000002, which none of our uses can tell apart. It adds a required dependency on `formulaic`, so a fresh ml install also takes formulaic, interface-meta, narwhals and wrapt, unpinned.
- **Evidence:** each service lock installs with `--no-deps` and passes `pip check` in a scratch venv, as its Dockerfile does. Tests on the new locks: uw-stream 3011, sidecar 538 (1 skipped), nightly 1646 (2 skipped), ml 2656 (10 skipped), root `scripts/` 2390. The venvs in the main checkout trail their locks, so they passed on the old pins and are not evidence for the new ones.

**Status 2026-12-19:** boto3 and botocore 1.44.23 are now taken in all three services (`42cf09935`, Dependabot #351, #352 and #339): uw-stream moves both, nightly moves boto3 (its botocore was already 1.44.23), and ml moves both, so its boto3 matches its botocore. Both were uploaded 2026-12-10, past the cooldown. The locks needed `-P boto3==1.44.23` (and `-P botocore==1.44.23` for uw-stream) because PyPI's newest is 1.45.5. Each new lock installs with `--no-deps` and passes `pip check` in a scratch Python 3.12 venv; uw-stream 4703 and nightly 1646 (2 skipped) pass with the new pair installed. ml's suite was not run.

## Held back on purpose

- `@sentry/vite-plugin` 5.4.x: it swaps `@sentry/bundler-plugin-core` for `@sentry/bundler-plugins ^10.76.0`, which asks for `glob ^13.0.6` (vulnerable, GHSA-qxr8-q827-836c). Our `overrides` entry is keyed to the old package name and would stop applying. It moves with the Sentry 11 major.
- `eslint`, `typescript-eslint`, `eslint-plugin-import-x`, `eslint-plugin-sonarjs`: the lint-chain upgrade that clears the two minimatch advisories, specified in `docs/superpowers/specs/2026-12-02-sonarjs-4.2-adoption-design.md` and scheduled by the owner.
- Everything below 7 days old on the day its group runs.

## Out of scope (separate work)

- **Majors, each with its own spec:**
  - npm: Sentry 11, vitest 5 (with coverage-v8 and ui), `@vercel/node` 40, `@axiomhq/js` 2, `@testing-library/jest-dom` 8, `@vercel/functions` 4, openai 7, web-push 4, jsdom 31, vite 8 with plugin-react 6 and vite-plugin-pwa 2, pglite 0.6, TypeScript 6.0 (the repo pins `~5.9.3`). TypeScript 7 is blocked, because typescript-eslint supports TypeScript below 6.1.
  - Python: sentry-sdk 3 (all three services pass `include_local_variables`, which 3.x rejects), duckdb 2 (sidecar, nightly and ml together), scikit-learn 1.10 (two pins and a calibrator re-export), and nightly's pandas, numpy, pyarrow and matplotlib caps, which are tied to ml's exact pins.
- **Owner decisions, one at a time after Phase 2:**
  - orjson 3.13.0 in uw-stream: four advisories, no fixed release. **Decided 2026-12-15 (owner): pin 3.10.5** (`requirements.in` exact pin plus a Dependabot ignore). The unchecked buffer writes behind PYSEC-2026-4406 and GHSA-hx9q arrived in 3.10.6 (orjson commit `c369ea448`), and 4404 affects only 3.12+. orjson's own regression cases for the 3.11.6 fix crash 3.10.6 and 3.11.5 on Windows and pass on 3.10.5. 4403 (key-cache collision; it can blank a field until restart) and 4405 (released memoryview; uw-stream never passes one) remain, and scanners still list GHSA-hx9q against 3.10.5 through a blanket range. Move to the first orjson release that fixes all four.
  - xlsx: keep the allowlist entry, or install the SheetJS CDN build. **Decided 2026-12-16 (owner): keep 0.18.5 and the allowlist entry, plus an ESLint rule that fails on xlsx's reading entry points outside tests**, so the "write-only" argument in `audit-ci.jsonc` is enforced instead of just asserted. The CDN build would leave the npm registry for one package. Both advisories need xlsx to parse an attacker's file, and today it only writes them.
  - The `@opentelemetry/instrumentation-http` override: it matches nothing in today's tree. **Decided 2026-12-16 (owner): remove it.** It was added in `18cb631ae` (2026-03-26) to pin 0.214.0 for a `url.parse` deprecation error, while `@sentry/node` 10.53.1 depended on the package. That dependency left the lockfile in `7b3e1c8f0` (2026-05-28), and `@sentry/node` 10.78.0 doesn't use it. Left in place, it would force March's 0.214.0 onto any future dependency that pulls the package in again.
- **Not addressed:** tar, ajv and path-to-regexp under `@vercel/node`. They are blocked upstream and stay allowlisted, each with its reachability argument.

## Open questions (default picks)

1. **npm commit size:** groups by area, or one package per commit? Default: the groups above. Each commit costs one full gate run, and the gate lock is shared across sessions. A broken group is split by installing its packages one at a time.
2. **#330's pandas floor** (`>=2.1.0` → `>=3.1.2`): take it as Dependabot wrote it? Default: yes. The lock is already on pandas 3, and the floor only records that.
3. **Sunday Railway push (owner):** CLAUDE.md says to push `uw-stream/` and `sidecar/` changes after 15:00 CT. The rule protects a live trading session, and on Sunday there is none. **Decided 2026-12-13 (owner):** push Phase 1 any time before 17:00 CT on Sunday. Because the branch also touches a nightly watch path, which has its own after-15:00 rule, it goes out between 15:00 and 17:00 CT.
4. **Vercel push hours for Phase 3 (owner):** a React, Vite or Tailwind deploy reaches the screen the owner trades from. CLAUDE.md sets no Vercel hold. **Decided 2026-12-13 (owner):** on trading days, push Phase 3 groups only before 08:30 CT or after 15:00 CT. Weekends are open.
