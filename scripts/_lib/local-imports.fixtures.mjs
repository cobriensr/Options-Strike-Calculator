/**
 * What a script needs to load, for the tests of scripts that must run where
 * there is no node_modules or no repo: the push scan's file list
 * (private-content.hook.test.mjs) and the gate's CLI (gate-plan.test.mjs). Not
 * itself a test file; vitest only collects *.test.mjs.
 *
 * It is not import-closure.mjs, which reads the text with a regex and follows
 * relative imports only: this one parses, reports packages and fails closed.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

/** True for `import(...)` and `require(...)`. */
const isModuleCall = (node) =>
  node.expression.kind === ts.SyntaxKind.ImportKeyword ||
  (ts.isIdentifier(node.expression) && node.expression.text === 'require');

/**
 * The module specifiers a source names, in source order, read with the
 * TypeScript parser (so a comment or a string that looks like an import is
 * not one, and a `/*` inside a string hides nothing): static imports and
 * re-exports, side-effect imports, `import('<x>')` and `require('<x>')`. It
 * fails closed: a computed argument, or `createRequire` (whose `require` this
 * cannot tell from any other call), throws, because no list of files could
 * follow it.
 *
 * @param {string} file Its name, for the errors.
 * @param {string} source
 * @returns {string[]}
 */
export function importSpecifiers(file, source) {
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  );
  const specifiers = [];
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && isModuleCall(node)) {
      const [argument] = node.arguments;
      if (argument === undefined || !ts.isStringLiteralLike(argument)) {
        throw new Error(
          `${file} names a module by a computed name, which no list of files could follow`,
        );
      }
      specifiers.push(argument.text);
    } else if (ts.isIdentifier(node) && node.text === 'createRequire') {
      throw new Error(
        `${file} uses createRequire, whose requires no list of files could follow`,
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
}

/**
 * What `entry` imports, directly or through another module. A relative
 * specifier that names no file throws.
 *
 * @param {string} root
 * @param {string} entry Repo-relative, with forward slashes, as `files` are.
 * @returns {{ files: string[], packages: string[] }} `files` are the local
 *   ones. `packages` has a `<file> imports <specifier>` for each that is
 *   neither a `node:` builtin nor a relative path, which a folder with no
 *   node_modules lacks.
 */
export function localImportClosure(root, entry) {
  const seen = new Set();
  const packages = [];
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop();
    const source = readFileSync(path.join(root, file), 'utf8');
    for (const specifier of importSpecifiers(file, source)) {
      if (specifier.startsWith('node:')) continue;
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
        packages.push(`${file} imports ${specifier}`);
        continue;
      }
      const target = path.posix.join(path.posix.dirname(file), specifier);
      if (!existsSync(path.join(root, target))) {
        throw new Error(`${file} imports ${specifier}: no file ${target}`);
      }
      if (!seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return { files: [...seen], packages };
}
