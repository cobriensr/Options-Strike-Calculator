// @vitest-environment node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ESLint } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * Guard for the xlsx rule in eslint.config.ts: non-test code in src/, api/ and
 * scripts/ must not use one of SheetJS's reading entry points.
 *
 * audit-ci.jsonc allowlists GHSA-4r6h-8v6p-xvw6 (prototype pollution) and
 * GHSA-5pgg-2g8v-p4x9 (ReDoS) for xlsx 0.18.5, on the argument that xlsx is
 * used write-only: both advisories need it to parse an attacker's file. The
 * rule turns that argument from a comment into a lint failure.
 *
 * The rule lives in `no-restricted-syntax`, a rule whose options a later
 * config block replaces instead of merging. The api/ scripts guard already
 * sets it for api/**, so these tests lint each form with the real config and
 * read the resolved config, and a block that switches a part of either guard
 * off fails here and in eslint-api-guard.test.mjs instead of passing quietly.
 *
 * Each case lints source text at a virtual path (nothing is written to disk)
 * and asserts the exact list of `no-restricted-syntax` reports.
 */

// vitest runs from the repo root (same convention as eslint-api-guard.test.mjs).
const ROOT = process.cwd();

const RULE = 'no-restricted-syntax';
const ADVISORIES = ['GHSA-4r6h-8v6p-xvw6', 'GHSA-5pgg-2g8v-p4x9'];

let eslint;

// The first lint loads eslint.config.ts and its plugins (2.8 s idle, 79 to
// 85 s on a loaded machine); pay it here, under this hook's own timeout, not
// in the first case's 60 s.
beforeAll(async () => {
  eslint = new ESLint({ cwd: ROOT });
  await eslint.calculateConfigForFile(path.join(ROOT, 'src/utils/x.ts'));
}, 300_000);

/** The `no-restricted-syntax` reports for `code` linted as `file`: sorted rule IDs, parse errors kept. */
async function restrictedSyntaxIds(file, code) {
  const [result] = await eslint.lintText(code, {
    filePath: path.join(ROOT, file),
  });
  return result.messages
    .filter((m) => m.ruleId === RULE || m.ruleId == null)
    .map((m) => m.ruleId ?? `FATAL: ${m.message}`)
    .sort();
}

/** `no-restricted-syntax` severity and selector entries resolved for `file`. */
async function resolvedSyntaxRule(file) {
  const { rules } = await eslint.calculateConfigForFile(path.join(ROOT, file));
  const [severity = 0, ...entries] = rules[RULE] ?? [];
  return { severity, entries };
}

const isXlsxEntry = (entry) => entry.selector.includes('xlsx');

const times = (n) => Array.from({ length: n }, () => RULE);

// Where the rule applies. Each file type is a block of its own in the config.
const LOCATIONS = [
  ['src component (.tsx)', 'src/components/X/x.tsx'],
  ['src/utils, a folder api/ compiles', 'src/utils/export/x.ts'],
  ['api/_lib', 'api/_lib/x.ts'],
  ['scripts .mjs', 'scripts/_lib/x.mjs'],
  ['scripts .ts', 'scripts/x.ts'],
];

// The typed forms below use TypeScript-only syntax, so they skip .mjs.
const TS_LOCATIONS = LOCATIONS.filter(([, file]) => !file.endsWith('.mjs'));

// [label, code, number of reports]
const FLAGGED = [
  [
    'XLSX.read on a namespace import',
    "import * as XLSX from 'xlsx';\nexport const wb = XLSX.read(buf, { type: 'array' });\n",
    1,
  ],
  [
    'XLSX.readFile on a namespace import',
    "import * as XLSX from 'xlsx';\nexport const wb = XLSX.readFile('in.xlsx');\n",
    1,
  ],
  [
    'XLSX.read on the await import() binding',
    "const XLSX = await import('xlsx');\nexport const wb = XLSX.read(buf);\n",
    1,
  ],
  [
    'XLSX.readFile on the await import() binding',
    "const XLSX = await import('xlsx');\nexport const wb = XLSX.readFile('in.xlsx');\n",
    1,
  ],
  [
    'import { read }',
    "import { read } from 'xlsx';\nexport const wb = read(buf);\n",
    1,
  ],
  [
    'import { readFile }',
    "import { readFile } from 'xlsx';\nexport const wb = readFile('in.xlsx');\n",
    1,
  ],
  [
    'import { read } among the writers',
    "import { utils, read, writeFile } from 'xlsx';\nexport const all = [utils, read, writeFile];\n",
    1,
  ],
  [
    'import { read as load }, renamed',
    "import { read as load } from 'xlsx';\nexport const wb = load(buf);\n",
    1,
  ],
  [
    'const { read } = await import()',
    "const { read } = await import('xlsx');\nexport const wb = read(buf);\n",
    1,
  ],
  [
    'const { readFile: load } = await import(), renamed',
    "const { readFile: load } = await import('xlsx');\nexport const wb = load('in.xlsx');\n",
    1,
  ],
  [
    'import().then with a destructured read',
    "export const wb = import('xlsx').then(({ read }) => read(buf));\n",
    1,
  ],
  [
    'import().then reaching .read on the module',
    "export const wb = import('xlsx').then((m) => m.read(buf));\n",
    1,
  ],
  // A namespace under another name, or no namespace at all: the file is what
  // counts, not the binding's name.
  [
    'read on a namespace bound under another name',
    "import * as X from 'xlsx';\nexport const wb = X.read(buf);\n",
    1,
  ],
  [
    'read on a default import',
    "import XLSX from 'xlsx';\nexport const wb = XLSX.read(buf);\n",
    1,
  ],
  [
    'read on an await import() binding under another name',
    "const sheetjs = await import('xlsx');\nexport const wb = sheetjs.read(buf);\n",
    1,
  ],
  [
    'read on a require() binding',
    "const XLSX = require('xlsx');\nexport const wb = XLSX.read(buf);\n",
    1,
  ],
  [
    'read on a createRequire() binding',
    "import { createRequire } from 'node:module';\nconst XLSX = createRequire(import.meta.url)('xlsx');\nexport const wb = XLSX.read(buf);\n",
    1,
  ],
  [
    'XLSX?.read, an optional call',
    "import * as XLSX from 'xlsx';\nexport const wb = XLSX?.read(buf);\n",
    1,
  ],
  [
    'read taken without being called',
    "import * as XLSX from 'xlsx';\nexport const reader = XLSX.read;\n",
    1,
  ],
  [
    "XLSX['read'], a string key",
    "import * as XLSX from 'xlsx';\nexport const wb = XLSX['read'](buf);\n",
    1,
  ],
  [
    'read destructured from the namespace',
    "import * as XLSX from 'xlsx';\nexport const { read } = XLSX;\n",
    1,
  ],
  // The other ways in: a deep path (the package has no exports map), and the
  // entry points the types leave out.
  [
    'XLSX.read on a deep xlsx path',
    "import * as XLSX from 'xlsx/xlsx.mjs';\nexport const wb = XLSX.read(buf);\n",
    1,
  ],
  [
    'import { read } on a deep xlsx path',
    "import { read } from 'xlsx/dist/xlsx.full.min.js';\nexport const wb = read(buf);\n",
    1,
  ],
  [
    'readFileSync, the untyped alias of readFile',
    "import * as XLSX from 'xlsx';\nexport const wb = XLSX.readFileSync('in.xlsx');\n",
    1,
  ],
  [
    'parse_xlscfb, the untyped CFB parser',
    "import * as XLSX from 'xlsx';\nexport const wb = XLSX.parse_xlscfb(cfb);\n",
    1,
  ],
  [
    'parse_zip, the untyped ZIP parser',
    "import * as XLSX from 'xlsx';\nexport const wb = XLSX.parse_zip(zip);\n",
    1,
  ],
  [
    'CFB, the container reader',
    "import * as XLSX from 'xlsx';\nexport const container = XLSX.CFB;\n",
    1,
  ],
  [
    'CFB.read, which reports both members',
    "import * as XLSX from 'xlsx';\nexport const container = XLSX.CFB.read(buf, { type: 'array' });\n",
    2,
  ],
  [
    'import { CFB }',
    "import { CFB } from 'xlsx';\nexport const container = CFB;\n",
    1,
  ],
  // A reader named by a string literal, which ES2022 allows in an import,
  // an export and a destructuring pattern.
  [
    'import { "read" as load }, a string name',
    "import { 'read' as load } from 'xlsx';\nexport const wb = load(buf);\n",
    1,
  ],
  [
    "const { 'read': load } = await import(), a string key",
    "const { 'read': load } = await import('xlsx');\nexport const wb = load(buf);\n",
    1,
  ],
  [
    'a re-export of a string-named reader',
    "export { 'read' as load } from 'xlsx';\n",
    1,
  ],
  // A specifier written as a template literal with no substitution is the same
  // string as a plain one.
  [
    'read on an await import() of a template-literal specifier',
    'const XLSX = await import(`xlsx`);\nexport const wb = XLSX.read(buf);\n',
    1,
  ],
  [
    'read on a require() of a template-literal specifier',
    'const XLSX = require(`xlsx`);\nexport const wb = XLSX.read(buf);\n',
    1,
  ],
  // The DOM readers: sheet_add_dom runs fuzzynum on each cell's text, and
  // table_to_sheet and table_to_book go through it.
  [
    'utils.table_to_sheet on a namespace import',
    "import * as XLSX from 'xlsx';\nexport const ws = XLSX.utils.table_to_sheet(el);\n",
    1,
  ],
  [
    'utils.table_to_book on the await import() binding',
    "const XLSX = await import('xlsx');\nexport const wb = XLSX.utils.table_to_book(el);\n",
    1,
  ],
  [
    'utils.sheet_add_dom on a namespace import',
    "import * as XLSX from 'xlsx';\nexport const ws = XLSX.utils.sheet_add_dom(sheet, el);\n",
    1,
  ],
  [
    'utils.table_to_book on a named utils import',
    "import { utils } from 'xlsx';\nexport const wb = utils.table_to_book(el);\n",
    1,
  ],
  [
    'table_to_sheet destructured from utils',
    "import * as XLSX from 'xlsx';\nexport const { table_to_sheet } = XLSX.utils;\n",
    1,
  ],
  // The over-reach, pinned: in a file that loads xlsx, any member or
  // destructured key named like a reader is flagged, even another module's.
  [
    "fs.readFileSync in a file that loads xlsx (another module's reader)",
    "import * as XLSX from 'xlsx';\nimport fs from 'node:fs';\nexport const all = [XLSX, fs.readFileSync('a.txt')];\n",
    1,
  ],
  [
    "fsp.readFile in a file that loads xlsx (another module's reader)",
    "import * as XLSX from 'xlsx';\nimport fsp from 'node:fs/promises';\nexport const all = [XLSX, await fsp.readFile('a.txt')];\n",
    1,
  ],
  [
    'readFileSync destructured from fs in a file that loads xlsx',
    "import * as XLSX from 'xlsx';\nimport fs from 'node:fs';\nexport const { readFileSync } = fs;\nexport const x = XLSX;\n",
    1,
  ],
  // Handing a reader on, so a file that never imports xlsx can use it.
  ['re-export of read', "export { read } from 'xlsx';\n", 1],
  [
    'a renamed re-export of readFile',
    "export { readFile as load } from 'xlsx';\n",
    1,
  ],
  ['export * from xlsx', "export * from 'xlsx';\n", 1],
  ['export * as ns from xlsx', "export * as XLSX from 'xlsx';\n", 1],
];

// [label, code]
const CLEAN = [
  [
    'writing through a namespace import',
    "import * as XLSX from 'xlsx';\nexport const save = (wb) => XLSX.writeFile(wb, 'out.xlsx');\n",
  ],
  [
    'writing through await import(), as the export modules do',
    "const XLSX = await import('xlsx');\nconst wb = XLSX.utils.book_new();\nXLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['a']]), 'S');\nXLSX.writeFile(wb, 'out.xlsx');\n",
  ],
  [
    'named writers and utils',
    "import { utils, writeFile, write } from 'xlsx';\nexport const all = [utils, writeFile, write];\n",
  ],
  [
    'converting a sheet already in memory',
    "import * as XLSX from 'xlsx';\nexport const rows = (ws) => XLSX.utils.sheet_to_json(ws);\n",
  ],
  [
    'a member whose name only starts with read',
    "import * as XLSX from 'xlsx';\nexport const all = [XLSX.readable, XLSX.reader];\n",
  ],
  [
    'a member whose name only ends with read',
    "import * as XLSX from 'xlsx';\nexport const all = [XLSX.thread, XLSX.unread];\n",
  ],
  [
    'a .read() call in a file that does not load xlsx',
    "import fs from 'node:fs';\nexport const all = [fs.readFileSync('a'), stream.read(), { read }];\n",
  ],
  [
    'an object literal key named read next to an xlsx import',
    "import * as XLSX from 'xlsx';\nexport const opts = { read: true, XLSX };\n",
  ],
  [
    // A limit, pinned: a computed key that is a variable is not resolved, so
    // `XLSX[read]` is not told from `XLSX[method]`.
    'a computed key that is a variable named read',
    "import * as XLSX from 'xlsx';\nconst read = 'writeFile';\nexport const wb = XLSX[read](wb, 'out.xlsx');\n",
  ],
  [
    // A limit, pinned: a template with a substitution is a specifier built at
    // run time, so the file is not seen as loading xlsx.
    'read on an await import() of a template with a substitution',
    'const XLSX = await import(`xlsx${suffix}`);\nexport const wb = XLSX.read(buf);\n',
  ],
  [
    'read on an await import() of a template naming another module',
    'const X = await import(`xlsx-reader`);\nexport const wb = X.read(buf);\n',
  ],
  [
    'read from a module whose name only starts with xlsx',
    "import { read } from 'xlsx-reader';\nexport const all = read;\n",
  ],
  [
    'read from a scoped package that ends in xlsx',
    "import { read } from '@scope/xlsx';\nexport const all = read;\n",
  ],
  [
    'read from a local file named xlsx',
    "import { read } from './xlsx.js';\nexport const all = read;\n",
  ],
];

// Type-only imports and exports are erased at compile time: they load nothing.
const CLEAN_TS = [
  [
    'a type-only namespace import next to an unrelated .read()',
    "import type * as XLSX from 'xlsx';\nexport const first = (r: { read(): string }, ws: XLSX.WorkSheet) => [r.read(), ws];\n",
  ],
  [
    'a type-only import of a reader name',
    "import type { read } from 'xlsx';\nexport type Reader = typeof read;\n",
  ],
  [
    'an inline type-only import of a reader name',
    "import { type read, utils } from 'xlsx';\nexport type Reader = typeof read;\nexport const u = utils;\n",
  ],
  [
    'a type-only re-export of a reader name',
    "export type { read } from 'xlsx';\n",
  ],
  [
    'an inline type-only re-export of a reader name',
    "export { type read, utils } from 'xlsx';\n",
  ],
  ['a type-only export * from xlsx', "export type * from 'xlsx';\n"],
];

describe.each(LOCATIONS)('eslint xlsx guard: %s', (_location, file) => {
  it.each(FLAGGED)(
    'flags %s',
    async (_label, code, count) => {
      expect(await restrictedSyntaxIds(file, code)).toEqual(times(count));
    },
    60_000,
  );

  it.each(CLEAN)(
    'passes %s',
    async (_label, code) => {
      expect(await restrictedSyntaxIds(file, code)).toEqual([]);
    },
    60_000,
  );
});

// [label, code, number of reports]. A limit, pinned: an import whose specifiers
// are all inline `type` modifiers is still a value import declaration, so it
// loads xlsx as far as the rule can tell. `import type` is the way to say a
// file loads nothing.
const FLAGGED_TS = [
  [
    'an import with only inline type specifiers still loads xlsx',
    "import { type WorkBook } from 'xlsx';\nimport fs from 'node:fs';\nexport const text = fs.readFileSync('a.txt');\nexport type Book = WorkBook;\n",
    1,
  ],
];

describe.each(TS_LOCATIONS)(
  'eslint xlsx guard, types: %s',
  (_location, file) => {
    it.each(FLAGGED_TS)(
      'flags %s',
      async (_label, code, count) => {
        expect(await restrictedSyntaxIds(file, code)).toEqual(times(count));
      },
      60_000,
    );

    it.each(CLEAN_TS)(
      'passes %s',
      async (_label, code) => {
        expect(await restrictedSyntaxIds(file, code)).toEqual([]);
      },
      60_000,
    );
  },
);

/*
 * Test code is exempt: it may read a workbook it just wrote, and it mocks
 * xlsx. The exemption is by path (a __tests__ folder, *.test.* and *.spec.*),
 * so a helper that sits in a __tests__ folder is exempt too. e2e/ is exempt for
 * another reason: no `files` pattern of the xlsx blocks matches it, so it
 * needs no ignore. It has its own cases below, with a helper that no ignore
 * pattern covers.
 */
const EXEMPT_CODE =
  "import * as XLSX from 'xlsx';\nimport { readFile } from 'xlsx';\nconst { read } = await import('xlsx');\nexport const wbs = [XLSX.read(buf), readFile('in.xlsx'), read(buf)];\n";

const EXEMPT_FILES = [
  'src/__tests__/utils/x.test.ts',
  'src/__tests__/helpers/x.ts',
  'src/components/PanelPrefsModal/__tests__/x.test.tsx',
  'src/hooks/__tests__/x.ts',
  'src/utils/x.test.ts',
  'src/utils/x.spec.ts',
  'api/__tests__/x.test.ts',
  'api/__tests__/helpers.ts',
  'api/cron/x.test.ts',
  'scripts/_lib/x.test.mjs',
  'scripts/_lib/x.test.ts',
];

// Outside the xlsx blocks' `files`, so no ignore pattern is involved: the
// helper matches none of XLSX_EXEMPT, and only the `files` keep it out.
const E2E_FILES = ['e2e/x.spec.ts', 'e2e/helpers/x.ts'];

describe('eslint xlsx guard: test code is exempt', () => {
  it('flags the same code in production code (so the cases below prove something)', async () => {
    expect(await restrictedSyntaxIds('src/utils/x.ts', EXEMPT_CODE)).toEqual(
      times(3),
    );
  }, 60_000);

  it.each(EXEMPT_FILES)(
    '%s is not flagged',
    async (file) => {
      expect(await restrictedSyntaxIds(file, EXEMPT_CODE)).toEqual([]);
    },
    60_000,
  );
});

describe('eslint xlsx guard: e2e/ is outside the rule', () => {
  it.each(E2E_FILES)(
    '%s is not flagged',
    async (file) => {
      expect(await restrictedSyntaxIds(file, EXEMPT_CODE)).toEqual([]);
    },
    60_000,
  );
});

/*
 * The files that use xlsx today. They write workbooks and must stay clean, so
 * a rule that over-reaches fails here before it fails the gate.
 */
describe('eslint xlsx guard: the real xlsx files lint clean', () => {
  it.each([
    'src/utils/export/exportPnLComparison.ts',
    'src/utils/export/exportBWBComparison.ts',
    'src/utils/export/helpers.ts',
  ])(
    '%s',
    async (file) => {
      const code = readFileSync(path.join(ROOT, file), 'utf8');
      // Still an xlsx user, so a refactor away from xlsx can't make this vacuous.
      expect(code).toMatch(/['"]xlsx['"]/);
      expect(await restrictedSyntaxIds(file, code)).toEqual([]);
    },
    60_000,
  );
});

/*
 * Flat config replaces a rule's options instead of merging them, so a block
 * added after these that sets no-restricted-syntax or no-restricted-imports
 * for the same files would switch the xlsx rule, or an older restriction, off
 * without a lint error. This reads the resolved config, so the failure names
 * the rule.
 */
const XLSX_SELECTOR_SHAPES = [
  /^ImportDeclaration.* > ImportSpecifier/,
  /^ExportNamedDeclaration.* > ExportSpecifier/,
  /^ExportAllDeclaration/,
  /MemberExpression\[computed=false\]/,
  /MemberExpression\[computed=true\]/,
  /ObjectPattern > Property/,
];

const SCRIPTS_SELECTOR_SHAPES = [
  /^ImportExpression > Literal\[/,
  /^ImportExpression > TemplateLiteral\[/,
  /^TSImportType > Literal\[/,
];

const selectorsOf = (entries) => entries.map((entry) => entry.selector);

describe('eslint xlsx guard survives config merging', () => {
  it.each([
    ...LOCATIONS,
    ['api/cron', 'api/cron/x.ts'],
    ['api/ top level', 'api/x.ts'],
  ])(
    '%s resolves to the xlsx selectors at error severity',
    async (_location, file) => {
      const { severity, entries } = await resolvedSyntaxRule(file);
      expect(severity).toBe(2);
      expect(selectorsOf(entries.filter(isXlsxEntry))).toEqual(
        XLSX_SELECTOR_SHAPES.map((shape) => expect.stringMatching(shape)),
      );
    },
    60_000,
  );

  it.each(LOCATIONS)(
    '%s: every xlsx entry names both advisories and audit-ci.jsonc',
    async (_location, file) => {
      const { entries } = await resolvedSyntaxRule(file);
      const xlsxEntries = entries.filter(isXlsxEntry);
      expect(xlsxEntries).not.toHaveLength(0);
      for (const { message } of xlsxEntries) {
        for (const text of [...ADVISORIES, 'audit-ci.jsonc']) {
          expect(message).toContain(text);
        }
      }
    },
    60_000,
  );

  it.each([['api/_lib/x.ts'], ['api/cron/x.ts'], ['api/x.ts']])(
    '%s keeps the api/ scripts selectors next to the xlsx ones',
    async (file) => {
      const { entries } = await resolvedSyntaxRule(file);
      expect(selectorsOf(entries)).toEqual(
        expect.arrayContaining(
          SCRIPTS_SELECTOR_SHAPES.map((shape) => expect.stringMatching(shape)),
        ),
      );
    },
    60_000,
  );

  it.each([['api/__tests__/x.test.ts'], ['api/__tests__/helpers.ts']])(
    '%s keeps the api/ scripts selectors and carries no xlsx selector',
    async (file) => {
      const { severity, entries } = await resolvedSyntaxRule(file);
      expect(severity).toBe(2);
      expect(entries.filter(isXlsxEntry)).toEqual([]);
      expect(selectorsOf(entries)).toEqual(
        expect.arrayContaining(
          SCRIPTS_SELECTOR_SHAPES.map((shape) => expect.stringMatching(shape)),
        ),
      );
    },
    60_000,
  );

  it.each(
    [
      ...EXEMPT_FILES.filter((file) => !file.startsWith('api/')),
      ...E2E_FILES,
    ].map((f) => [f]),
  )(
    '%s carries no xlsx selector',
    async (file) => {
      const { entries } = await resolvedSyntaxRule(file);
      expect(entries.filter(isXlsxEntry)).toEqual([]);
    },
    60_000,
  );

  it.each([['src/utils/x.ts'], ['src/utils/export/x.ts'], ['src/types/x.ts']])(
    '%s keeps the browser-must-not-import-api/ guard',
    async (file) => {
      const { rules } = await eslint.calculateConfigForFile(
        path.join(ROOT, file),
      );
      const [importsSeverity, importsOptions] = rules['no-restricted-imports'];
      expect(importsSeverity).toBe(2);
      expect(
        importsOptions.patterns.some(({ regex }) =>
          new RegExp(regex, 'u').test('../../api/_lib/x'),
        ),
      ).toBe(true);
      expect(rules['import-x/no-restricted-paths'][0]).toBe(2);
      expect(rules['import-x/extensions'][0]).toBe(2);
    },
    60_000,
  );

  it('src/components keeps the browser-must-not-import-api/ guard', async () => {
    const { rules } = await eslint.calculateConfigForFile(
      path.join(ROOT, 'src/components/X/x.tsx'),
    );
    expect(rules['import-x/no-restricted-paths'][0]).toBe(2);
  }, 60_000);

  it.each([['api/_lib/x.ts'], ['api/cron/x.ts'], ['api/__tests__/x.test.ts']])(
    '%s keeps the no-scripts import patterns',
    async (file) => {
      const { rules } = await eslint.calculateConfigForFile(
        path.join(ROOT, file),
      );
      const [severity, options] = rules['no-restricted-imports'];
      expect(severity).toBe(2);
      expect(
        options.patterns.some(({ regex }) =>
          new RegExp(regex, 'iu').test('../../scripts/x.js'),
        ),
      ).toBe(true);
    },
    60_000,
  );

  it.each([['scripts/_lib/x.mjs'], ['scripts/x.ts']])(
    '%s keeps the scripts block',
    async (file) => {
      const { rules, languageOptions } = await eslint.calculateConfigForFile(
        path.join(ROOT, file),
      );
      // The scripts block turns these off; a later block must not undo it.
      expect(rules['@typescript-eslint/no-explicit-any'][0]).toBe(0);
      expect(rules['@typescript-eslint/no-unused-expressions'][0]).toBe(0);
      expect(languageOptions.globals.process).toBeDefined();
    },
    60_000,
  );
});
