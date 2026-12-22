# Handoff: held dependency majors and the CI E2E runner pin (2026-12-21)

Written Mon 2026-12-21, evening CT. It replaces the June regime-0dte handoff;
that feature shipped in #174.

## Goal

Clear the dependency work that the routine Dependabot passes held back:

1. **The npm majors** (vitest 5, Sentry 11, vite 8 and the rest in the table
   below), one coupled set at a time.
2. **The lint chain** (typescript-eslint with eslint, eslint-plugin-import-x
   and eslint-plugin-sonarjs), held together on purpose.
3. **The CI E2E runner pin** to `ubuntu-24.04`.

## Rules that bind this work

- **One spec per major** (or coupled set) in `docs/superpowers/specs/`,
  reviewed by the `spec-reviewer` agent on Opus before any code (CLAUDE.md,
  "Plan First"). One implementer at a time.
- **Load the `dependency-upgrade` skill.** Read the migration guide for every
  major you cross. Context7 failed to connect on 12-21 with an OAuth error; if
  it still does, read the package's own changelog.
- **Work in a worktree off `origin/main` with its own `npm ci`.** Never use a
  `node_modules` junction for an upgrade: an install through it changes the
  main checkout's packages for every session. Create and remove worktrees with
  absolute paths, from the main folder.
- **Gate:** `npm run review` from PowerShell at the uppercase `F:\` path. Add
  `npm run test:e2e` for browser-runtime packages (React, Vite,
  vite-plugin-pwa, Playwright).
- **Audit locally** with the command below (`npm run audit` dies on
  `EALLOWSCRIPTS` here). Never `npm audit fix --force`, `--legacy-peer-deps`
  or `--force`.

  ```bash
  node node_modules/audit-ci/dist/bin.js --config audit-ci.jsonc
  ```

- **A Dependabot PR is a pointer.** Apply the bump on main and don't merge its
  branch. Dependabot closes its own PR once main passes its version.

## Where things stand

Checked 2026-12-21 with `npm outdated` and `gh pr list`. Re-run both first:
versions and PR numbers move weekly.

**vitest, `@vitest/coverage-v8`, `@vitest/ui`** (4.1.12 → 5.1.2; open PRs
are #344 and #322, none for coverage-v8)

- vitest 5.1.2 accepts `vite ^7`, so it needn't wait for vite 8.
- Both Vitest configs set `test.execArgv: ['--no-wasm-code-gc']`
  (`vite.config.ts`, `vitest.scripts.config.ts`) against a Node 24 V8 crash
  under PGlite (nodejs/node#66366). The guards
  `api/__tests__/vitest-wasm-code-gc.test.ts` and
  `scripts/_lib/vitest-scripts-wasm-code-gc.test.mjs` fail if the workers stop
  getting it.
- coverage-v8 5 may count lines differently. Set floors from CI-equivalent
  runs, and never lower one to make a run pass.

**`@sentry/node`, `@sentry/react`, `@sentry/vite-plugin`** (10.78.0 / 10.78.0 /
5.3.0 → 11.29.0; PRs #368 for react and #365 for vite-plugin, none for node)

- Move all three together.
- The 12-02 measurement found a type error at `sendDefaultPii` in
  `src/main.tsx`; not re-checked against 11.29.
- vite-plugin 11 depends on `@sentry/bundler-plugins` instead of
  `@sentry/bundler-plugin-core`, so the `glob` override in `package.json`,
  keyed to the old name, stops applying. Re-check the glob advisory
  GHSA-qxr8-q827-836c.
- `allowScripts` approves `@sentry/cli@2.58.6` only. Re-approve if the CLI
  version moves.
- Sentry runs only in production, so check that events and cron check-ins
  arrive after the deploy.

**vite, `@vitejs/plugin-react`, `vite-plugin-pwa`, `@vercel/speed-insights`**
(7.3.8 → 8.4.5; 5.2.0 → 6.3.1; 1.3.0 → 2.0.0; 2.1.0 → 2.1.1; PR #345 for
plugin-react)

- plugin-react 6 needs `vite ^8`.
- vite-plugin-pwa 2.0 accepts vite 7 or 8, so it can go on its own.
- speed-insights 2.1.1 waits for vite 8: its optional peer `@sveltejs/kit`
  needs it.
- Run the e2e suite. For the PWA, load the `progressive-web-app` skill.

**`@vercel/node`**, a devDependency (5.10.2 → 43.0.0; PR #367 for 40.0.0)

- Tangled with the audit `overrides` (`undici ^6.29.1` under `@vercel/node`).
  Their removal conditions are written in `audit-ci.jsonc`.

**jsdom** (29.1.1 → 31.3.0; PR #366): the test environment for about 305
files.

**`@testing-library/jest-dom`** (6.9.1 → 8.0.0; PR #312).

**`@axiomhq/js`** (1.8.0 → 2.0.0; PR #316): cron events. Keep CLAUDE.md's
`AXIOM_TOP_LEVEL_KEYS` column-cap rule.

**No open PR yet:**

- `@vercel/functions` 4 (3.13 is used for `getDeadline()`).
- `@vercel/blob` 3, openai 7, web-push 4, audit-ci 8.
  - `@vercel/blob` 3 also closes the zod alert (GHSA-mrhx-c7xc-m3w5, the
    one open npm alert in production dependencies). Blob 3.0.1 depends on
    `@vercel/oidc ^6.0.4`, whose `@vercel/cli-config` 0.6.3 asks for
    `zod ^4.6.6` (checked 2026-12-22). Blob 2.9.0, the latest 2.x, keeps
    zod 4.1.11. After the upgrade, `npm ls zod` should show no copy below
    4.6.6. Then delete the zod entry and its comment block from
    `audit-ci.jsonc`; that comment's "No fix exists" was written before
    blob 3 existed.
- TypeScript 6. The repo pins `~5.9.3`. TypeScript 7 is blocked, because
  typescript-eslint supports TypeScript below 6.1.
- `@electric-sql/pglite` 0.6 (a 0.x minor is a breaking change).
- `@types/node` 26 is optional: 25 is already a major ahead of the Node 24
  runtime.

### The lint chain (typescript-eslint)

- typescript-eslint 8.60.1 → 8.77.0 (#364) is a minor, held with eslint
  10.4 → 10.17, eslint-plugin-import-x 4.16 → 4.20 and eslint-plugin-sonarjs
  4.0 → 4.2. The 12-13 in-range refresh left this set out on purpose
  (`docs/superpowers/specs/2026-12-13-in-range-dependency-refresh.md`).
- The plan already exists:
  `docs/superpowers/specs/2026-12-02-sonarjs-4.2-adoption-design.md`.
  - Its status is "Proposed, not scheduled". On 12-02 the owner kept the two
    minimatch allowlist entries (GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4) and
    left the upgrade for later.
  - Q4–Q7 are decided; Q1–Q3 keep their defaults.
  - Its counts drift: re-measure with its "Reproduce" section before starting.
- **Ask the owner before starting it.** Scheduling it is their call.

### The CI E2E runner pin

- `.github/workflows/ci.yml` (job `e2e`) and `.github/workflows/e2e-nightly.yml`
  run on `ubuntu-24.04`. Commit `de61996f5` (2026-11-05) pinned them, because
  `ubuntu-latest` moved to 26.04 on 11-05 and Playwright 1.60 couldn't install
  its browsers there.
- Installed Playwright is now 1.65.2 (1.66.1 is out). A 12-19 note says 1.65
  supports Ubuntu 26.04. **Unverified:** check Playwright's release notes.
- **Care:** the Deploy Gate has `needs: [changes, app, e2e]`. A broken E2E leg
  on main holds Vercel's production build until a re-run passes.
- A safe order, with no branch needed:
  1. Unpin `e2e-nightly.yml` only. It isn't in the Deploy Gate. Push it, then
     run it on demand with `gh workflow run e2e-nightly.yml --ref main`. It runs
     all three browsers, more than CI's Chromium; WebKit is the usual trouble
     on a new Ubuntu.
  2. When it's green, unpin the `e2e` job in `ci.yml` and watch both legs.
  3. In both files, delete the "Pinned: …" comment along with the pin.
  4. The scheduled nightly runs weekdays at 23:00 UTC (17:00 CT): watch the
     next one too.

## What worked

- One coupled set per commit, with `package.json` and `package-lock.json`
  together. The 12-13 in-range refresh spec is a good template for scope and
  checks.
- Checking production-only packages after the deploy: after the Sentry 10.78.0
  bump, 10.78.0 spans and cron check-ins were seen arriving (the 12-13 spec's
  as-built note for group 3c).
- Keeping each override's removal condition in `audit-ci.jsonc`, and checking
  it with `npm view <parent> dependencies.<dep>` before dropping the override.

## What didn't work (don't repeat)

- **Playwright 1.60 on ubuntu-26.04:** it couldn't install its browsers. Hence
  the pin.
- **`@sentry/vite-plugin` 5.4 on its own:** its package swap would orphan the
  `glob` override. It was held for Sentry 11.
- **minimatch 11 through an override:** it breaks eslint-plugin-import-x (no
  `makeRe` export) and ts-morph. The advisories were allowlisted instead.
- **`npm audit fix --force`:** it downgrades majors (`@vercel/node` 5 → 3.0.1).

## Work in flight from the 12-21 session that touches this ground

Check `git log origin/main` to see whether each has landed.

- **parse5 8.1.1 (GHSA-wp8c-jm64-5g84).** It moves `entities` 8 → 9 under
  jsdom → parse5 and was being committed from `.worktrees/parse5-audit`. Until
  it's pushed, main's Security Audit job is red. That job isn't in the Deploy
  Gate.
- **The `@sentry/node` test stub** (Phase 4.1 of
  `docs/superpowers/specs/test-speed-2026-12-02.md`). If it's adopted,
  `src/__tests__/sentry-stubs.ts` stands in for both Sentry SDKs in tests. Its
  guard test then fails whenever app code reads a member the stub lacks, which
  matters for Sentry 11. The unmeasured draft is saved as
  `docs/tmp/worktree-docs/speed-e1/uncommitted-on-aa36aaf6b.patch`.

## Next steps (suggested order; the owner picks)

1. The CI pin (small and separate from the rest).
2. vitest 5 with coverage-v8 and ui.
3. Sentry 11 (all three packages).
4. vite 8 with plugin-react 6 (then vite-plugin-pwa 2 and speed-insights 2.1.1).
5. jsdom 31 and jest-dom 8.
6. `@vercel/node`.
7. The rest of the table.

The lint chain goes whenever the owner schedules it.

Also open, routine and outside this handoff: the 12-21 Python Dependabot batch
(#359–#363: ml certifi, contourpy and hypothesis; boto3 1.45.0 in nightly and
uw-stream).
