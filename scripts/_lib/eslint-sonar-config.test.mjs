// @vitest-environment node
import path from 'node:path';
import { ESLint } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * Guard for the sonarjs settings in eslint.config.ts. An upgrade of
 * eslint-plugin-sonarjs can drop rules from `recommended` or rename them, and
 * ESLint says nothing about an unknown rule that a config turns off, so both
 * losses are silent. Most of these tests read the resolved config for virtual
 * paths, so an upgrade that drops or renames a rule named here fails. The
 * scorers.ts ones read the real file's config and lint it. A rule not named
 * here can still leave `recommended` unnoticed, so compare the two sets when
 * upgrading.
 * Spec: docs/superpowers/specs/2026-12-02-sonarjs-4.2-adoption-design.md.
 */

// vitest runs from the repo root (same convention as eslint-api-guard.test.mjs).
const ROOT = process.cwd();

/** Dropped from `recommended` by sonarjs 4.2, and turned back on. */
const KEPT_RULES = [
  'confidential-information-logging',
  'frame-ancestors',
  'hidden-files',
  'no-commented-code',
  'no-intrusive-permissions',
  'no-ip-forward',
  'no-mixed-content',
  'os-command',
];

/** Off in test files only: exact fixture values, and style. */
const OFF_IN_TESTS = [
  'no-floating-point-equality',
  'parameterized-tests',
  'super-linear-regex',
];

/** About how a test asserts. Off until their hits were fixed, now on. */
const ASSERTION_RULES = [
  'assertions-in-test-cases',
  'hooks-before-test-cases',
  'no-trivial-assertions',
  'prefer-specific-assertions',
  'testing-library-query-assertion',
];

const PRODUCTION_FILES = [
  'api/_lib/x.ts',
  'src/utils/x.ts',
  'scripts/_lib/x.mjs',
];

let eslint;

// The first lookup loads eslint.config.ts and its plugins (2.8 s idle, 79 to
// 85 s on a loaded machine); pay it here, under this hook's own timeout.
beforeAll(async () => {
  eslint = new ESLint({ cwd: ROOT });
  await eslint.calculateConfigForFile(path.join(ROOT, 'src/utils/x.ts'));
}, 300_000);

/** `{ rule: severity }` for sonarjs `names` as resolved for `file`. */
async function severities(file, names) {
  const { rules } = await eslint.calculateConfigForFile(path.join(ROOT, file));
  return Object.fromEntries(
    names.map((name) => [name, rules[`sonarjs/${name}`]?.[0] ?? 0]),
  );
}

/** What `severities` returns when every one of `names` is at `severity`. */
const all = (names, severity) =>
  Object.fromEntries(names.map((name) => [name, severity]));

describe('the rules sonarjs 4.2 dropped stay on', () => {
  it.each(PRODUCTION_FILES)('%s has all of them at error', async (file) => {
    expect(await severities(file, KEPT_RULES)).toEqual(all(KEPT_RULES, 2));
  });
});

describe('no-empty-test-file checks test-named files only', () => {
  it.each([
    'e2e/x.spec.ts',
    'src/x.test.ts',
    'src/components/X/x.test.tsx',
    'scripts/_lib/x.test.mjs',
  ])('is on for %s', async (file) => {
    expect(await severities(file, ['no-empty-test-file'])).toEqual({
      'no-empty-test-file': 2,
    });
  });

  it.each(['src/utils/x.ts', 'api/__tests__/helpers.ts', 'e2e/helpers/x.ts'])(
    'is off for %s',
    async (file) => {
      expect(await severities(file, ['no-empty-test-file'])).toEqual({
        'no-empty-test-file': 0,
      });
    },
  );
});

describe('rules that are off in test files', () => {
  it.each([
    'src/__tests__/helpers.ts',
    'api/__tests__/helpers.ts',
    'e2e/helpers/x.ts',
    'src/hooks/__tests__/helpers.ts',
    'src/hooks/__tests__/x.test.ts',
    'src/components/X/x.test.tsx',
    'scripts/_lib/x.test.mjs',
    'src/utils/x.spec.ts',
  ])('%s has them off', async (file) => {
    expect(await severities(file, OFF_IN_TESTS)).toEqual(all(OFF_IN_TESTS, 0));
  });

  it.each(PRODUCTION_FILES)('%s keeps them on', async (file) => {
    expect(await severities(file, OFF_IN_TESTS)).toEqual(all(OFF_IN_TESTS, 2));
  });
});

describe('the scorers.ts exception', () => {
  const SCORERS = 'src/utils/gex-target/scorers.ts';

  it('is not in the config: the float rule is on for the file', async () => {
    expect(await severities(SCORERS, OFF_IN_TESTS)).toEqual(
      all(OFF_IN_TESTS, 2),
    );
  });

  it('is an inline directive, so the file lints clean of that rule', async () => {
    const [result] = await eslint.lintFiles([SCORERS]);
    const ofFloatRule = (messages) =>
      messages.filter((m) => m.ruleId === 'sonarjs/no-floating-point-equality');
    expect(ofFloatRule(result.messages)).toEqual([]);
    // One suppressed hit: there is still a comparison to report, and the
    // directive is what keeps it quiet.
    expect(ofFloatRule(result.suppressedMessages)).toHaveLength(1);
  });
});

describe('no-fixed-wait-in-tests', () => {
  it.each([
    ['scripts/periscope-probe.mjs', 0],
    ['e2e/x.spec.ts', 2],
  ])('%s resolves to severity %i', async (file, severity) => {
    expect(await severities(file, ['no-fixed-wait-in-tests'])).toEqual({
      'no-fixed-wait-in-tests': severity,
    });
  });
});

describe('explicit-test-skip', () => {
  it.each([
    'src/__tests__/x.test.ts',
    'api/__tests__/x.test.ts',
    'e2e/x.spec.ts',
    'scripts/_lib/x.test.mjs',
  ])('is on for %s', async (file) => {
    expect(await severities(file, ['explicit-test-skip'])).toEqual({
      'explicit-test-skip': 2,
    });
  });
});

describe('the assertion rules', () => {
  it.each([
    'src/__tests__/x.test.ts',
    'src/components/X/x.test.tsx',
    'api/__tests__/x.test.ts',
    'e2e/x.spec.ts',
    'scripts/_lib/x.test.mjs',
  ])('are on for %s', async (file) => {
    expect(await severities(file, ASSERTION_RULES)).toEqual(
      all(ASSERTION_RULES, 2),
    );
  });
});

describe('no-forced-browser-interaction', () => {
  // Specs, their helpers, and the Playwright probes under scripts/.
  it.each(['e2e/x.spec.ts', 'e2e/helpers/x.ts', 'scripts/periscope-probe.mjs'])(
    'is on for %s',
    async (file) => {
      expect(await severities(file, ['no-forced-browser-interaction'])).toEqual(
        { 'no-forced-browser-interaction': 2 },
      );
    },
  );
});
