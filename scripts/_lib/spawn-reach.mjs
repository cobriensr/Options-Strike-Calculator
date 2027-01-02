/**
 * Which spawn tests run a script that reaches a changed file. A spawn test runs
 * a repo script as a child process, and Vitest's import graph stops at the
 * spawn, so the graph alone selects no test for a change to the script or to a
 * file it imports. This module adds that link.
 *
 * What a test runs is the scripts its source and its fixture modules name in a
 * quoted string, plus what DECLARED_SPAWNS adds for it (a hook, and the scripts
 * the hook runs, or a script no quoted name shows). Each is followed through
 * its imports with `walkImports`.
 *
 * Limits: a script name built at run time is not found; a script that a run
 * script itself starts, rather than imports, is not followed; out of a hook,
 * only a `.mjs` script it runs from beside its own folder
 * (`$(dirname "$0")/../`) is followed; a test file a child runs is not
 * followed (spawn-closure-guard.test.mjs lists the limits of the text scan);
 * and a data file that a run script reads is not followed. A RULES row names
 * the tests for one, and `scriptsRunAllReason` (gate-select.mjs) runs
 * everything for one in the `scripts` area that no row names.
 *
 * Node builtins and import-closure.mjs only, and nothing that starts a process,
 * so the test selection can load it.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { walkImports, withoutCommentLines } from './import-closure.mjs';

/** A script a child can run, and one `walkImports` can read for imports. */
export const SCRIPT_NAME = /\.(?:mjs|cjs|js|mts|ts|tsx)$/;
/** A test file by its name. */
const TEST_FILE = /\.(?:test|spec)\.\w+$/;
/** A quoted string: single, double or backtick, ending on its own line. */
export const QUOTED_STRING = /'([^'\r\n]*)'|"([^"\r\n]*)"|`([^`\r\n]*)`/g;
/** Where a word ends inside a quoted string: a command line, a flag, a path list. */
const WORD_BREAK = /[\s:,()=;|&<>]+/;
/** A module of shared test helpers by its name: `demo.fixtures.mjs`. */
const FIXTURES_MODULE = /\.fixtures\.\w+$/;
/** A script a hook runs from the folder beside its own. */
const BESIDE_THE_HOOK = /\$\(dirname "\$0"\)\/\.\.\/(scripts\/[\w./-]+\.mjs)/g;

/**
 * The script files of a tree: every file under scripts/ and .githooks/ with a
 * script extension, repo-relative, sorted. A test file is not one: a test that
 * names another test file passes it to a nested Vitest run or quotes it in a
 * message, and the fixture sources a test holds read as imports that name no
 * file.
 *
 * @param {string} root
 * @returns {string[]}
 */
export function scriptFilesOf(root) {
  return ['scripts', '.githooks']
    .filter((dir) => existsSync(path.join(root, dir)))
    .flatMap((dir) =>
      readdirSync(path.join(root, dir), { recursive: true }).map(
        (entry) => `${dir}/${entry.replaceAll('\\', '/')}`,
      ),
    )
    .filter(
      (file) =>
        SCRIPT_NAME.test(file) &&
        !TEST_FILE.test(file) &&
        !file.includes('/node_modules/'),
    )
    .sort();
}

/**
 * The script files a test's source names in a quoted string: a word of the
 * string that ends in a script extension, and is, or ends with, the end of a
 * script's path (`'run.mjs'`, `'../run.mjs'`, `'scripts\\run.mjs'`,
 * `node scripts/run.mjs`, `${ROOT}/scripts/run.mjs`). Comment lines are
 * skipped. Sorted, each once.
 *
 * @param {string} source
 * @param {string[]} scriptFiles
 * @returns {string[]}
 */
export function spawnedScriptsOf(source, scriptFiles) {
  const named = new Set();
  for (const match of withoutCommentLines(source).matchAll(QUOTED_STRING)) {
    const text = (match[1] ?? match[2] ?? match[3] ?? '').replaceAll(
      /\\+/g,
      '/',
    );
    for (const word of text.split(WORD_BREAK)) {
      if (!SCRIPT_NAME.test(word)) continue;
      const tail = word.replace(/^(?:\.{1,2}\/)+/, '');
      for (const file of scriptFiles) {
        if (
          file === tail ||
          file.endsWith(`/${tail}`) ||
          word.endsWith(`/${file}`)
        ) {
          named.add(file);
        }
      }
    }
  }
  return [...named].sort();
}

/**
 * The fixture modules a test's own imports reach: the files named
 * `*.fixtures.<ext>`. A helper a test shares with others can start the child, so
 * the script's name is in the helper and not in the test.
 *
 * @param {string} root
 * @param {string} test Repo-relative.
 * @returns {string[]}
 */
export function fixtureModulesOf(root, test) {
  return walkImports(root, [test]).reached.filter((file) =>
    FIXTURES_MODULE.test(file),
  );
}

/**
 * The scripts a hook runs from the folder beside its own,
 * `$(dirname "$0")/../scripts/x.mjs`, comment lines left out. A path relative to
 * the repo the hook runs in is not one: that repo is the test's scratch repo,
 * and a test that copies a script there names it. Sorted, each once.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function hookScriptsOf(text) {
  const code = text
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  const scripts = [...code.matchAll(BESIDE_THE_HOOK)].map((match) => match[1]);
  return [...new Set(scripts)].sort();
}

const PRE_COMMIT = Object.freeze(['.githooks/pre-commit']);
const PRE_PUSH = Object.freeze(['.githooks/pre-push']);

/**
 * The hooks and scripts a test runs that no quoted name in it or in its fixture
 * modules shows. An entry under .githooks/ stands for the hook file and every
 * script the hook runs from beside its folder.
 *
 * @type {Readonly<Record<string, readonly string[]>>}
 */
export const DECLARED_SPAWNS = Object.freeze({
  // initRepo (review-gate.fixtures.mjs) points a scratch repo's core.hooksPath
  // at .githooks, so its commits run pre-commit.
  'scripts/_lib/format-staged.test.mjs': PRE_COMMIT,
  // Commits in a repo from initRepo, and pushes from one.
  'scripts/_lib/full-gate-gh.test.mjs': Object.freeze([
    ...PRE_COMMIT,
    ...PRE_PUSH,
  ]),
  // Commits in a repo from initRepo.
  'scripts/_lib/full-gate-github.test.mjs': PRE_COMMIT,
  // Commits in a repo from initRepo.
  'scripts/_lib/full-gate-record.test.mjs': PRE_COMMIT,
  // Commits in a repo from initRepo.
  'scripts/_lib/full-gate-snapshot.test.mjs': PRE_COMMIT,
  // Commits in a repo from initRepo.
  'scripts/_lib/review-gate.test.mjs': PRE_COMMIT,
  // Commits in a repo from initRepo.
  'scripts/_lib/review-gate.cli.test.mjs': PRE_COMMIT,
  // Commits in a repo from initRepo.
  'scripts/_lib/review-gate.plan.cli.test.mjs': PRE_COMMIT,
  // Commits in a repo from initRepo.
  'scripts/_lib/spec-review-check.cli.test.mjs': PRE_COMMIT,
  // hookedPush (push-repo.fixtures.mjs) pushes through .githooks.
  'scripts/_lib/nightly-push-window.test.mjs': PRE_PUSH,
  // hookedPush (push-repo.fixtures.mjs) pushes through .githooks.
  'scripts/_lib/pre-push.test.mjs': PRE_PUSH,
  // Commits through pre-commit, pushes through pre-push, and runs a copy of
  // the push scan's wrapper.
  'scripts/_lib/private-content.hook.test.mjs': Object.freeze([
    '.githooks/pre-commit',
    '.githooks/pre-push',
    '.githooks/private-content-push.sh',
  ]),
  // Its nested Vitest loads the reporter by the URL chainReporters gives.
  'scripts/_lib/gate-time-limits-reporter.spawn.test.mjs': Object.freeze([
    'scripts/_lib/gate-time-limits-reporter.mjs',
  ]),
});

/**
 * The files a test runs as child processes, or loads by path in one: the
 * scripts that its source and its fixture modules name, and what it declares.
 *
 * @param {string} root
 * @param {string} test Repo-relative.
 * @param {string[]} scriptFiles
 * @returns {string[]}
 */
function runsOf(root, test, scriptFiles) {
  const read = (file) => readFileSync(path.join(root, file), 'utf8');
  const named = [test, ...fixtureModulesOf(root, test)].flatMap((file) =>
    spawnedScriptsOf(read(file), scriptFiles),
  );
  const declared = (DECLARED_SPAWNS[test] ?? []).flatMap((file) =>
    file.startsWith('.githooks/')
      ? [file, ...hookScriptsOf(read(file))]
      : [file],
  );
  return [...new Set([...named, ...declared])];
}

/**
 * The spawn tests that run a script which is, or imports, one of the changed
 * files. Sorted, each once. A caller that must cover a deleted or renamed file
 * has to see that itself, before it calls: nothing reaches a named script or an
 * import that is gone, and a declared hook or a listed test that is gone makes
 * this throw. A declared script, or a script a hook runs, that is gone makes it
 * throw too, unless an earlier script of that test has already reached a
 * changed file.
 *
 * @param {string} root
 * @param {string[]} spawnTests Repo-relative test files.
 * @param {string[]} changed Repo-relative paths, forward slashes.
 * @returns {string[]}
 */
export function spawnTestsReaching(root, spawnTests, changed) {
  const wanted = new Set(changed);
  const scriptFiles = scriptFilesOf(root);
  /** One walk per script: many tests run the same ones. */
  const walks = new Map();
  const reaches = (script) => {
    if (!walks.has(script)) {
      walks.set(script, walkImports(root, [script]).reached);
    }
    return walks.get(script).some((file) => wanted.has(file));
  };
  return [...new Set(spawnTests)]
    .filter((test) => runsOf(root, test, scriptFiles).some(reaches))
    .sort();
}
