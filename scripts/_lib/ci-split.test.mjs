// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ESLint } from 'eslint';
import * as prettier from 'prettier';
import { beforeAll, describe, expect, it } from 'vitest';
import base from '../../vite.config.ts';
import shard from '../../vitest.shard.config.ts';
import { AREA_PATTERNS, classifyPath } from './gate-plan.mjs';

/**
 * Guards for the CI test split: what the split's workflow and config rely on
 * stays true. This file grows by phase (the Vitest shard config and the
 * ci.yml split add their blocks), and the first block is the ignore lists:
 * gate-tiers' docs and python plans run no JS checks, so CI's Prettier
 * `--check` and ESLint must skip the same folders or CI fails on files the
 * local gate never looks at.
 * Spec: docs/superpowers/specs/2026-12-05-ci-test-split-design.md, "Kept in
 * step by a test", "Folders the local gate never formats" and "Gate-tiers
 * classification fixes in the same work".
 */

// vitest runs from the repo root (same convention as eslint-api-guard.test.mjs).
const ROOT = process.cwd();

const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
// review:steps between its `&&` separators; spec segment k is SEGMENTS[k - 1].
const SEGMENTS = pkg.scripts['review:steps'].split('&&').map((s) => s.trim());
// The extensions in the Prettier segment's glob, "**/*.{ts,tsx,js,jsx,mjs,cjs}"
// (read with indexOf: sonarjs/slow-regex rejects the `\{([^}]+)\}` form).
const PRETTIER_SEGMENT = SEGMENTS.find((s) => s.startsWith('prettier '));
const EXTS = PRETTIER_SEGMENT.slice(
  PRETTIER_SEGMENT.indexOf('{') + 1,
  PRETTIER_SEGMENT.indexOf('}'),
).split(',');
// One probe per Prettier extension under each folder the docs and python areas
// name as `<dir>/**`, kept when the probe classifies there. The none area is
// left out on purpose (spec, "Folders the local gate never formats").
const NON_JS_PROBES = [...AREA_PATTERNS.docs, ...AREA_PATTERNS.python]
  .map((p) => /^([^*/]+)\/\*\*$/.exec(p)?.[1])
  .filter(Boolean)
  .flatMap((dir) => EXTS.map((ext) => `${dir}/probe.${ext}`))
  .filter((rel) => ['docs', 'python'].includes(classifyPath(rel)));
const NON_JS_DIRS = ['docs', 'pine', 'ml', 'sidecar', 'uw-stream', 'nightly'];

describe('JS and TS in the folders whose local plan runs no JS checks', () => {
  let eslint;
  // The extensions ESLint lints under src/. isPathIgnored is also true for a
  // file no config block matches (eslint/lib/eslint/eslint.js:1376-1380).
  const linted = [];
  // ESLint loads eslint.config.ts on its first call, not in the constructor:
  // 2.8 s idle and up to 85 s on a loaded box (eslint-api-guard.test.mjs:141-148),
  // past the 15 s test timeout. So the first calls happen here.
  beforeAll(async () => {
    eslint = new ESLint({ cwd: ROOT });
    for (const ext of EXTS) {
      if (!(await eslint.isPathIgnored(`src/probe.${ext}`))) linted.push(ext);
    }
  }, 300_000);
  it('reads the six extensions from the Prettier glob', () => {
    expect([...EXTS].sort()).toEqual(['cjs', 'js', 'jsx', 'mjs', 'ts', 'tsx']);
  });
  // No eslint.config.ts block matches .jsx, so ESLint reads every .jsx as
  // ignored and its half of the check can't fail there. A config that starts
  // linting .jsx fails this pin and brings .jsx into the check.
  it('ESLint lints every Prettier extension but jsx', () => {
    expect([...linted].sort()).toEqual(['cjs', 'js', 'mjs', 'ts', 'tsx']);
  });
  it('keeps all six probes under each non-JS folder and none under scripts/', () => {
    for (const dir of NON_JS_DIRS) {
      expect(
        NON_JS_PROBES.filter((rel) => rel.startsWith(`${dir}/`)),
      ).toHaveLength(EXTS.length);
    }
    expect(NON_JS_PROBES.filter((rel) => rel.startsWith('scripts/'))).toEqual(
      [],
    );
  });
  it.each(NON_JS_PROBES)(
    '%s is ignored by Prettier, and by ESLint where it lints',
    async (rel) => {
      expect(
        (await prettier.getFileInfo(rel, { ignorePath: '.prettierignore' }))
          .ignored,
      ).toBe(true);
      if (linted.includes(path.extname(rel).slice(1))) {
        expect(await eslint.isPathIgnored(rel)).toBe(true);
      }
    },
  );
  // api/ml/ checks that the `ml` ignores match the top-level folder only.
  it.each(['src/probe.ts', 'scripts/probe.mjs', 'api/ml/probe.ts'])(
    '%s is still linted and formatted',
    async (rel) => {
      expect(await eslint.isPathIgnored(rel)).toBe(false);
      expect(
        (await prettier.getFileInfo(rel, { ignorePath: '.prettierignore' }))
          .ignored,
      ).toBe(false);
    },
  );
  it('leaves Markdown under docs/ to Prettier', async () => {
    expect(
      (
        await prettier.getFileInfo('docs/README.md', {
          ignorePath: '.prettierignore',
        })
      ).ignored,
    ).toBe(false);
  });
});

// The shard provider's path as vitest.shard.config.ts writes it: Vitest
// resolves it against the root (spec, Vitest 4.1.12, "The fix").
const PROVIDER = './scripts/_lib/vitest-shard-coverage.mjs';

describe('vitest.shard.config.ts', () => {
  it('is vite.config.ts with no thresholds, no reporters and the shard provider', () => {
    const { thresholds, ...coverage } = base.test.coverage;
    expect(thresholds).toBeDefined();
    expect(shard).toEqual({
      ...base,
      test: {
        ...base.test,
        coverage: {
          ...coverage,
          reporter: [],
          provider: 'custom',
          customProviderModule: PROVIDER,
        },
      },
    });
    expect(shard.test.coverage.thresholds).toBeUndefined();
  });
  it('leaves the imported base config intact', () => {
    expect(base.test.coverage.thresholds).toMatchObject({
      statements: expect.any(Number),
    });
    // check-coverage-floor reads coverage/lcov.info
    expect(base.test.coverage.reporter).toContain('lcovonly');
    expect(base.test.coverage.provider).toBe('v8');
  });
  it('names a provider module that exists', () => {
    expect(existsSync(path.join(ROOT, PROVIDER))).toBe(true);
  });
});
