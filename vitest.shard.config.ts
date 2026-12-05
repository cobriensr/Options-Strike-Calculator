import { defineConfig } from 'vitest/config';
import base from './vite.config';

/**
 * The Vitest config of CI's test shards, loaded only through
 * `--config vitest.shard.config.ts`. Never name it `vitest.config.ts`, which
 * Vitest would load by default and which would then shadow `vite.config.ts`.
 *
 * It is `vite.config.ts` with the coverage thresholds and reporters removed:
 * a shard's coverage map holds every included file (its untested-file pass adds
 * the ones it never loaded), so a shard would fail the thresholds on files
 * another shard covered. The merge job runs the base config over every shard's
 * blob, and alone checks the thresholds and writes the reports. The projects'
 * `extends: true` resolves to this file when Vitest loads it, so both projects
 * run under it.
 *
 * Spec: docs/superpowers/specs/2026-12-05-ci-test-split-design.md, "Design".
 */

// A copy: `base` is the config the merge job and the local gate load, so it
// stays whole.
const coverage = { ...base.test?.coverage };
delete coverage.thresholds;

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    coverage: {
      ...coverage,
      reporter: [],
      // The shards' provider: v8's, with its untested entries marked. Vitest
      // resolves the path against the root (coverage.DM_a_rWm.js:327). See
      // scripts/_lib/vitest-shard-coverage.mjs for why.
      provider: 'custom',
      customProviderModule: './scripts/_lib/vitest-shard-coverage.mjs',
    },
  },
});
