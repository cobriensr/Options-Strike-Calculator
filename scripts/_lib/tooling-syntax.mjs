/**
 * Syntax check of the Claude Code tooling: every hook, script and settings file
 * under `.claude/` that `TOOLING_PATTERNS` names parses. The command is
 * scripts/check-tooling-syntax.mjs. Spec:
 * docs/superpowers/specs/2026-12-28-hooks-gate-area-design.md, Design 2.
 *
 * A typo in a hook can block every session or switch a guard off, and Prettier
 * does not read `.sh` or `.py` files and lets some early errors through, so each
 * kind is parsed by its own tool:
 *
 * - `.sh`: `bash -n`, under the shell the `review:steps` chain runs under
 *   (chain-shell.mjs), never PowerShell's `bash`, which is WSL.
 * - `.mjs`, `.js`, `.cjs`: `node --check`, which catches the early errors
 *   Prettier's parser accepts (`let a; let a;`).
 * - `.py`: Python's `compile()` of the file's bytes, as `python3 -I -S -X utf8`
 *   runs it from a hook, through the same bash so that it finds the same
 *   `python3`. The code goes on stdin, because Git Bash rewrites an argv value
 *   that starts with `/` (.claude/hooks/_hook-lib.sh, note 3). Nothing is
 *   written, so no `__pycache__` appears.
 * - `.json`: `JSON.parse` in this process, on the text read as UTF-8.
 * - Any other extension: no check, and the file is not counted.
 *
 * Every child gets a limit, and one killed at it fails its file by name. A
 * missing interpreter fails each file that needs it, by name; no file is
 * skipped silently. Every message is one line.
 *
 * Node builtins and this folder's gate modules only.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { TOOLING_PATTERNS, matchesPath } from './gate-plan.mjs';
import { git, gitEnv } from './git-run.mjs';

/**
 * How long one child (`bash -n`, `node --check`, a Python compile) may take
 * before it is killed and its file fails. The repo's limit for one child under
 * load (CHILD_TIMEOUT in spawn-timeout.fixtures.mjs): a Windows spawn on a
 * machine other sessions are gating on can take tens of seconds. The git calls
 * have their own, GIT_TIMEOUT_MS.
 */
export const FILE_CHECK_TIMEOUT_MS = 60_000;

/** The kind of check each extension gets. Case-sensitive. */
const CHECKER_BY_EXTENSION = new Map([
  ['.sh', 'bash'],
  ['.mjs', 'node'],
  ['.js', 'node'],
  ['.cjs', 'node'],
  ['.py', 'python'],
  ['.json', 'json'],
]);

/**
 * `compile()` of a file's bytes, which Python decodes as it does when the hook
 * runs: a UTF-8 BOM and a PEP 263 coding line included. A failure prints
 * `<Type>: <msg>` on one line (a SyntaxError adds its line number) and exits 1.
 * `e.msg`, not `str(e)`, because a SyntaxError's own text already carries
 * "(<file>, line <n>)".
 */
const PYTHON_COMPILE = [
  'import sys',
  'path = sys.argv[1]',
  'try:',
  "    with open(path, 'rb') as f:",
  '        source = f.read()',
  "    compile(source, path, 'exec')",
  'except Exception as e:',
  '    is_syntax = isinstance(e, SyntaxError)',
  '    msg = (e.msg if is_syntax and e.msg else str(e)) or type(e).__name__',
  "    msg = msg.replace('\\r', ' ').replace('\\n', ' ')",
  "    line = ' (line %d)' % e.lineno if is_syntax and e.lineno is not None else ''",
  "    print('%s: %s%s' % (type(e).__name__, msg, line))",
  '    sys.exit(1)',
  '',
].join('\n');

/**
 * The check a file gets, by extension.
 *
 * @param {string} filePath
 * @returns {'bash' | 'node' | 'python' | 'json' | null}
 */
export function checkerFor(filePath) {
  return CHECKER_BY_EXTENSION.get(path.posix.extname(filePath)) ?? null;
}

/**
 * The paths a syntax check covers: those that match a TOOLING_PATTERNS entry,
 * have a checker, and have no `tests/` folder in them (a fixture there may be
 * broken on purpose, and CI runs those tests). In input order.
 *
 * @param {string[]} trackedPaths Repo-relative, forward slashes.
 * @returns {string[]}
 */
export function toolingFiles(trackedPaths) {
  return trackedPaths.filter(
    (filePath) =>
      TOOLING_PATTERNS.some((pattern) => matchesPath(filePath, pattern)) &&
      checkerFor(filePath) !== null &&
      !filePath.split('/').slice(0, -1).includes('tests'),
  );
}

/**
 * The paths git lists under `root` that a syntax check covers: the tracked
 * files plus the untracked ones git doesn't ignore (what the gate plans from
 * and the seal records, so a new hook not yet added is checked), without a
 * tracked file that is deleted from the working tree (a deleted file can't go
 * live).
 *
 * @param {string} root
 * @returns {string[]}
 */
export function listToolingFiles(root) {
  const listing = git(
    [
      '-C',
      root,
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
    ],
    gitEnv(),
  );
  // A path with an unmerged index entry is listed once per stage.
  const paths = [...new Set(listing.split('\0').filter((p) => p !== ''))];
  return toolingFiles(paths.filter((p) => existsSync(path.join(root, p))));
}

/**
 * The non-empty lines of a tool's output: carriage returns gone, each line's
 * ends trimmed.
 *
 * @param {string | null | undefined} text
 * @returns {string[]}
 */
function trimmedLines(text) {
  return (text ?? '')
    .replaceAll('\r', '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/**
 * One line from a tool's output: its first non-empty line, '' for none.
 *
 * @param {string | null | undefined} text
 * @returns {string}
 */
function firstLine(text) {
  return trimmedLines(text)[0] ?? '';
}

/**
 * `spawnSync` of one child in `root` with the per-file limit and no shell
 * string: the arguments are an array, so a space or a non-ASCII letter in a
 * path reaches the tool whole.
 */
function run(root, command, args, input) {
  return spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    input,
    timeout: FILE_CHECK_TIMEOUT_MS,
    windowsHide: true,
  });
}

/**
 * The message for a child that did not run to an exit, or null when it did. A
 * spawn ENOENT is the interpreter itself missing (`notFound` names it). A child
 * can exit without reading its stdin, as bash does with no python3 on PATH, and
 * the write then fails (EPIPE on Linux, EOF on Windows) beside an exit status.
 * That child did run, so the caller reads its status.
 */
function spawnFailure(result, notFound) {
  const { error } = result;
  if (error === undefined) return null;
  const pipeClosed = error.code === 'EPIPE' || error.code === 'EOF';
  if (pipeClosed && typeof result.status === 'number') return null;
  if (error.code === 'ETIMEDOUT') {
    return `timed out after ${FILE_CHECK_TIMEOUT_MS / 1000} s`;
  }
  if (error.code === 'ENOENT') return notFound;
  return firstLine(error.message) || String(error.code);
}

/**
 * `bash -n <file>`: the first line of bash's own complaint, without the
 * `<file>: ` it starts with, which formatReport prints already.
 */
function checkBash(root, filePath, shell) {
  const result = run(root, shell, ['-n', filePath]);
  const failure = spawnFailure(result, `bash not found at ${shell}`);
  if (failure !== null) return failure;
  if (result.status === 0) return null;
  // Exit 127 is bash's own "No such file or directory" for the script (a hook
  // removed between the listing and the check): its stderr line says so.
  const line = firstLine(result.stderr);
  const prefix = `${filePath}: `;
  if (line.startsWith(prefix)) return line.slice(prefix.length);
  return line || `exit code ${result.status}`;
}

/**
 * `node --check <file>`: the error line, with the line number from the
 * `<file>:<line>` header node prints first.
 */
function checkNode(root, filePath) {
  const result = run(root, process.execPath, ['--check', filePath]);
  const failure = spawnFailure(result, `node not found at ${process.execPath}`);
  if (failure !== null) return failure;
  if (result.status === 0) return null;
  const lines = trimmedLines(result.stderr);
  const message =
    lines.find((line) => /^\w*Error\b/.test(line)) ??
    lines[0] ??
    `exit code ${result.status}`;
  // An internal frame such as `node:internal/modules/cjs/loader:1568`, printed
  // for a file that is gone, is not a header with a line of the file.
  const header = lines[0]?.startsWith('node:')
    ? null
    : /:(\d+)$/.exec(lines[0] ?? '');
  return header === null ? message : `${message} (line ${header[1]})`;
}

/**
 * Python's `compile()` of the file's bytes, under `python3 -I -S -X utf8`
 * through `shell`, with the code on stdin and the repo-relative path as `$1`.
 */
function checkPython(root, filePath, shell) {
  const result = run(
    root,
    shell,
    ['-c', 'python3 -I -S -X utf8 - "$1"', '_', filePath],
    PYTHON_COMPILE,
  );
  const failure = spawnFailure(result, `bash not found at ${shell}`);
  if (failure !== null) return failure;
  if (result.status === 0) return null;
  if (result.status === 127) return 'python3 not found';
  return (
    firstLine(result.stdout) ||
    firstLine(result.stderr) ||
    `exit code ${result.status}`
  );
}

/**
 * `JSON.parse` of the file as UTF-8. Node 24's message quotes the text, newlines
 * included, so each run of whitespace that holds a newline becomes one space:
 * its first line alone says only `Unexpected token '`.
 */
function checkJson(root, filePath) {
  try {
    JSON.parse(readFileSync(path.join(root, filePath), 'utf8'));
    return null;
  } catch (error) {
    // The lines joined by one space each: a run of whitespace that holds a
    // newline is one space. No regex for it, which would backtrack.
    return (
      trimmedLines(String(error?.message ?? error)).join(' ') || 'invalid JSON'
    );
  }
}

/**
 * Check one file. Never throws: whatever goes wrong with the file, a read error
 * included, is that file's failure.
 *
 * @param {string} root The repo root, the working directory of every child.
 * @param {string} filePath Repo-relative, forward slashes.
 * @param {string} shell The chain's bash (chainShell).
 * @returns {{ file: string, message: string | null }} `message` is null on a
 *   pass, and for a file with no checker.
 */
export function checkFile(root, filePath, shell) {
  switch (checkerFor(filePath)) {
    case 'bash':
      return { file: filePath, message: checkBash(root, filePath, shell) };
    case 'node':
      return { file: filePath, message: checkNode(root, filePath) };
    case 'python':
      return { file: filePath, message: checkPython(root, filePath, shell) };
    case 'json':
      return { file: filePath, message: checkJson(root, filePath) };
    default:
      return { file: filePath, message: null };
  }
}

/**
 * Check the tooling files, all of them and not only the changed ones.
 *
 * @param {{ root: string, shell: string, files: string[] }} options `files`
 *   is what listToolingFiles finds under `root`.
 * @returns {{ checked: number, failures: { file: string, message: string }[] }}
 */
export function checkTooling({ root, shell, files }) {
  const failures = [];
  for (const file of files) {
    const { message } = checkFile(root, file, shell);
    if (message !== null) failures.push({ file, message });
  }
  return { checked: files.length, failures };
}

/** What every line the check prints starts with. */
const LINE_PREFIX = 'tooling syntax: ';

/**
 * The lines the command prints for a result: one per failing file, then the
 * total `<n> files, <k> failed`. The total goes to stdout when nothing failed
 * and to stderr otherwise, after the failures.
 *
 * @param {{ checked: number, failures: { file: string, message: string }[] }} result
 * @returns {{ out: string[], err: string[] }}
 */
export function formatReport({ checked, failures }) {
  const total = `${LINE_PREFIX}${checked} files, ${failures.length} failed`;
  if (failures.length === 0) return { out: [total], err: [] };
  return {
    out: [],
    err: [
      ...failures.map(
        ({ file, message }) => `${LINE_PREFIX}${file}: ${message}`,
      ),
      total,
    ],
  };
}
