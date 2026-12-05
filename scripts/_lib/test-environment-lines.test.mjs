// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { configDefaults } from 'vitest/config';
import { TEST_INCLUDE } from '../../vite.config.ts';

/**
 * Guard: every test file under api/ names its vitest environment in a comment
 * before its first import.
 *
 * The root config's environment is jsdom, and a file with no environment
 * comment falls back to it. jsdom costs about 3 s of setup per file, the DOM
 * tooling in src/__tests__/setup.ts loads under it, and no backend test uses
 * a DOM. So a new backend test must say `node` (or name another environment
 * on purpose) rather than get jsdom by omission. Without this, the gain from
 * moving the backend files off jsdom
 * (docs/superpowers/specs/test-speed-2026-12-02.md, Phase 3) wears away one new
 * file at a time, and nothing fails when it does.
 *
 * The scripts/_lib/ tests are not read here: they run under
 * vitest.scripts.config.ts, whose environment is node.
 *
 * The comment sits on a line of its own, `//` or inside a block comment, with
 * an environment name after it, as vitest reads it. This guard is stricter
 * than vitest on two points: vitest takes the first match anywhere in a file,
 * including a trailing comment or a string, and this guard wants the line
 * before the first import. A file with no import at all counts whole.
 *
 * The marker is spliced from parts: vitest takes the first match in a file,
 * so no other line of this one may spell it with a name after it.
 */

const MARKER = ['@vitest', 'environment'].join('-');
const ENVIRONMENT_COMMENT = new RegExp(
  `^[ \\t]*(?:\\/\\/|\\/\\*+|\\*)[ \\t]*${MARKER}[ \\t]+[\\w-]+`,
  'm',
);
const FIRST_IMPORT = /^[ \t]*import\b/m;
// Built from its code point: a raw U+FEFF in this file's source fails
// eslint's no-irregular-whitespace.
const BOM = String.fromCodePoint(0xfeff);

/**
 * A leading byte-order mark is dropped first: readFileSync keeps it as U+FEFF,
 * so the `^`-anchored match would miss line 1, and vitest's own unanchored
 * match reads the same file as node.
 * @param {string} source a test file's text
 */
function hasEnvironmentLine(source) {
  const text = source.startsWith(BOM) ? source.slice(BOM.length) : source;
  const firstImport = text.search(FIRST_IMPORT);
  const head = firstImport === -1 ? text : text.slice(0, firstImport);
  return ENVIRONMENT_COMMENT.test(head);
}

describe('hasEnvironmentLine', () => {
  const body = "import { it } from 'vitest';\nit('x', () => {});\n";

  it.each([
    ['a line comment on line 1', `// ${MARKER} node\n${body}`],
    ['another environment name', `// ${MARKER} jsdom\n${body}`],
    ['a name with a hyphen', `// ${MARKER} happy-dom\n${body}`],
    ['a block comment on one line', `/** ${MARKER} node */\n${body}`],
    [
      'a line inside a block comment',
      `/**\n * Notes.\n * ${MARKER} node\n */\n${body}`,
    ],
    [
      'a comment after other comments',
      `// Guard for x.\n\n// ${MARKER} node\n${body}`,
    ],
    ['a file with no import at all', `it('x', () => {});\n// ${MARKER} node\n`],
    // An editor can save a UTF-8 BOM; readFileSync keeps it as U+FEFF, and
    // vitest's own unanchored match reads the file as node all the same.
    ['a file saved with a UTF-8 BOM', `${BOM}// ${MARKER} node\n${body}`],
    [
      'a file with CRLF line endings',
      `// ${MARKER} node\r\nimport { it } from 'vitest';\r\n`,
    ],
  ])('accepts %s', (_name, source) => {
    expect(hasEnvironmentLine(source)).toBe(true);
  });

  it.each([
    ['no comment', body],
    ['an empty file', ''],
    ['the comment after the first import', `${body}// ${MARKER} node\n`],
    [
      'the comment after an indented first import',
      `  import x from 'y';\n// ${MARKER} node\n`,
    ],
    ['a comment with no name', `// ${MARKER}\n${body}`],
    ['a comment with only a space after it', `// ${MARKER} \n${body}`],
    ['the marker in a string', `const s = '${MARKER} node';\n${body}`],
    [
      'a bare line that is no comment, as in a template string',
      `const s = \`\n${MARKER} node\n\`;\n${body}`,
    ],
    ['the marker in a trailing comment', `setup(); // ${MARKER} node\n${body}`],
    ['the marker inside a word', `// x${MARKER} node\n${body}`],
  ])('rejects %s', (_name, source) => {
    expect(hasEnvironmentLine(source)).toBe(false);
  });
});

// vitest runs from the repo root (same convention as spawn-test-group.test.mjs).
const ROOT = process.cwd();

const { globSync } = createRequire(
  createRequire(import.meta.url).resolve('vitest/package.json'),
)('tinyglobby');

const API_GLOBS = TEST_INCLUDE.filter((glob) => glob.startsWith('api/'));

/** The api/ test files, as vitest globs them. */
const apiTestFiles = globSync(API_GLOBS, {
  cwd: ROOT,
  ignore: configDefaults.exclude,
  onlyFiles: true,
})
  .map((file) => file.split(path.sep).join('/'))
  .sort((a, b) => a.localeCompare(b));

describe('api test files', () => {
  it('reads the api/ glob', () => {
    expect(API_GLOBS).toEqual(['api/**/*.{test,spec}.{ts,tsx}']);
  });

  it('are found: a glob that matches nothing would pass the next test silently', () => {
    expect(apiTestFiles.length).toBeGreaterThan(0);
    expect(apiTestFiles.every((file) => file.startsWith('api/'))).toBe(true);
  });

  it('each name their environment before the first import', () => {
    const missing = apiTestFiles.filter(
      (file) =>
        !hasEnvironmentLine(readFileSync(path.join(ROOT, file), 'utf8')),
    );
    expect(
      missing,
      'put an environment comment (node, as in the files beside them) on the first line of these',
    ).toEqual([]);
  });
});
