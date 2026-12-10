import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

/**
 * The import walker shared by the two tests that read the real import graph of
 * api/ and src/: eslint-api-src-scope.test.mjs (which src/ files api/ reaches)
 * and import-cycles.test.mjs (whether any files import each other in a loop).
 * Both care about what Node and Vite load at runtime, so both read value
 * imports only.
 */

/**
 * Relative specifiers of the file's value imports, re-exports and dynamic
 * `import('…')` calls with a string-literal argument, wherever they sit in
 * the file (an import() usually sits inside a function). `import type`,
 * `export type … from` and type-position `import('…')` types are skipped:
 * they're erased at compile time, so they never reach Node's resolver. A
 * computed specifier can't be resolved statically and is skipped too.
 */
export function relativeValueImports(file) {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
  );
  const specs = [];
  const visit = (node) => {
    let spec;
    if (ts.isImportDeclaration(node)) {
      if (node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword)
        spec = node.moduleSpecifier;
    } else if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly) spec = node.moduleSpecifier;
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      spec = node.arguments[0];
    }
    if (
      spec != null &&
      ts.isStringLiteralLike(spec) &&
      spec.text.startsWith('.')
    ) {
      specs.push(spec.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specs;
}

/**
 * The .ts/.tsx file a relative specifier resolves to, or undefined. A `.js`,
 * `.ts` or `.tsx` suffix is dropped first (tsconfig.api.json sets
 * allowImportingTsExtensions), then x.ts, x.tsx, x/index.ts and x/index.tsx
 * are tried. The `index.tsx` form is what the component folders use, so
 * `import X from '.'` in a sibling file resolves to the folder's index.tsx.
 *
 * A specifier that is `.` or `..`, or ends in `/`, `/.` or `/..`, names a
 * folder, and TypeScript tries only the folder's index.ts and index.tsx for it.
 * So `'.'` from Foo/Panel.tsx resolves to Foo/index.tsx, never to a sibling
 * Foo.tsx, and to nothing when the folder has no index.
 */
export function resolveRelative(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  const stem = base.replace(/\.(js|ts|tsx)$/, '');
  const indexFiles = [
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ];
  const namesFolder = /(^|\/)\.{1,2}$|\/$/.test(spec);
  const candidates = namesFolder
    ? indexFiles
    : [`${stem}.ts`, `${stem}.tsx`, ...indexFiles];
  return candidates.find((candidate) => {
    try {
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}
