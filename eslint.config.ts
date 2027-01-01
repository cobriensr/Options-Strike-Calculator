import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import sonarjs from 'eslint-plugin-sonarjs';
import importX, { createNodeResolver } from 'eslint-plugin-import-x';
import prettier from 'eslint-config-prettier';

// src/ modules that api/ compiles, so they get the `.js` extension rule below:
// four shared folders, plus any file elsewhere in src/ that api/ imports.
// scripts/_lib/eslint-api-src-scope.test.mjs fails when api/ reaches a src/
// file this list misses.
const API_COMPILED_SRC = [
  'src/utils/**/*.ts',
  'src/types/**/*.ts',
  'src/data/**/*.ts',
  'src/constants/**/*.ts',
  'src/components/LotteryFinder/ct-window.ts',
];
const SRC_TESTS = [
  'src/__tests__/**',
  '**/*.test.{ts,tsx}',
  '**/*.spec.{ts,tsx}',
];

// Browser code must not import api/ at runtime. Vite dev serves an import as
// a module at the file's own path, so anything under /api/ goes through the
// dev proxy and hits the e2e specs' page.route('**/api/**') stubs, and the app
// never mounts (docs/superpowers/specs/e2e-ci-repair-2026-10-26.md). CI also
// skips E2E for api/-only changes on the strength of these rules
// (scripts/_lib/eslint-api-guard.test.mjs keeps them honest). `import type`
// and `export type … from` declarations are flagged too; inline
// `import('…')` type references are not, since they're erased. Put shared
// types in src/types/.
const NO_API_MESSAGE =
  'Browser code must not import api/. Move shared code or data into src/.';
// api/ must not import scripts/. Vercel's build runs `tsc --noEmit -p
// tsconfig.api.json`, which includes all of api/ (tests too), and
// .vercelignore strips scripts/ (all but write-build-info.mjs) from the
// upload. Such an import passes locally and fails the deploy with TS2307 (a
// triple-slash reference path, with TS6053); a type-only import fails the same
// way, so none is exempt. Shared test fixtures belong in api/__tests__/
// (scripts/ tests may import them from there).
// Which rule sees which form:
//  - `no-restricted-imports`: import and re-export declarations.
//  - `no-restricted-syntax`: what it does not see, a dynamic import(), a
//    template-literal import() and an import type (`typeof import('x')`).
//  - `@typescript-eslint/triple-slash-reference`: `/// <reference path>`. The
//    recommended preset turns the rule on, and its default `path: 'never'`
//    forbids path references.
// Flat config replaces a rule's options instead of merging them, so a later
// block that sets these rules for api/ files would switch part of the guard
// off. Its block therefore sits after every other block that can match api/
// (the xlsx block that follows it repeats these selectors, see
// XLSX_SELECTORS), and scripts/_lib/eslint-api-guard.test.mjs checks the
// resolved config and lints each form.
// A regex can't resolve a path, so the rule is a pattern: a `scripts` segment
// whose previous segment, skipping `.` and empty ones, is `..`. Normalizing a
// path cancels each `dir/..` pair and drops each `.`, so a named folder right
// before `scripts` stays in the path; only a `..` there can land on the
// top-level scripts/. `../../scripts/x`, `./../../scripts/x` and
// `../_lib/../../scripts/x` all match. It also matches a `..` that lands inside
// api/ (`../scripts/x` from api/cron/), so a real api/**/scripts/ folder would
// be flagged; none exists. `scripts-foo`, `./scripts-registry.js` and
// `./scripts/x` (below the importing file) don't match.
// A template literal is matched on its first quasi (`../../scripts/${x}`). tsc
// doesn't resolve one with a substitution, but Vercel's runtime has no
// scripts/ either.
// This lint rule is the early, readable failure. The check that follows the
// real resolver over everything .vercelignore strips, from api/ and src/ alike,
// is scripts/_lib/vercel-build-file-set.test.mjs.
// The match is case-insensitive: a Windows or macOS checkout resolves
// `../Scripts/x` to the real folder, so the local build passes. The
// no-restricted-imports pattern says so with `caseSensitive: false` (the
// rule's default, spelled out) and the esquery regexes carry the `i` flag.
const NO_SCRIPTS_MESSAGE =
  'api/ must not import scripts/: .vercelignore strips scripts/ from the Vercel build, so tsc -p tsconfig.api.json fails there (TS2307). Put shared code or test fixtures under api/.';
const SCRIPTS_SPECIFIER = String.raw`^(?:.*/)?\.\./(?:\.?/)*scripts(?:/|$)`;
// The same regex as an esquery attribute value, where `/` must be escaped.
const SCRIPTS_SPECIFIER_ESQUERY = `/${SCRIPTS_SPECIFIER.replaceAll('/', '\\/')}/i`;
const NO_SCRIPTS_SELECTORS = [
  {
    selector: `ImportExpression > Literal[value=${SCRIPTS_SPECIFIER_ESQUERY}]`,
    message: NO_SCRIPTS_MESSAGE,
  },
  {
    selector: `ImportExpression > TemplateLiteral[quasis.0.value.cooked=${SCRIPTS_SPECIFIER_ESQUERY}]`,
    message: NO_SCRIPTS_MESSAGE,
  },
  {
    // An import type, `typeof import('../../scripts/x.js')` or
    // `import('../../scripts/x.js').T`: tsc resolves it, so it fails the
    // Vercel build like an import does. The specifier is the node's
    // `source`, a direct Literal child (typescript-eslint 8.60; the old
    // `argument` wrapper is only a deprecated alias that is not traversed).
    // Direct, so a scripts/ path in a type argument (a string literal type
    // tsc never resolves) is not flagged.
    selector: `TSImportType > Literal[value=${SCRIPTS_SPECIFIER_ESQUERY}]`,
    message: NO_SCRIPTS_MESSAGE,
  },
];
const noScriptsImportsFromApi = {
  'no-restricted-imports': [
    'error',
    {
      patterns: [
        {
          regex: SCRIPTS_SPECIFIER,
          caseSensitive: false,
          message: NO_SCRIPTS_MESSAGE,
        },
      ],
    },
  ],
  'no-restricted-syntax': ['error', ...NO_SCRIPTS_SELECTORS],
};

// xlsx (SheetJS) stays write-only. audit-ci.jsonc allowlists two advisories
// for xlsx 0.18.5, GHSA-4r6h-8v6p-xvw6 (prototype pollution) and
// GHSA-5pgg-2g8v-p4x9 (ReDoS), on the argument that both need xlsx to parse an
// attacker's file and this repo only writes them (owner decision, 2026-12-16:
// keep 0.18.5, and enforce the argument here). These selectors fail non-test
// code in src/, api/ and scripts/ that reaches a reading entry point.
// scripts/_lib/eslint-xlsx-guard.test.mjs lints each form.
//  - The entry points are `read` and `readFile` (the typed ones), plus what
//    the package exports at run time without typing it: `readFileSync` (an
//    alias of readFile), `parse_xlscfb` and `parse_zip` (parse a container
//    into a workbook) and `CFB` (typed `any`; its `read` and `parse` parse a
//    container). The DOM readers `utils.table_to_sheet`, `table_to_book` and
//    `sheet_add_dom` are in too: they take a DOM table, but each cell's text
//    goes through `fuzzynum`, whose regex 0.20.2 rewrote for CVE-2024-22363
//    (the ReDoS), so they parse untrusted text. Left out:
//    `utils.sheet_to_*` (convert a sheet already in memory), `stream.*`
//    (output streams), `SSF` and `utils.format_cell` (number formats: 0.20.2
//    also rewrote SSF's `closeparen`, but that runs on a cell's format string,
//    and the exporters set none) and `set_fs`/`set_cptable`.
//  - The package has no `exports` map, so a deep path such as `xlsx/xlsx.mjs`
//    resolves too. The module regex matches `xlsx` and `xlsx/...`, not
//    `xlsx-foo`. `\x2f` is a `/`: a bare `/` would end the regex, and
//    `\x2f` skips the `\/` escaping that SCRIPTS_SPECIFIER_ESQUERY does.
//  - A named import of an entry point, and a re-export of one, are flagged
//    where they stand. Every other form is flagged by file: when a file loads
//    xlsx in any way (a value import, `import('xlsx')`, or a call such as
//    `require('xlsx')` that passes the module name, as a string or as a
//    template literal with no substitution), each member access or
//    destructured key that names an entry point is flagged, whatever the
//    binding is called. That covers `XLSX.read(...)`, the binding of `await
//    import('xlsx')`, `import * as X from 'xlsx'; X.read(...)` and
//    `const { read } = await import('xlsx')`. It over-reaches on purpose: in
//    a file that loads xlsx, a `read`, `readFile` or `readFileSync` member or
//    destructured key is flagged even when it belongs to another object
//    (`fs.readFileSync(...)`, `fsp.readFile(...)`, `const { readFileSync } =
//    fs`). Move that code to another module. A type-only import or export
//    (`import type`, `export type`) loads nothing and is skipped. An import
//    whose specifiers are all inline types, `import { type WorkBook } from
//    'xlsx'`, still counts as loading xlsx: use `import type` for types.
//  - Limits: a specifier built at run time (a variable, or a template with a
//    substitution), a computed key that is not a string literal
//    (`X[name]`), and a file that gets xlsx only through another module's
//    loader or re-exported namespace are not seen. This is a tripwire against
//    a plain reader call, not a sandbox.
// Flat config replaces a rule's options instead of merging them, and
// no-restricted-syntax is already set for api/ by the scripts guard above, so
// api/ non-test files get both lists in one block at the end of this file.
const XLSX_READ_MESSAGE =
  "xlsx is write-only here: its allowlisted advisories GHSA-4r6h-8v6p-xvw6 (prototype pollution) and GHSA-5pgg-2g8v-p4x9 (ReDoS) need xlsx to parse attacker-controlled input (a file, or the text of a DOM table), and audit-ci.jsonc accepts them only because no code reads any. Don't call a SheetJS reader (read, readFile, readFileSync, parse_xlscfb, parse_zip, CFB, utils.table_to_sheet, table_to_book, sheet_add_dom). In a file that loads xlsx, a read, readFile or readFileSync member of any other object, such as fs.readFileSync, trips this rule too: move that code to another module. To read spreadsheets, first move off xlsx 0.18.5 and drop the audit-ci.jsonc allowlist entries.";
const XLSX_READERS = [
  'read',
  'readFile',
  'readFileSync',
  'parse_xlscfb',
  'parse_zip',
  'CFB',
  'table_to_sheet',
  'table_to_book',
  'sheet_add_dom',
];
const XLSX_MODULE = String.raw`/^xlsx(?:\x2f|$)/`;
const XLSX_READER = `/^(?:${XLSX_READERS.join('|')})$/`;
const XLSX_FROM = `[source.value=${XLSX_MODULE}]`;
// A template literal with no substitution that spells the module name, as the
// `quasis` and `expressions` of the node at `path` (the node itself, or an
// argument).
const xlsxTemplate = (path: string) =>
  `[${path}expressions.length=0][${path}quasis.0.value.cooked=${XLSX_MODULE}]`;
// A file that loads xlsx at run time (a type-only import loads nothing): a
// value import, import() or a call such as require(), each with the module
// name as a string or as a plain template literal.
const XLSX_FILE = `Program:has(:matches(ImportDeclaration${XLSX_FROM}[importKind!='type'], ImportExpression${XLSX_FROM}, ImportExpression > TemplateLiteral${xlsxTemplate('')}, CallExpression[arguments.0.value=${XLSX_MODULE}], CallExpression${xlsxTemplate('arguments.0.')}))`;
const XLSX_SELECTORS = [
  `ImportDeclaration${XLSX_FROM}[importKind!='type'] > ImportSpecifier[importKind!='type']:matches([imported.name=${XLSX_READER}], [imported.value=${XLSX_READER}])`,
  `ExportNamedDeclaration${XLSX_FROM}[exportKind!='type'] > ExportSpecifier[exportKind!='type']:matches([local.name=${XLSX_READER}], [local.value=${XLSX_READER}])`,
  `ExportAllDeclaration${XLSX_FROM}[exportKind!='type']`,
  `${XLSX_FILE} MemberExpression[computed=false][property.name=${XLSX_READER}]`,
  `${XLSX_FILE} MemberExpression[computed=true][property.value=${XLSX_READER}]`,
  `${XLSX_FILE} ObjectPattern > Property[computed=false]:matches([key.name=${XLSX_READER}], [key.value=${XLSX_READER}])`,
].map((selector) => ({ selector, message: XLSX_READ_MESSAGE }));
// Test code may read what it wrote and mocks xlsx. By path, so a helper in a
// __tests__ folder is exempt too. e2e/ needs no entry: no `files` pattern of
// the xlsx blocks reaches it (the test pins that).
const XLSX_EXEMPT = ['**/__tests__/**', '**/*.test.*', '**/*.spec.*'];
const noApiImportsFromSrc = {
  'import-x/no-restricted-paths': [
    'error',
    {
      basePath: import.meta.dirname,
      zones: [{ target: './src', from: './api', message: NO_API_MESSAGE }],
    },
  ],
};
// no-restricted-paths only sees imports it can resolve, and the default
// resolver can't map `./x.js` to x.ts. `.js` -> `.ts` aliasing is safe
// everywhere. Resolving extension-less paths to .ts/.tsx is not safe in
// API_COMPILED_SRC: the `.js` extension rule would then stop flagging `./x`.
// So those files get the alias only, and an extension-less api/ import there
// (which the extension rule also skips when it is `import type`) is caught by
// matching the import string instead.
const JS_TO_TS = { '.js': ['.ts', '.tsx', '.js'] };

export default [
  {
    ignores: [
      'dist',
      '.vercel',
      'coverage',
      // ml/ (Python) and pine/ (Pine Script): their gate-tiers plans run no
      // JS checks, so CI's ESLint must skip them as the local gate does.
      'ml',
      'pine',
      // Claude Code tooling: agents, hooks, scripts, settings and the periscope
      // skill are tracked, but they sit outside every tsconfig and run on
      // their own (the README there says how to run their tests), so ESLint
      // skips them. Other .claude/ files are gitignored.
      '.claude',
      // Gitignored superpowers working files (subagent handoffs, review
      // scratch). Sessions leave .mjs scripts there that fail lint.
      '.superpowers',
      // Parallel-session git worktrees live under .worktrees/ (gitignored).
      // Each carries its own tsconfig.json, and letting eslint traverse them
      // trips typescript-eslint's "multiple candidate TSConfigRootDirs" error
      // on every file in the repo.
      '.worktrees',
      // Files scripts/sync-deps.mjs moved out of node_modules because a process
      // held them open (gitignored): third-party .js/.mjs that fail lint, and a
      // gate in the main folder runs `eslint .` over them.
      '.npm-ci-moved',
      '.agents/skills',
      '.clone',
      'sidecar',
      'uw-stream',
      // Railway cron service (Python), same pattern as uw-stream.
      'nightly',
      // periscope-scraper service was retired 2026-05-26 but local
      // dist/ + node_modules can linger on dev machines. Keep the
      // root-dir ignore so eslint doesn't choke on the compiled JS.
      'periscope-scraper',
      'playwright-report',
      '.scannerwork',
      // Scratch / debug / spec material — not production code, not
      // shipped to users. Keeps lint focused on src/ + api/ + scripts/.
      'docs',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  sonarjs.configs!.recommended!,
  {
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-hooks/set-state-in-effect': 'off',
      // React 19's react-hooks/refs is too strict for the latest-ref pattern
      // used in long-lived hooks (e.g. useChartAnalysis's 10-min retry loop
      // mirrors props into refs to avoid stale closures). Pattern is correct
      // and widely used; matches the precedent of set-state-in-effect above.
      'react-hooks/refs': 'off',
      'react-refresh/only-export-components': [
        'warn',
        { allowConstantExport: true },
      ],
      // Nested ternaries are idiomatic in JSX/React for conditional rendering
      'sonarjs/no-nested-conditional': 'off',
      // Math.random() for UI IDs is fine — not security-sensitive
      'sonarjs/pseudo-random': 'off',
      'sonarjs/cognitive-complexity': 'off',
      // Callback nesting in hooks is normal React pattern
      'sonarjs/no-nested-functions': 'off',
      // sonarjs 4.2 dropped these from `recommended`. They stay on because
      // each one ran before that upgrade. All but no-commented-code are
      // deprecated in 4.2.3: a version that removes one makes ESLint fail to
      // load this file ("Could not find ..."), and then its line goes.
      'sonarjs/confidential-information-logging': 'error',
      'sonarjs/frame-ancestors': 'error',
      'sonarjs/hidden-files': 'error',
      'sonarjs/no-commented-code': 'error',
      'sonarjs/no-intrusive-permissions': 'error',
      'sonarjs/no-ip-forward': 'error',
      'sonarjs/no-mixed-content': 'error',
      'sonarjs/os-command': 'error',
    },
  },
  // Off until the existing hits are fixed (Phases 2-4 of
  // docs/superpowers/specs/2026-12-02-sonarjs-4.2-adoption-design.md). Take a
  // line out when its hits are gone. scripts/_lib/eslint-sonar-config.test.mjs
  // finds this block by name and lists the same rules.
  {
    name: 'sonarjs/off-until-fixed',
    rules: {
      'sonarjs/prefer-specific-assertions': 'off', // Phase 2
      'sonarjs/explicit-test-skip': 'off', // Phase 3
      'sonarjs/assertions-in-test-cases': 'off', // Phase 4, as are the rest
      'sonarjs/no-trivial-assertions': 'off',
      'sonarjs/hooks-before-test-cases': 'off',
      'sonarjs/no-forced-browser-interaction': 'off',
      'sonarjs/testing-library-query-assertion': 'off',
    },
  },
  // Enforce explicit `.js` extensions on relative imports in files that are
  // part of the api/ Vercel Functions compile graph. Node ESM's strict
  // resolution requires the extension at runtime; TypeScript's `bundler`
  // moduleResolution happily compiles bare imports that then crash in prod.
  // Scope: api/**, plus the src/ modules api/ transitively imports
  // (API_COMPILED_SRC). Frontend-only .tsx files go through Vite, which
  // handles resolution, so they're exempt.
  {
    files: ['api/**/*.ts', ...API_COMPILED_SRC],
    ignores: ['**/*.test.ts', '**/*.test.tsx', '**/__tests__/**'],
    plugins: {
      'import-x': importX,
    },
    rules: {
      'import-x/extensions': [
        'error',
        'ignorePackages',
        { ts: 'never', tsx: 'never', js: 'always', jsx: 'always' },
      ],
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: [...SRC_TESTS, ...API_COMPILED_SRC],
    plugins: { 'import-x': importX },
    settings: {
      'import-x/resolver-next': [
        createNodeResolver({
          extensions: ['.ts', '.tsx', '.mjs', '.cjs', '.js', '.json', '.node'],
          extensionAlias: JS_TO_TS,
        }),
      ],
    },
    rules: noApiImportsFromSrc,
  },
  {
    files: API_COMPILED_SRC,
    ignores: SRC_TESTS,
    plugins: { 'import-x': importX },
    settings: {
      'import-x/resolver-next': [
        createNodeResolver({ extensionAlias: JS_TO_TS }),
      ],
    },
    rules: {
      ...noApiImportsFromSrc,
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { regex: String.raw`^(\.\./)+api(/|$)`, message: NO_API_MESSAGE },
          ],
        },
      ],
    },
  },
  {
    files: ['src/__tests__/**', 'api/__tests__/**', 'e2e/**'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      'sonarjs/no-hardcoded-credentials': 'off',
      'sonarjs/no-clear-text-protocols': 'off',
      'sonarjs/no-hardcoded-ip': 'off',
      'sonarjs/assertions-in-tests': 'off',
      'sonarjs/slow-regex': 'off',
      'sonarjs/cognitive-complexity': 'off',
      'sonarjs/pseudo-random': 'off',
    },
  },
  // Every test file, those beside their code and under scripts/ included.
  {
    files: [
      'src/__tests__/**',
      'api/__tests__/**',
      'e2e/**',
      '**/__tests__/**',
      '**/*.test.{ts,tsx,mjs}',
      '**/*.spec.ts',
    ],
    rules: {
      // Most hits read a fixture value back unchanged, where exact is right.
      'sonarjs/no-floating-point-equality': 'off',
      // A regex DoS needs attacker input. These read repo files and test pages.
      'sonarjs/super-linear-regex': 'off',
      // Style only, and rewriting the cases into it.each finds no bugs.
      'sonarjs/parameterized-tests': 'off',
    },
  },
  // `priceMove === 0` there is a deliberate guard: exact zero means no move,
  // and an epsilon compare would change the score.
  {
    files: ['src/utils/gex-target/scorers.ts'],
    rules: { 'sonarjs/no-floating-point-equality': 'off' },
  },
  // sonarjs 4.2 took this out of `recommended` and stopped skipping files by
  // name, so on every file it flags ordinary source. It matters for e2e:
  // Vitest fails a test file with no tests, but Playwright passes one.
  {
    files: ['**/*.test.{ts,tsx,mjs}', '**/*.spec.ts'],
    rules: { 'sonarjs/no-empty-test-file': 'error' },
  },
  {
    files: ['scripts/**'],
    languageOptions: {
      globals: {
        ...globals.node,
        // Probe scripts use page.evaluate(() => document.querySelector(...))
        // — those callbacks execute in the Playwright browser context, so
        // browser globals are intentional inside them.
        ...globals.browser,
      },
    },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
      // Probe/analysis scripts are throwaway diagnostics, not production code,
      // and are NOT in the tsconfig `include` (src/api/e2e) — so tsc never
      // type-checks them. Casting Neon query results as `any[]` and using bare
      // ternaries (`cond ? a++ : b++`) for quick tallies is fine here; these
      // two rules were the only recurring blockers forcing the gate red on
      // every new probe script.
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-expressions': 'off',
      'sonarjs/no-hardcoded-credentials': 'off',
      'sonarjs/no-clear-text-protocols': 'off',
      'sonarjs/no-hardcoded-ip': 'off',
      'sonarjs/cognitive-complexity': 'off',
      'sonarjs/no-nested-functions': 'off',
      // The periscope probes are manual Playwright runs against a third-party
      // site, not tests; the rule takes any Playwright page for a test.
      'sonarjs/no-fixed-wait-in-tests': 'off',
    },
  },
  // Keep this after every block that can match api/, except the xlsx blocks
  // below, which repeat these selectors (see the comment on
  // noScriptsImportsFromApi). prettier only switches formatting rules off.
  {
    files: ['api/**/*.ts'],
    rules: noScriptsImportsFromApi,
  },
  // The xlsx read guard (see XLSX_SELECTORS). Last, like the block above, and
  // for the same reason: a later block that sets no-restricted-syntax for
  // these files would replace it. api/ non-test files carry the scripts
  // selectors too, because this block replaces the one above for them.
  {
    files: ['src/**/*.{ts,tsx}', 'scripts/**'],
    ignores: XLSX_EXEMPT,
    rules: { 'no-restricted-syntax': ['error', ...XLSX_SELECTORS] },
  },
  {
    files: ['api/**/*.ts'],
    ignores: XLSX_EXEMPT,
    rules: {
      'no-restricted-syntax': [
        'error',
        ...NO_SCRIPTS_SELECTORS,
        ...XLSX_SELECTORS,
      ],
    },
  },
  prettier,
];
