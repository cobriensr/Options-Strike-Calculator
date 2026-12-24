/**
 * Which files a push adds that the pushed commit's own `.gitignore` rules
 * match: the git half of rule C of the push scan (scripts/_lib/private-content.mjs
 * calls it; docs/superpowers/specs/2026-12-23-remove-raw-uw-data-design.md says
 * why). A file that a rule matches cannot be added by accident, only with
 * `git add -f`, and the repo is public, so the push is refused unless the rule
 * is changed in the same push.
 *
 *   ignoredPaths(rev, paths, env)   the paths among `paths` that `rev`'s rules ignore
 *   netAddedPaths(base, tip, env)   the paths `tip` has and `base` lacks
 *   basePaths(base, env)            every path `base` holds
 *   netBase(remote, localSha, remoteSha, env)   the commit `netAddedPaths` starts from
 *   EMPTY_TREE                      what `netBase` answers when nothing is shared
 *
 * Why not `git check-ignore` in the real repository: it reads the rules of the
 * working tree, which can differ from the commit being pushed, and of the
 * clone's own `core.excludesFile`, `.git/info/exclude` and `core.ignorecase`,
 * which another clone or the remote does not have. `ignoredPaths` rebuilds the
 * rules of one commit in a temporary repository instead: it writes each
 * `.gitignore` blob of the commit at its path, and asks that repository.
 *
 * What the answer depends on, and what it must not depend on:
 *  - Only on the `.gitignore` files of `rev`. The temporary repository has no
 *    template (`init.templateDir` could add exclude rules), its own
 *    `core.excludesFile` is an empty file (a global one, or the XDG default
 *    `$XDG_CONFIG_HOME/git/ignore` git falls back to, would apply otherwise),
 *    and its own `core.ignorecase` is false, which git's init sets to true on a
 *    case-insensitive file system and a global config could set too. Local
 *    config outranks global and system config. The caller's env loses the
 *    variables that tie git to one repository (LOCAL_ENV_VARS: a pre-push hook
 *    exports GIT_DIR, which would aim `-C <temp>` back at the real repository,
 *    and GIT_CONFIG_PARAMETERS and GIT_CONFIG_COUNT, where a `git -c` on the
 *    outer push puts its overrides) and git's four pathspec variables, which
 *    `check-ignore` refuses with "pathspec magic not supported" (exit 128), so
 *    that one `git --literal-pathspecs push` would refuse every file. The four
 *    names are dropped here and not added to LOCAL_ENV_VARS: that list must
 *    match the push wrapper's `unset` line, and a hook test checks it.
 *  - Matching is case-sensitive.
 *  - The reads of the real repository (ls-tree, cat-file, diff, merge-base) use
 *    the env the caller passes, unchanged, and `--no-replace-objects`: a replace
 *    ref must not swap what is pushed for something else (private-content.mjs,
 *    "The push scan").
 *
 * Limits:
 *  - A `.gitignore` is read through git-run.mjs's `git()`, which decodes git's
 *    output as UTF-8, and written back as UTF-8. A byte that is not valid UTF-8
 *    in a rule file or in a path (a Latin-1 file name, say) is replaced by
 *    U+FFFD on the way, so two different invalid names read the same: a caller
 *    that compares names from two calls (`basePaths` against a pushed name) must
 *    not clear a name that holds U+FFFD. CRLF survives, and git strips the CR
 *    itself.
 *  - Letter case in folder names. A case-insensitive file system holds names
 *    that differ only in letter case as one, which gives a path the rules of
 *    another folder: on NTFS, with a root rule `*.md` and `Docs/.gitignore`
 *    holding `!x.md`, git finds `Docs/.gitignore` for `docs/x.md` and passes a
 *    file that a case-sensitive file system refuses (probed on NTFS,
 *    2026-12-24). So the call throws, on every system, when two
 *    `.gitignore` files' paths are twins (the later write would replace the
 *    earlier one's rules), or when a folder asked about and a folder that holds
 *    a `.gitignore` are twins but not the same text, in either direction.
 *    Twins are names equal under `toLowerCase()` or under `toUpperCase()`: a
 *    file system folds by its own table, so this refuses what either fold would
 *    join, and can refuse a pair that a given file system keeps apart (the NTFS
 *    probed keeps `ı`/`i`, `ſ`/`s`, a Kelvin sign and `k`, and `ß`/`ss`
 *    apart). A fold that is not case (Unicode normalization, say) is not
 *    compared. The patterns themselves stay case-sensitive.
 *  - A path is matched as a file: a submodule's path (a folder in a checkout)
 *    is not matched by a rule that ends in `/`.
 *  - A folder name that the file system cannot hold (`:` or `"` on Windows, a
 *    name that is too long) fails the call with the file system's error: the
 *    push is refused, not passed. Only folders and `.gitignore` files are
 *    written to disk, so a file name never fails this way.
 *  - `check-ignore` is asked about `./<path>` for every path: a name that
 *    starts with `:` would otherwise be read as pathspec magic (`:secret` as
 *    `secret`, `:!x` refused).
 *
 * Node builtins and git-run.mjs only: the push scan runs from a temporary copy
 * of origin/main's scan modules with no node_modules.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { git, LOCAL_ENV_VARS } from './git-run.mjs';

/** git's id for the empty tree: the base of a history that shares nothing. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/**
 * rmSync's retry policy, copied from REMOVE_OPTIONS in vercel-build-file-set.mjs
 * (which imports `typescript`, so this module cannot import it): on Windows a
 * scanner can hold a fresh file for a moment.
 */
const REMOVE_OPTIONS = {
  recursive: true,
  force: true,
  maxRetries: 5,
  retryDelay: 100,
};

/** What the temporary repository's git calls must not inherit, upper-cased. */
const DROPPED_ENV_VARS = new Set([
  ...LOCAL_ENV_VARS,
  'GIT_LITERAL_PATHSPECS',
  'GIT_GLOB_PATHSPECS',
  'GIT_NOGLOB_PATHSPECS',
  'GIT_ICASE_PATHSPECS',
]);

const RULE_FILE = '.gitignore';

/** One `git ls-tree -z` record: `<mode> <type> <oid>\t<path>`. */
const TREE_RECORD = /^\d+ (\w+) ([0-9a-f]+)\t([\s\S]+)$/;

/** `env` without DROPPED_ENV_VARS, whatever letter case a name has (Windows folds it). */
function temporaryRepoEnv(env) {
  const kept = {};
  for (const [name, value] of Object.entries(env)) {
    if (!DROPPED_ENV_VARS.has(name.toUpperCase())) kept[name] = value;
  }
  return kept;
}

const messageOf = (error) =>
  error instanceof Error ? error.message : String(error);

/** The temporary folder of one call, named for what made it. */
function makeTemporaryFolder() {
  const parent = tmpdir();
  try {
    return mkdtempSync(path.join(parent, 'ignored-adds-'));
  } catch (error) {
    throw new Error(
      `ignored-adds: cannot make a temporary folder in ${parent}: ${messageOf(error)}`,
      { cause: error },
    );
  }
}

/**
 * Remove the folder. This never throws: on the way out of a call it would
 * replace the error that ended it, and after a good result the answer is known,
 * so a leftover folder in the temp dir is a warning, not a refused push.
 */
function removeTemporaryFolder(dir) {
  try {
    rmSync(dir, REMOVE_OPTIONS);
  } catch (error) {
    process.stderr.write(
      `ignored-adds: could not remove the temporary folder ${dir}: ${messageOf(error)}\n`,
    );
  }
}

/**
 * Where `relative` (a path from a git tree) lands in `dir`. A tree can hold
 * `..`, which git itself refuses to check out, so a name that would leave the
 * folder is an error, before anything is written or made there.
 */
function locate(dir, relative) {
  const target = path.join(dir, relative);
  const inside = path.relative(dir, target);
  if (
    inside === '' ||
    inside === '..' ||
    inside.startsWith(`..${path.sep}`) ||
    path.isAbsolute(inside)
  ) {
    throw new Error(
      `ignored-adds: ${JSON.stringify(relative)} is outside its temporary folder`,
    );
  }
  return target;
}

/** The folders above a path, from the top: `a/b/c` gives `a`, `a/b`. */
function* foldersAbove(file) {
  for (
    let slash = file.indexOf('/');
    slash !== -1;
    slash = file.indexOf('/', slash + 1)
  ) {
    yield file.slice(0, slash);
  }
}

/**
 * An index of names that a case-insensitive file system may hold as one. A file
 * system folds names by its own table, so two names count as one here when
 * `toLowerCase()` makes them equal or `toUpperCase()` does: what either fold
 * would join is refused, and a pair that a given file system keeps apart can
 * be refused too (on the NTFS probed, `ı` and `i` are two folders). Cost: two
 * map lookups for a name, no git call.
 */
function createCaseTwins() {
  const byLower = new Map();
  const byUpper = new Map();
  return {
    add(name) {
      byLower.set(name.toLowerCase(), name);
      byUpper.set(name.toUpperCase(), name);
    },
    /** A name added earlier that folds with `name` but is not `name`. */
    twinOf(name) {
      return [
        byLower.get(name.toLowerCase()),
        byUpper.get(name.toUpperCase()),
      ].find((twin) => twin !== undefined && twin !== name);
    },
  };
}

/**
 * Every `.gitignore` of the commit, by path, with its text. A line of the
 * listing that has no mode, type, id and path is an error: skipping it would
 * drop rules, and a push would pass that the rules refuse.
 *
 * @returns {Array<{ file: string, text: string }>}
 */
function readRuleFiles(rev, env) {
  const listing = git(
    ['--no-replace-objects', 'ls-tree', '-r', '-z', '--full-tree', rev],
    env,
  );
  const files = [];
  const ruleFiles = createCaseTwins();
  for (const record of listing.split('\0')) {
    if (record === '') continue;
    const parts = TREE_RECORD.exec(record);
    if (parts === null) {
      throw new Error(
        `ignored-adds: unrecognized ls-tree record ${JSON.stringify(record)}`,
      );
    }
    const [, type, oid, file] = parts;
    if (type !== 'blob') continue;
    if (file !== RULE_FILE && !file.endsWith(`/${RULE_FILE}`)) continue;
    // One file on a case-insensitive file system: the second write would
    // replace the first's rules, and a push would pass that they refuse.
    const twin = ruleFiles.twinOf(file);
    if (twin !== undefined) {
      throw new Error(
        `ignored-adds: the rule files ${JSON.stringify(twin)} and ${JSON.stringify(file)} differ only in letter case, so a case-insensitive file system holds one of them and their rules cannot be rebuilt`,
      );
    }
    ruleFiles.add(file);
    files.push({
      file,
      text: git(['--no-replace-objects', 'cat-file', 'blob', oid], env),
    });
  }
  return files;
}

/**
 * How `check-ignore` is asked about `name`, and what it echoes back: with `./`
 * in front, so that a name that starts with `:` is not read as pathspec magic
 * (`:secret` would be matched as `secret`, and `:!x` refused).
 */
const askedAs = (name) => `./${name}`;

/**
 * Parse `check-ignore -v -n -z` output: four NUL-terminated fields for each
 * name asked about, in the order asked (source, line number, pattern, name as
 * `askedAs` wrote it), the first three empty for a name no rule matches. A
 * pattern that re-includes starts with `!`. Output that does not have that
 * shape is an error: reading it as "nothing ignored" would pass a push that
 * the rules refuse.
 *
 * @returns {Map<string, { source: string, pattern: string }>}
 */
function parseVerdicts(stdout, asked) {
  const fields = stdout.split('\0');
  const last = fields.pop();
  if (last !== '' || fields.length !== asked.length * 4) {
    throw new Error(
      `ignored-adds: unexpected check-ignore output: ${fields.length} fields for ${asked.length} paths`,
    );
  }
  const verdicts = new Map();
  for (const [index, name] of asked.entries()) {
    const [source, , pattern, echoed] = fields.slice(index * 4, index * 4 + 4);
    if (echoed !== askedAs(name)) {
      throw new Error(
        `ignored-adds: check-ignore answered for ${JSON.stringify(echoed)}, which was not the next path asked about`,
      );
    }
    verdicts.set(name, { source, pattern });
  }
  return verdicts;
}

/** Whether a verdict is a rule that excludes (no rule, and a `!` rule, do not). */
const excludes = ({ pattern }) => pattern !== '' && !pattern.startsWith('!');

/**
 * Refuse a folder that is a case twin of a rule file's folder: on a
 * case-insensitive file system the temporary repository would read the rules of
 * `Docs/` for a path under `docs/`, and a `!` rule there can override a root
 * rule that refuses the file where case matters (a false pass).
 */
function refuseCaseTwinFolders(files, folders) {
  const ruleFolders = createCaseTwins();
  for (const { file } of files) {
    const slash = file.lastIndexOf('/');
    if (slash !== -1) ruleFolders.add(file.slice(0, slash));
  }
  for (const folder of folders) {
    const twin = ruleFolders.twinOf(folder);
    if (twin !== undefined) {
      throw new Error(
        `ignored-adds: the folder ${JSON.stringify(folder)} differs from the rule folder ${JSON.stringify(twin)} only in letter case, so a case-insensitive file system would give it that folder's rules`,
      );
    }
  }
}

/** The body of `ignoredPaths`, inside the temporary folder `dir`. */
function matchInFolder(dir, rev, paths, env) {
  const files = readRuleFiles(rev, env);
  const folders = new Set(paths.flatMap((file) => [...foldersAbove(file)]));
  refuseCaseTwinFolders(files, folders);
  const tempEnv = temporaryRepoEnv(env);
  const gitInFolder = (args, options) =>
    git(['-C', dir, ...args], tempEnv, options);

  gitInFolder(['init', '-q', '--template=']);
  const noExcludes = path.join(dir, '.git', 'no-excludes');
  writeFileSync(noExcludes, '');
  gitInFolder(['config', 'core.ignorecase', 'false']);
  // Forward slashes: a backslash in a config value is an escape.
  gitInFolder([
    'config',
    'core.excludesFile',
    noExcludes.replaceAll('\\', '/'),
  ]);

  for (const { file, text } of files) {
    const target = locate(dir, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  }

  // The folders must exist, so that git sees them as folders: a rule that ends
  // in `/` matches nothing else. They are asked about too: git answers a path
  // under an excluded folder with the folder's rule, so the path's own verdict
  // cannot say whether a `!` rule could have re-included it.
  for (const folder of folders) {
    mkdirSync(locate(dir, folder), { recursive: true });
  }
  const asked = [...new Set([...paths, ...folders])];
  const verdicts = parseVerdicts(
    gitInFolder(['check-ignore', '--no-index', '-v', '-n', '-z', '--stdin'], {
      input: `${asked.map(askedAs).join('\0')}\0`,
      okStatuses: [0, 1],
    }),
    asked,
  );

  return paths.flatMap((file) => {
    const verdict = verdicts.get(file);
    if (!excludes(verdict)) return [];
    const folderRule = [...foldersAbove(file)].some((folder) =>
      excludes(verdicts.get(folder)),
    );
    return [
      {
        path: file,
        pattern: verdict.pattern,
        source: verdict.source,
        folderRule,
      },
    ];
  });
}

/**
 * The paths among `paths` that the `.gitignore` files of commit `rev` ignore,
 * in input order, one entry for each input path. Nothing else is read: see the
 * header.
 *
 * `pattern` is the rule as written, as git reports it for the path, and
 * `source` the `.gitignore` it came from. `folderRule` is true when a folder
 * above the path is excluded, so that no `!` rule can re-include the file: git
 * does not look inside an excluded folder. It is not "the pattern ends in `/`":
 * `dist` and `.claude/skills/*` exclude a folder as well. A `!` rule that
 * re-includes a path takes it out of the answer.
 *
 * @param {string} rev A commit (or tree) in the repository `env` points at.
 * @param {readonly string[]} paths Repo-relative, `/`-separated, as git lists them.
 * @param {NodeJS.ProcessEnv} env The caller's env, as every `git-run.mjs` caller
 *   passes its own (private-content.mjs passes process.env).
 * @returns {Array<{ path: string, pattern: string, source: string, folderRule: boolean }>}
 * @throws {GitError} when a git call fails; an Error when a path would leave
 *   the temporary folder, a name cannot be made in it, or git's answer has a
 *   shape this module does not know.
 */
export function ignoredPaths(rev, paths, env) {
  if (paths.length === 0) return [];
  const dir = makeTemporaryFolder();
  try {
    return matchInFolder(dir, rev, paths, env);
  } finally {
    removeTemporaryFolder(dir);
  }
}

/**
 * The paths that `tip`'s tree has and `base`'s tree lacks, sorted: what a push
 * adds on net, whatever the commits in between did. A rename counts as an add
 * of its new name, and a file `base` already has is not listed, so a file that
 * is already public and ignored passes.
 *
 * @param {string} base
 * @param {string} tip
 * @param {NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
export function netAddedPaths(base, tip, env) {
  const names = git(
    [
      '--no-replace-objects',
      'diff',
      '--name-only',
      '-z',
      '--no-renames',
      '--diff-filter=A',
      base,
      tip,
      '--',
    ],
    env,
  );
  // git's order can follow `diff.orderFile`: sort, so the answer does not.
  return names
    .split('\0')
    .filter((name) => name !== '')
    .sort();
}

/**
 * Every path that commit `base` holds, as a set: what the push's base has
 * published already, so a name that a pushed commit adds can be told from a file
 * that is new to the remote (a tracked file that the push deletes and adds back
 * is not new). The empty tree holds none. A git failure throws the GitError, as
 * the other reads do: the answer decides what is checked.
 *
 * @param {string} base A commit (or tree) in the repository `env` points at.
 * @param {NodeJS.ProcessEnv} env
 * @returns {Set<string>}
 */
export function basePaths(base, env) {
  if (base === EMPTY_TREE) return new Set();
  const names = git(
    [
      '--no-replace-objects',
      'ls-tree',
      '-r',
      '-z',
      '--name-only',
      '--full-tree',
      base,
    ],
    env,
  );
  return new Set(names.split('\0').filter((name) => name !== ''));
}

/**
 * The commit a push's net change starts from, by id: the merge base of the
 * pushed tip and the remote's old commit when this clone has that commit
 * (`remoteSha`, which the caller passes as null when it does not, for a new
 * ref), else of the tip and the remote's main. On a fast-forward the first is
 * `remoteSha` itself, which is what every push to `main` is. When git finds no
 * common ancestor (exit 1, no output) the base is the empty tree, so every file
 * of the tip counts as added. Any other git failure, such as a remote with no
 * main here, is a GitError: the answer decides what is checked, so it fails
 * closed. private-content.mjs also takes the id its remedy resets to from
 * here, and maps EMPTY_TREE to "no id".
 *
 * Why the merge base and not the remote's old tip itself, when the remote has
 * moved on: the tip would list the files the remote deleted since the branch
 * was cut, which the pusher never added (a branch cut before a removal commit
 * would get hundreds of such findings, and the remedy, a reset onto the newer
 * remote tip, would undo the removal). A modify/delete merge is still caught:
 * the merge has the remote's tip as a parent, so the merge base is that tip.
 *
 * Known limit: a force-push of a rebased branch to its own remote branch gets
 * the old fork point as its base, so a file `origin/main` added since then can
 * be refused though it is already public. That errs toward refusing. Pushes to
 * `main` are fast-forwards, where the base is exact.
 *
 * @param {string} remote
 * @param {string} localSha
 * @param {string | null} remoteSha
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
export function netBase(remote, localSha, remoteSha, env) {
  const other = remoteSha ?? `refs/remotes/${remote}/main`;
  const base = git(
    ['--no-replace-objects', 'merge-base', localSha, other],
    env,
    {
      okStatuses: [0, 1],
    },
  ).trim();
  return base === '' ? EMPTY_TREE : base;
}
