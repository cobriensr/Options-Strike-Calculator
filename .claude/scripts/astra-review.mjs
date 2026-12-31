// A trial second reader for this repo's review step. It builds one text from committed content, sends it to OpenAI's
// Astra (through the Codex CLI) and to a fresh Claude at once, merges their findings into one unsigned list and logs
// the run under docs/tmp/astra/ in the main checkout. Neither model gets a tool that reads this machine. Design, with
// the reasons for each limit: docs/superpowers/specs/2026-12-29-astra-second-reader-design.md. The two prompts are
// in astra-review/. Tests: .claude/scripts/tests/astra-review.test.mjs.
//
//   node astra-review.mjs doc <committed doc> [--test]
//   node astra-review.mjs diff [--base <commit>] [--head <commit>] [--test]
//   node astra-review.mjs record <id> 1=real 2=minor 3=same-as-1 ...
//   node astra-review.mjs clear <id>
//   node astra-review.mjs summary
//
// Exit: 0 done, 3 a run that did not happen (its reason is printed and logged), 2 a usage error (nothing is sent).
// A run prints its verdict even when its files can't be saved, and says which ones weren't.
// A run can take over 6 minutes: give the call a 10-minute timeout or run it in the background.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import {
  delimiter,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ignoredPaths } from '../../scripts/_lib/ignored-adds.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCANNER = join(HERE, '../../scripts/_lib/private-content.mjs');
const WINDOWS = process.platform === 'win32';

// Pinned: a newer Codex could switch on a tool that codexArgs doesn't disable, or add something private of its own to
// the request. To move it, ask the new version what tools it has and check that none reads files, then read one whole
// request on a stand-in server on this machine. Change this in the same commit.
const CODEX_VERSION = '0.180.0';
const CODEX_LIMIT_MS = 180_000;
const CLAUDE_LIMIT_MS = 360_000;

const TEXT_LIMIT = 450_000; // characters
const DIFF_WHOLE = 100_000; // a file up to this goes in whole
const DOC_WHOLE = 30_000; // the same for a doc run, and the most an excerpt there takes
const DIFF_RADIUS = 150; // lines each side of a changed line
const DOC_RADIUS = 20; // lines each side of a line with a name from the doc
const NAME_HITS_MAX = 20; // a name on more lines than this says nothing about where to look
const DATA_BYTES = 60_000; // larger data and lock files are left out
const DATA_FILE =
  /\.(?:json|csv|svg|lock)$|(?:^|\/)(?:pnpm-lock\.yaml|requirements\.txt)$/i;
const TEST_FILE =
  /(?:^|\/)(?:__tests__|tests?|e2e)\/|\.(?:test|spec)\.[^/]+$|(?:^|\/)(?:conftest\.py|test_[^/]*\.py)$|_test\.py$/;
const MARKDOWN = /\.mdx?$/i;
const KINDS = ['source', 'doc', 'test']; // the order a doc run adds named files in
const kindOf = (path) => {
  if (TEST_FILE.test(path)) return 'test';
  return MARKDOWN.test(path) ? 'doc' : 'source';
};
const bigData = (path, bytes) => DATA_FILE.test(path) && bytes > DATA_BYTES;

const DISABLED = [
  'shell_tool',
  'unified_exec',
  'apps',
  'plugins',
  'remote_plugin',
  'view_image',
  'browser_use',
  'browser_use_external',
  'in_app_browser',
  'computer_use',
  'image_generation',
];
const codexArgs = (folder, answerFile) => [
  ...['exec', '--model', 'gpt-6.3-astra', '--effort', 'high'],
  ...['--sandbox', 'read-only', '-c', 'windows.sandbox="unelevated"'],
  ...['-c', 'approval_policy="never"'],
  ...DISABLED.flatMap((feature) => ['--disable', feature]),
  ...['--web-search', 'disabled', '--no-subagents', '--ephemeral'],
  // Without the setting, Codex adds a list of this machine's skills to the request, with their folders under home.
  ...['--ignore-user-config', '-c', 'skills.include_instructions=false'],
  ...['--skip-git-repo-check', '--json'],
  ...['--cd', folder, '--output-last-message', answerFile, '-'],
];
const CLAUDE_ARGS = [
  ...['-p', '--safe-mode', '--model', 'claude-opus-5-6'],
  ...['--effort', 'high', '--tools', '', '--no-session-persistence'],
];

// The tools Codex keeps with everything above disabled, none of which reads, writes or reaches out.
const HARMLESS_TOOLS = new Set([
  'sleep',
  'clock.sleep',
  'clock__curr_time',
  'wait',
  'functions.wait',
]);
const LABEL =
  /^(\d+)=(real|elsewhere|minor|known|wrong|unclear|preference|same-as-\d+)$/;
const FINDING = /^###[ \t]*Finding\b.*$/m;
const NOTHING = /^[ \t*]*NO FINDINGS[ \t*.]*$/m;

const USAGE = `usage: astra-review.mjs doc <committed doc> [--test]
       astra-review.mjs diff [--base <commit>] [--head <commit>] [--test]
       astra-review.mjs record <id> <claim>=<label> ...
       astra-review.mjs clear <id>
       astra-review.mjs summary`;
const COMMANDS = {
  doc: { options: ['test'], args: [1, 1] },
  diff: { options: ['base', 'head', 'test'], args: [0, 0] },
  record: { options: [], args: [1, Infinity] },
  clear: { options: [], args: [1, 1] },
  summary: { options: [], args: [0, 0] },
};

class UsageError extends Error {}
/** A run that ends without Astra's answer, under one of the design's reasons. */
class DidNotRun extends Error {
  constructor(reason, detail) {
    super(detail);
    this.reason = reason;
  }
}
function usage(message) {
  throw new UsageError(message);
}
const noDash = (value) => {
  if (value.startsWith('-'))
    usage(`a path or a ref may not start with '-': ${value}`);
};

// --- git: only committed content is read -----------------------------------------------------------------------------

function git(root, args) {
  const result = spawnSync(
    'git',
    ['-C', root, '--literal-pathspecs', '-c', 'core.quotepath=false', ...args],
    { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 },
  );
  if (result.status !== 0)
    throw new Error(`git ${args[0]}: ${result.stderr ?? result.error}`);
  return result.stdout;
}

/** This checkout, and the log folder: in the main checkout, because removing a worktree deletes its ignored files. */
function repository() {
  try {
    const [root, common] = git('.', [
      'rev-parse',
      '--path-format=absolute',
      '--show-toplevel',
      '--git-common-dir',
    ]).split('\n');
    return { root, store: join(dirname(common), 'docs', 'tmp', 'astra') };
  } catch {
    usage('run it inside a git checkout');
  }
}

function commitOf(root, ref) {
  noDash(ref);
  try {
    return git(root, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${ref}^{commit}`,
    ]).trim();
  } catch {
    usage(`no such commit: ${ref}`);
  }
}

/** Every file of a commit, with its size in bytes. */
function filesAt(root, commit) {
  const files = new Map();
  for (const entry of git(root, ['ls-tree', '-r', '-l', '-z', commit]).split(
    '\0',
  )) {
    const tab = entry.indexOf('\t');
    const [, type, , size] = entry.slice(0, tab).split(/ +/);
    if (type === 'blob') files.set(entry.slice(tab + 1), Number(size));
  }
  return files;
}

const show = (root, commit, path) => git(root, ['show', `${commit}:${path}`]);

// A committed file that a `.gitignore` rule matches, such as an `.env.local` added with `git add -f`, is never sent.

/** The names among `paths` that the `.gitignore` files of `commit` match. */
function ignoredBy(commit, paths) {
  try {
    return ignoredPaths(commit, paths, process.env).map((file) => file.path);
  } catch (error) {
    throw new DidNotRun(
      'private-content',
      `the ignore rules can’t be read: ${error.message}`,
    );
  }
}

/** End the run when it would have to send one of `paths`, which git ignores. */
function refuseIgnored(paths) {
  if (paths.length > 0)
    throw new DidNotRun(
      'private-content',
      `git ignores ${paths.join(', ')}, so nothing is sent`,
    );
}

/** `filesAt` for the commit under review, with `ignored`: its files that its own rules match. */
function reviewedFiles(root, head) {
  const tree = filesAt(root, head);
  const ignored = new Set(ignoredBy(head, [...tree.keys()]));
  return Object.assign(tree, { ignored });
}

/** The files a range changed, each with git's status letter. `paths` holds both names of a rename. */
function changedFiles(root, base, head) {
  const fields = git(root, [
    'diff',
    '--name-status',
    '-z',
    '--find-renames',
    base,
    head,
  ]).split('\0');
  const files = [];
  for (let i = 0; i < fields.length - 1;) {
    const names = /^[RC]/.test(fields[i]) ? 2 : 1;
    const paths = fields.slice(i + 1, i + 1 + names);
    files.push({ status: fields[i], path: paths.at(-1), paths });
    i += 1 + names;
  }
  return files;
}

function patch(root, base, head, file, context = 3) {
  return git(root, [
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--find-renames',
    `--unified=${context}`,
    base,
    head,
    '--',
    ...file.paths,
  ]);
}

// --- the imports a changed file names --------------------------------------------------------------------------------

// A static `import ... from` or `export ... from` with a relative path. A comment is stepped over whole, so a quote or
// a semicolon in one doesn't end the statement. A block comment can end only at its first `*/`: a pattern that may
// stretch past it takes twice as long for each comment in a long `export const`, which hangs the script.
const TS_IMPORT =
  /^[ \t]*(?:import|export)\b(?:[^;'"`/]|\/\/[^\n]*\n|\/\*(?:[^*]|\*(?!\/))*\*\/|\/(?![/*]))*?\bfrom\s*['"](\.\.?(?:\/[^'"\n]*)?)['"]/gm;

function tsImports(text, file, tree) {
  return [...text.matchAll(TS_IMPORT)].flatMap(([, spec]) => {
    const path = posix.join(posix.dirname(file), spec).replace(/\/$/, '');
    const stem = path.replace(/\.jsx?$/, '');
    const tries =
      stem === path
        ? [
            path,
            `${path}.ts`,
            `${path}.tsx`,
            posix.join(path, 'index.ts'),
            posix.join(path, 'index.tsx'),
          ]
        : [`${stem}.ts`, `${stem}.tsx`, path];
    return tries.find((name) => tree.has(name)) ?? [];
  });
}

const PY_IMPORT =
  /^[ \t]*(?:from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]+(\([^)]*\)|[^\n]+)|import[ \t]+([^\n]+))/gm;

/** An absolute path is tried under the service's folder (the first one) and under its src/. */
function pyImports(source, file, tree) {
  const text = source.replace(/#[^\n]*/g, '').replace(/\\\r?\n/g, ' ');
  const service = file.includes('/') ? file.split('/')[0] : '';
  const absolute = [service, posix.join(service, 'src')];
  const names = (list) =>
    list
      .replace(/[()]/g, '')
      .split(',')
      .map((name) => name.trim().split(/\s+/)[0])
      .filter((name) => /^[\w.]+$/.test(name));
  const found = [];
  const add = (bases, dotted) => {
    const hit = bases
      .flatMap((base) => {
        const path = posix.join(base, ...dotted.split('.').filter(Boolean));
        return [`${path}.py`, posix.join(path, '__init__.py')];
      })
      .find((name) => tree.has(name));
    if (hit) found.push(hit);
  };
  for (const [, dots, module, imported, plain] of text.matchAll(PY_IMPORT)) {
    if (plain !== undefined) {
      for (const name of names(plain)) add(absolute, name);
      continue;
    }
    const bases = dots
      ? [posix.join(posix.dirname(file), '../'.repeat(dots.length - 1))]
      : absolute;
    add(bases, module);
    // `from a import b` may name a submodule.
    for (const name of names(imported)) add(bases, `${module}.${name}`);
  }
  return found;
}

/** The tracked files that `paths` import directly, in order of first import. */
function importsOf(root, head, tree, paths) {
  const found = new Set();
  for (const path of paths) {
    const parse = /\.[cm]?tsx?$/.test(path)
      ? tsImports
      : path.endsWith('.py') && pyImports;
    if (!parse) continue;
    for (const name of parse(show(root, head, path), path, tree))
      found.add(name);
  }
  return [...found];
}

// --- the text --------------------------------------------------------------------------------------------------------

const linesOf = (text) => text.replace(/\r?\n$/, '').split(/\r?\n/);
const numbered = (lines) =>
  lines.map((line, i) => `${i + 1}\t${line}`).join('\n');
const cut = (from, to) =>
  from === to ? `[line ${from} left out]` : `[lines ${from}-${to} left out]`;

/**
 * `radius` lines each side of each of `spans` ([first, last] line numbers), under the file's own numbers, with every
 * cut marked and no more than `limit` characters. '' when it would hold no line.
 */
function excerpt(lines, spans, radius, limit = Infinity) {
  const ranges = [];
  for (const [first, last] of spans.toSorted((a, b) => a[0] - b[0])) {
    const from = Math.max(1, first - radius);
    const to = Math.min(lines.length, last + radius);
    const open = ranges.at(-1);
    if (open && from <= open[1] + 1) open[1] = Math.max(open[1], to);
    else ranges.push([from, to]);
  }
  const rows = [];
  let size = 0;
  let next = 1; // the first line not yet written or marked as left out
  const room = limit - 40; // for the last mark
  fill: for (const [from, to] of ranges) {
    for (let n = from; n <= to; n += 1) {
      const gap = n > next ? [cut(next, n - 1)] : [];
      const add = [...gap, `${n}\t${lines[n - 1]}`];
      size += add.join('\n').length + 1;
      if (size > room) break fill;
      rows.push(...add);
      next = n + 1;
    }
  }
  if (rows.length === 0) return '';
  if (next <= lines.length) rows.push(cut(next, lines.length));
  return rows.join('\n');
}

/** The lines of the new file that a `--unified=0` patch changed, or that stand where it removed some. */
const changedSpans = (diff) =>
  [...diff.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)].map(
    ([, start, count = '1']) => {
      const first = Math.max(Number(start), 1);
      return [first, first + Math.max(Number(count) - 1, 0)];
    },
  );

const block = (path, body, note = '') => `\n## ${path}${note}\n\n${body}\n`;
const whole = (path, text) => block(path, numbered(linesOf(text)));
const leftOut = (path, why) => ({ path, why, blocks: [] });
const OVER_BYTES = `over ${DATA_BYTES.toLocaleString('en-US')} bytes`;

/**
 * `head`, then each group's files while they fit, then what was left out. A file is `{ path, why, blocks }`: the first
 * of `blocks` (functions) that gives a text that fits goes in, and otherwise the path is listed with `why`. Room for
 * the whole list is set aside first, so the text never passes the limit, and a smaller file after a big one still fits.
 */
function assemble(head, groups) {
  const listed = ({ path, why }) => `- ${path} (${why})\n`;
  const heading = '\n# Not included\n\n';
  const nothing = 'Nothing was left out.\n';
  let used = groups
    .flatMap((group) => group.files)
    .reduce(
      (size, file) => size + listed(file).length,
      head.length + heading.length + nothing.length,
    );
  if (used > TEXT_LIMIT)
    throw new DidNotRun(
      'too-large',
      `the parts that must be sent are ${used} characters, over ${TEXT_LIMIT}; send the change in parts`,
    );
  let text = head;
  let lost = '';
  for (const { title, files } of groups) {
    let pending = `\n# ${title}\n`;
    for (const file of files) {
      const freed = listed(file).length;
      let added;
      for (const make of file.blocks) {
        const body = make();
        if (!body || used - freed + pending.length + body.length > TEXT_LIMIT)
          continue;
        added = pending + body;
        break;
      }
      if (added === undefined) lost += listed(file);
      else {
        text += added;
        used += added.length - freed;
        pending = '';
      }
    }
  }
  return `${text}${heading}${lost || nothing}`;
}

const promptOf = (kind) =>
  readFileSync(join(HERE, 'astra-review', `${kind}.md`), 'utf8');

/** A file's text, or why it stays out. */
function textOf(root, head, tree, path) {
  if (tree.ignored.has(path)) return { why: 'ignored by git' };
  if (bigData(path, tree.get(path))) return { why: OVER_BYTES };
  const text = show(root, head, path);
  return text.includes('\0') ? { why: 'binary' } : { text };
}

/** A changed source file after the change: whole when it can be, else the lines around each change. */
function changedSource(root, base, head, tree, file) {
  const { text, why } = textOf(root, head, tree, file.path);
  if (why) return leftOut(file.path, why);
  const spans = () => changedSpans(patch(root, base, head, file, 0));
  if (text.length > DIFF_WHOLE && spans().length === 0)
    return leftOut(file.path, 'renamed only, no changed lines');
  const around = () => {
    const part = excerpt(linesOf(text), spans(), DIFF_RADIUS);
    return part && block(file.path, part, ' (excerpt)');
  };
  return {
    path: file.path,
    why: 'does not fit',
    blocks: [() => text.length <= DIFF_WHOLE && whole(file.path, text), around],
  };
}

function importedFile(root, head, tree, path) {
  const { text, why } = textOf(root, head, tree, path);
  if (why) return leftOut(path, why);
  if (text.length > DIFF_WHOLE) return leftOut(path, 'over 100,000 characters');
  return { path, why: 'does not fit', blocks: [() => whole(path, text)] };
}

function diffText(root, base, head, changed) {
  // Every name, old and new, by the rules before and after. The run stops: cutting such a file out of the diff was
  // tried, and renames and swaps of a file for a folder still carried its lines. Each commit's names are asked about
  // apart: asked together, a file that becomes a folder is taken for one, and a `!*/` rule then passes it.
  const old = changed.filter((f) => f.status !== 'A').map((f) => f.paths[0]);
  const now = changed.filter((f) => f.status !== 'D').map((f) => f.path);
  const sides = old.join('\0') === now.join('\0') ? [old] : [old, now];
  const found = [base, head].flatMap((commit) =>
    sides.flatMap((names) => ignoredBy(commit, names)),
  );
  refuseIgnored([...new Set(found)]);
  const tree = reviewedFiles(root, head);
  const before = filesAt(root, base);
  // Its diff would hold the old size as well as the new.
  const big = ({ path, paths }) =>
    bigData(path, Math.max(tree.get(path) ?? 0, before.get(paths[0]) ?? 0));
  const of = (kind) =>
    changed.filter((f) => !big(f) && kindOf(f.path) === kind);
  const after = (files) => files.filter((f) => tree.has(f.path));
  const source = of('source');

  const messages = git(root, [
    'log',
    '-z',
    '--reverse',
    '--no-show-signature',
    '--format=%h%n%s%n%b',
    `${base}..${head}`,
  ])
    .split('\0')
    .filter(Boolean)
    .map((commit) => {
      const [id, subject, ...body] = commit.split('\n');
      return `\n## ${id} ${subject}\n\n${body.join('\n').trim()}\n`;
    });
  const sourceDiffs = source.map((f) => patch(root, base, head, f)).join('');

  const diffs = (files) =>
    files.map((file) => ({
      path: file.path,
      why: 'its diff does not fit',
      blocks: [() => `\n${patch(root, base, head, file)}`],
    }));
  const given = new Set(source.map((f) => f.path));
  // The source files' imports only: what a test imports says little about what the change does.
  const imported = importsOf(
    root,
    head,
    tree,
    after(source).map((f) => f.path),
  ).filter((path) => !given.has(path));

  return assemble(
    `${promptOf('diff')}\n# Commit messages\n${messages.join('')}\n# Diff of the source files\n\n${sourceDiffs}`,
    [
      {
        title: '',
        files: changed.filter(big).map((f) => leftOut(f.path, OVER_BYTES)),
      },
      {
        title: 'Changed source files, after the change',
        files: after(source).map((f) =>
          changedSource(root, base, head, tree, f),
        ),
      },
      { title: 'Diff of the tests', files: diffs(of('test')) },
      { title: 'Diff of the docs', files: diffs(of('doc')) },
      {
        title: 'Files the changed source files import',
        files: imported.map((path) => importedFile(root, head, tree, path)),
      },
    ],
  );
}

// --- the files a doc names -------------------------------------------------------------------------------------------

/** What the doc puts in backticks or links, in order. A fenced block is not either. */
function mentions(doc) {
  const prose = doc.replace(/^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\1.*$/gm, '');
  return [...prose.matchAll(/`([^`\n]+)`|\]\(<?([^)\s>]+)[^)\n]*\)/g)].map(
    ([, code, link]) => ({ code, link }),
  );
}

/** The tracked files a name points to: the one it spells out, else every one that ends with it. */
function filesNamed(name, linkFrom, tree) {
  if (linkFrom !== undefined) {
    const linked = posix.join(linkFrom, name);
    if (tree.has(linked)) return [linked];
  }
  const path = name.replace(/^(?:\.?\/)+/, '');
  if (tree.has(path)) return [path];
  if (!/[./]/.test(path)) return []; // a bare word is not a file name
  return [...tree.keys()].filter((file) => file.endsWith(`/${path}`));
}

/** Each file the doc names, once: `{ path }`, or `{ path, matches }` for a name that fits several. */
function namedFiles(mentioned, docPath, tree) {
  const found = new Map();
  for (const { code, link } of mentioned) {
    let names = [];
    if (code !== undefined)
      names = code
        .split(/\s+/)
        .map((word) =>
          word
            .replace(/^[("'[]+|[)"'\],.;:]+$/g, '')
            .replace(/(?::\d+(?:[-:]\d+)*|#L\d+(?:-L?\d+)?)$/, ''),
        );
    else names = [link.split('#')[0]]; // a URL or a bare anchor names no tracked file
    const linkFrom = link === undefined ? undefined : posix.dirname(docPath);
    for (const name of names) {
      const files = filesNamed(name, linkFrom, tree);
      if (files.length === 1) found.set(files[0], { path: files[0] });
      if (files.length > 1)
        found.set(name, { path: name, matches: files.length });
    }
  }
  found.delete(docPath);
  found.delete('CLAUDE.md');
  return [...found.values()];
}

/** The names that are not files, which an excerpt is cut around. */
const namesIn = (mentioned, tree) =>
  mentioned.flatMap(({ code = '' }) => {
    const name = code.trim().replace(/\(.*\)$/, '');
    const isName =
      /^[A-Za-z_$][\w$]*(?:\.[\w$]+)*$/.test(name) &&
      filesNamed(name, undefined, tree).length === 0;
    return isName ? [name] : [];
  });

function namedFile(root, head, tree, names, { path, matches }) {
  if (matches) return leftOut(path, `matches ${matches} files`);
  const { text, why } = textOf(root, head, tree, path);
  if (why) return leftOut(path, why);
  if (text.length <= DOC_WHOLE)
    return { path, why: 'does not fit', blocks: [() => whole(path, text)] };
  const lines = linesOf(text);
  const spans = names.flatMap((name) => {
    const word = new RegExp(
      `(?<![\\w$])${name.replace(/[.$]/g, '\\$&')}(?![\\w$])`,
    );
    const hits = lines.flatMap((line, i) =>
      word.test(line) ? [[i + 1, i + 1]] : [],
    );
    return hits.length > NAME_HITS_MAX ? [] : hits;
  });
  const part = excerpt(lines, spans, DOC_RADIUS, DOC_WHOLE);
  if (!part) return leftOut(path, 'no line with a name from the document');
  return {
    path,
    why: 'does not fit',
    blocks: [() => block(path, part, ' (excerpt)')],
  };
}

function docText(root, head, docPath) {
  const tree = reviewedFiles(root, head);
  // Both go in unasked, so neither can only be listed as left out.
  refuseIgnored(
    [docPath, 'CLAUDE.md'].filter((path) => tree.ignored.has(path)),
  );
  const doc = show(root, head, docPath);
  const rules = tree.has('CLAUDE.md')
    ? `\n# The project's rules: CLAUDE.md\n\n${show(root, head, 'CLAUDE.md')}`
    : '';
  const mentioned = mentions(doc);
  const rank = ({ path }) => KINDS.indexOf(kindOf(path));
  const names = namesIn(mentioned, tree);
  return assemble(
    `${promptOf('doc')}\n# The document: ${docPath}\n\n${numbered(linesOf(doc))}\n${rules}`,
    [
      {
        title: 'Files the document names',
        files: namedFiles(mentioned, docPath, tree)
          .toSorted((a, b) => rank(a) - rank(b))
          .map((file) => namedFile(root, head, tree, names, file)),
      },
    ],
  );
}

// --- what a run is about: every usage error is found here, before anything starts -------------------------------------

function planDiff(root, { base, head = 'HEAD' }) {
  const to = commitOf(root, head);
  let from;
  if (base !== undefined) from = commitOf(root, base);
  else {
    try {
      from = git(root, ['merge-base', 'origin/main', to]).trim();
    } catch {
      usage('no merge base with origin/main: name one with --base');
    }
  }
  // A range that ends before HEAD can't miss an uncommitted change.
  if (
    to === commitOf(root, 'HEAD') &&
    git(root, ['status', '--porcelain', '--untracked-files=no']) !== ''
  )
    usage('tracked files have uncommitted changes: commit them first');
  const changed = changedFiles(root, from, to);
  if (changed.length === 0) usage(`nothing to review from ${from} to ${to}`);
  return {
    target: git(root, ['branch', '--show-current']).trim() || 'detached',
    commits: { base: from, head: to },
    text: () => diffText(root, from, to, changed),
  };
}

function planDoc(root, arg) {
  noDash(arg);
  if (!statSync(arg, { throwIfNoEntry: false })?.isFile())
    usage(`not a file: ${arg}`);
  let path;
  try {
    path = git('.', [
      'ls-files',
      '--full-name',
      '-z',
      '--error-unmatch',
      '--',
      arg,
    ]).split('\0')[0];
  } catch {
    usage(`not committed: ${arg}`);
  }
  const head = commitOf(root, 'HEAD');
  // Only the doc's own edits count: the main checkout is shared, and another session's don't matter.
  if (
    !filesAt(root, head).has(path) ||
    git(root, ['status', '--porcelain', '--', path]) !== ''
  )
    usage(`not committed, or has uncommitted edits: ${arg}`);
  return {
    target: path,
    commits: { head },
    text: () => docText(root, head, path),
  };
}

// --- the programs ----------------------------------------------------------------------------------------------------

/** The first of `names` on PATH, folder by folder. */
function onPath(names) {
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const found = names
      .map((name) => resolve(dir, name))
      .find((file) => statSync(file, { throwIfNoEntry: false })?.isFile());
    if (found) return found;
  }
  return undefined;
}

/** How to start Codex: a command and the arguments that go first. */
function findCodex() {
  const found = onPath(WINDOWS ? ['codex.exe', 'codex.cmd'] : ['codex']);
  if (!found) throw new DidNotRun('not-installed', 'no codex on PATH');
  if (!WINDOWS) return [found, []];
  // The codex.cmd shim can't be started without a shell, so start the script it runs.
  const script = join(
    dirname(found),
    'node_modules/@openai/codex/bin/codex.js',
  );
  if (!existsSync(script))
    throw new DidNotRun('not-installed', `no codex.js beside ${found}`);
  return [process.execPath, [script]];
}

/** The command, arguments and spawn options that start Claude; undefined when PATH has none. */
function findClaude() {
  const found = onPath(WINDOWS ? ['claude.exe', 'claude.cmd'] : ['claude']);
  if (!found) return undefined;
  if (!found.endsWith('.cmd')) return [found, CLAUDE_ARGS, {}];
  // A .cmd needs cmd.exe, which wants the whole line quoted by hand.
  const line = [found, ...CLAUDE_ARGS].map((arg) => `"${arg}"`).join(' ');
  return [
    process.env.ComSpec ?? 'cmd.exe',
    ['/d', '/s', '/c', `"${line}"`],
    { windowsVerbatimArguments: true },
  ];
}

/** Stop a child this script started, with all it started, by its own process id. False when it had ended. */
function killTree(child) {
  // An ended child's id may be another process's by now.
  if (!child.pid || child.exitCode !== null || child.signalCode !== null)
    return false;
  if (WINDOWS)
    spawnSync(
      join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'],
      { stdio: 'ignore' },
    );
  else
    try {
      process.kill(-child.pid, 'SIGKILL'); // its process group
    } catch {
      return false; // the group ended first
    }
  return true;
}

/** Start a program with `input` on its stdin. `done` always resolves, at the latest soon after the time limit. */
function start(command, args, { cwd, input = '', limitMs, ...options }) {
  const began = Date.now();
  const child = spawn(command, args, {
    cwd,
    windowsHide: true,
    detached: !WINDOWS,
    ...options,
  });
  const out = [];
  const err = [];
  child.stdout.on('data', (chunk) => out.push(chunk));
  child.stderr.on('data', (chunk) => err.push(chunk));
  child.stdin.on('error', () => {}); // it may end before it has read everything
  child.stdin.end(input);
  const done = new Promise((finish) => {
    let timedOut = false;
    let failure;
    let grace;
    // A grandchild that keeps a pipe open must not keep the script waiting.
    const letGo = () => {
      grace ??= setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, 5000);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      letGo();
    }, limitMs);
    child.on('error', (error) => (failure = error));
    child.on('exit', letGo);
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(grace);
      finish({
        code,
        timedOut,
        failure,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        seconds: Math.round((Date.now() - began) / 1000),
      });
    });
  });
  return { done, stop: () => killTree(child) };
}

// --- what the models said --------------------------------------------------------------------------------------------

/** One item of Codex's log: nothing to say, a note, or a tool that voids the run. */
function judgeItem(item, tools, notes) {
  const { type, tool, server, message } = item ?? {};
  if (type === 'agent_message' || type === 'reasoning') return;
  // An `error` or `todo_list` item is Codex's own notice, not a tool.
  if (type === 'error') notes.add(`error item: ${message}`);
  else if (type === 'todo_list') notes.add('todo_list');
  else if (
    type === 'tool_call' &&
    typeof tool === 'string' &&
    (HARMLESS_TOOLS.has(tool) || tool.startsWith('goals__'))
  )
    notes.add(`tool_call ${tool}`);
  else {
    // Whatever shape the tool has, it must be named and held on, never thrown on.
    const name = typeof tool === 'string' ? tool : JSON.stringify(tool);
    tools.add(
      [type ?? 'unrecognised item', server ? `${server}.${name}` : name]
        .filter(Boolean)
        .join(' '),
    );
  }
}

function readEvents(log) {
  const tools = new Set();
  const notes = new Set();
  let tokens = null;
  let finished = false;
  let failed = false;
  let unread = false;
  let message = '';
  for (const line of log.split('\n')) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      unread ||= line.trim() !== '';
      continue;
    }
    const type = String(event?.type);
    if (type.startsWith('item.')) judgeItem(event.item, tools, notes);
    if (type === 'error') message = event.message;
    if (type === 'turn.failed') {
      failed = true;
      message = event.error?.message ?? message;
    }
    if (type === 'turn.completed') {
      finished = true;
      tokens = {
        input: event.usage?.input_tokens,
        cached: event.usage?.cached_input_tokens,
        output: event.usage?.output_tokens,
      };
    }
  }
  return {
    tools: [...tools],
    notes: [...notes],
    tokens,
    finished,
    failed,
    unread,
    message,
  };
}

const answered = (answer) => FINDING.test(answer) || NOTHING.test(answer);

// --- the claims as printed -------------------------------------------------------------------------------------------

// Both prompts ask for the same labels, so only the confidence is left out: one model tends to explain its own. A
// finding with neither a `**Where:**` nor a `**Problem:**` line is printed whole, because its claim may be in the
// confidence paragraph. That may hint at its writer, which is better than losing a sentence.

const LABELLED = /^\*\*(?:Where|Problem):\*\*/m;
/** The confidence paragraph and the blank lines around it: it ends at a blank line, a line starting `**`, or the end. */
const CONFIDENCE = /\n*^\*\*Confidence:\*\*.*(?:\n(?!\*\*|[ \t]*$).*)*\n*/gm;
/** What stands before a label that starts a line, to be made one blank line. */
const BEFORE_LABEL = /\s*\n(?=\*\*(?:Where|Problem|Example):\*\*)/g;

const findingsIn = (answer) =>
  answer
    .replace(/\r\n/g, '\n')
    .split(/^###[ \t]*Finding\b[ \t]*\d*[ \t]*[.:)—–-]*/m)
    .slice(1)
    .map((finding) =>
      (LABELLED.test(finding)
        ? finding.replace(CONFIDENCE, '\n\n').replace(BEFORE_LABEL, '\n\n')
        : finding
      ).trim(),
    );

// --- whether each read can be used -----------------------------------------------------------------------------------

/** Why Astra's answer can't be used, or null. A tool comes first: it matters even when the run also failed. */
function codexFailure(result, events, answer) {
  if (events.tools.length > 0)
    // "Later runs are held" is added once the run's line is saved: without that line nothing is held.
    return new DidNotRun('tool-use', `Astra used ${events.tools.join(', ')}`);
  if (result.timedOut)
    return new DidNotRun(
      'timeout',
      `Astra took over ${CODEX_LIMIT_MS / 60_000} minutes`,
    );
  if (result.code !== 0 || events.failed) {
    const said =
      events.message ||
      result.stderr.trim() ||
      result.failure?.message ||
      `exit ${result.code}`;
    if (!/usage limit/i.test(said)) return new DidNotRun('codex-error', said);
    const reset = /try again ((?:at|in) .+?)\.?\s*$/i.exec(said);
    return new DidNotRun('usage-limit', reset ? `try again ${reset[1]}` : said);
  }
  // The log is the only evidence that no tool was used, so it has to reach the end of the turn, and be read whole.
  if (!events.finished)
    return new DidNotRun('codex-error', 'the event log has no finished turn');
  if (events.unread)
    return new DidNotRun(
      'codex-error',
      'the event log has a line that cannot be read',
    );
  if (!answered(answer))
    return new DidNotRun(
      'bad-output',
      'the answer has neither a finding nor NO FINDINGS',
    );
  return null;
}

/** The comparison read. `done` gives its state for the log, and its answer. */
function startClaude(text, cwd) {
  const found = findClaude();
  if (!found)
    return {
      stop: () => false,
      done: Promise.resolve({
        state: 'failed',
        reason: 'not-installed',
        seconds: 0,
      }),
    };
  const [command, args, options] = found;
  const read = start(command, args, {
    cwd,
    input: text,
    limitMs: CLAUDE_LIMIT_MS,
    ...options,
  });
  let stopped = false;
  const judge = ({ timedOut, failure, code, stdout }) => {
    if (timedOut) return 'timeout';
    if (failure) return 'not-installed';
    if (code !== 0) return 'error';
    return answered(stdout) ? null : 'bad-output';
  };
  return {
    stop: () => (stopped = read.stop()),
    done: read.done.then((result) => {
      const { seconds, stdout: answer, stderr } = result;
      if (stopped) return { state: 'stopped', reason: null, seconds };
      const reason = judge(result);
      if (reason === null)
        return { state: 'ran', reason, seconds, tokens: null, answer };
      const detail = stderr.slice(-500);
      return { state: 'failed', reason, seconds, detail, answer };
    }),
  };
}

// --- the log ---------------------------------------------------------------------------------------------------------

const logFile = (store) => join(store, 'runs.jsonl');

const logText = (store) =>
  existsSync(logFile(store)) ? readFileSync(logFile(store), 'utf8') : '';

/** The log's entries, and how many of its lines can't be read. */
function readLog(store) {
  const entries = [];
  let unread = 0;
  for (const line of logText(store).split('\n')) {
    try {
      entries.push(JSON.parse(line));
    } catch {
      // Cut short, or half written by another session. A blank line is nothing.
      if (line.trim() !== '') unread += 1;
    }
  }
  return { entries, unread };
}

/** Lines are only ever added, so two sessions can write at once. */
function append(store, entry) {
  mkdirSync(store, { recursive: true });
  const line = { ...entry, time: new Date().toISOString() };
  // A line that was cut short, by a full disk for one, has no newline, and this one must not join it.
  const log = logText(store);
  const start = log === '' || log.endsWith('\n') ? '' : '\n';
  appendFileSync(logFile(store), `${start}${JSON.stringify(line)}\n`);
}

/** The first run that used a tool and has not been cleared. */
function heldRun(log) {
  const cleared = new Set(
    log.filter((e) => e.kind === 'clear').map((e) => e.id),
  );
  return log.find(
    (e) => e.kind === 'run' && e.reason === 'tool-use' && !cleared.has(e.id),
  );
}

// --- a run -----------------------------------------------------------------------------------------------------------

function newId() {
  const now = new Date();
  const two = (n) => String(n).padStart(2, '0');
  const day = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}`;
  const time = `${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
  return `${day}-${time}-${randomBytes(2).toString('hex')}`;
}

async function checkVersion([command, first], cwd) {
  const result = await start(command, [...first, '--version'], {
    cwd,
    limitMs: CODEX_LIMIT_MS,
  }).done;
  if (result.timedOut)
    throw new DidNotRun('timeout', '`codex --version` did not answer');
  if (result.code !== 0)
    throw new DidNotRun(
      'codex-error',
      `codex --version: ${result.stderr.trim() || result.failure?.message}`,
    );
  const version = /\d+\.\d+\.\d+[\w.-]*/.exec(result.stdout)?.[0];
  if (version !== CODEX_VERSION)
    throw new DidNotRun(
      'wrong-version',
      `codex is ${version ?? 'of no version'}, this script is pinned to ${CODEX_VERSION}`,
    );
}

/** Whether a folder is the home folder or inside it: by the path Codex is given, or by where that path leads. */
function underHome(folder) {
  const forms = (path) => [path, realpathSync.native(path)];
  return forms(homedir()).some((home) =>
    forms(folder).some((dir) => {
      const from = relative(home, dir);
      return !isAbsolute(from) && from.split(sep)[0] !== '..';
    }),
  );
}

/** End the run when Codex has personal instructions: it sends them whole, and the scan never sees them. */
function refuseInstructions() {
  // Read as Codex reads it, from the environment it is given: an empty CODEX_HOME counts as none.
  const set = process.env.CODEX_HOME;
  const folder = set || join(homedir(), '.codex');
  const found = ['AGENTS.md', 'AGENTS.override.md']
    .filter((name) => existsSync(join(folder, name)))
    // Named without the folder's own path, which holds the user name.
    .map((name) => `${set ? '$CODEX_HOME' : '~/.codex'}/${name}`);
  if (found.length > 0)
    throw new DidNotRun(
      'private-content',
      `Codex would add ${found.join(' and ')} to its request, so nothing is sent`,
    );
}

/** The private-content scan of the finished text: the pre-commit check never reads a commit message. */
function scan(text, work) {
  // Codex may send the path of the folder it works in, which holds the user name there and which no scan sees.
  if (underHome(work))
    throw new DidNotRun(
      'private-content',
      'the working folder is under the home folder',
    );
  // The scan skips the contents of a file with a NUL near its start, and passes it.
  if (text.includes('\0'))
    throw new DidNotRun(
      'private-content',
      'the text holds a NUL character, which the scan cannot read',
    );
  writeFileSync(join(work, 'text.txt'), text);
  // By name, from its own folder: the scan reads a file's path too.
  const result = spawnSync(process.execPath, [SCANNER, '--files', 'text.txt'], {
    cwd: work,
    encoding: 'utf8',
  });
  if (result.status !== 0)
    throw new DidNotRun('private-content', result.stderr || 'the scan failed');
}

/**
 * Send `text` to both at once, and give each one's findings and both answers as written. Throws DidNotRun when
 * Astra's answer can't be used.
 */
async function ask(text, work, [command, first], run, store) {
  const [astraFolder, claudeFolder] = ['codex', 'claude'].map((name) => {
    mkdirSync(join(work, name));
    return join(work, name);
  });
  const answerFile = join(work, 'answer.md');
  delete process.env.CLAUDE_CODE_EFFORT_LEVEL; // a session's own setting must not change the read
  const claude = startClaude(text, claudeFolder);
  try {
    const result = await start(
      command,
      [...first, ...codexArgs(astraFolder, answerFile)],
      { cwd: astraFolder, input: text, limitMs: CODEX_LIMIT_MS },
    ).done;
    const events = readEvents(result.stdout);
    // A tool voids the run whatever was answered, and nothing that can fail may stand between it and the hold.
    const answer =
      events.tools.length === 0 && existsSync(answerFile)
        ? readFileSync(answerFile, 'utf8')
        : '';
    const failure = codexFailure(result, events, answer);
    const { tools, notes, tokens } = events;
    run.astra = {
      state: failure ? 'failed' : 'ran',
      reason: failure?.reason ?? null,
      seconds: result.seconds,
      tokens,
      notes,
      tools,
    };
    if (failure) claude.stop(); // its answer alone could not count
    const { answer: other = '', ...comparison } = await claude.done;
    run.claude = comparison;
    if (failure) {
      if (['tool-use', 'codex-error', 'bad-output'].includes(failure.reason)) {
        try {
          mkdirSync(store, { recursive: true });
          writeFileSync(join(store, `${run.id}.codex.jsonl`), result.stdout);
        } catch (error) {
          // The verdict must still be logged: a tool-use run that leaves no line holds nothing.
          failure.message = `the raw log was not saved (${error.code}). ${failure.message}`;
        }
      }
      throw failure;
    }
    // A read that failed gives no claims, whatever it wrote.
    const read = comparison.state === 'ran';
    const claudeSaid = read
      ? other
      : `the read failed (${comparison.reason})\n\n${other}`;
    return {
      findings: {
        astra: findingsIn(answer),
        claude: read ? findingsIn(other) : [],
      },
      raw: `## Astra\n\n${answer.trimEnd()}\n\n## Claude\n\n${claudeSaid.trimEnd()}\n`,
    };
  } finally {
    claude.stop(); // an unexpected error must not leave it running; one that has ended is left alone
  }
}

const countOfClaims = (n) => `${n} claim${n === 1 ? '' : 's'}`;

/** Both sets of findings as one shuffled list that says nothing about who made which. */
function merge(found) {
  const claims = Object.entries(found).flatMap(([source, findings]) =>
    findings.map((finding) => ({ source, finding })),
  );
  for (let i = claims.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [claims[i], claims[j]] = [claims[j], claims[i]];
  }
  return claims;
}

/** Do a save that the verdict must outlive: the error's code when it fails, else null. */
function unsaved(save) {
  try {
    save();
    return null;
  } catch (error) {
    return error.code ?? error.name;
  }
}

/** A finished run: save its list, its raw answers and its log line, and give what to print. */
function finished(run, claims, raw, store) {
  const both = run.claude.state === 'ran';
  const list =
    claims
      .map((claim, i) => `### Claim ${i + 1}\n\n${claim.finding}\n`)
      .join('\n') || (both ? 'Both found nothing.\n' : 'No findings.\n');
  const save = (path, text) =>
    unsaved(() => {
      mkdirSync(store, { recursive: true });
      writeFileSync(path, text);
    });
  const file = join(store, `${run.id}.md`);
  const noList = save(file, list);
  // Not named in what is printed, which goes to whoever checks the claims. Nor is it `.md`: the checker searches
  // those for earlier findings, and this file says who wrote which.
  const noRaw = save(join(store, `${run.id}.raw.txt`), raw);
  const noLine = unsaved(() => append(store, run));
  const failed = both
    ? ''
    : `; the comparison read failed (${run.claude.reason}), so this item doesn't count`;
  const saved = noList ? '' : ` Saved to ${file}`;
  const lines = [
    `ran: ${countOfClaims(claims.length)}${failed}.${saved}`,
    noList && `The list was not saved (${noList}).`,
    noRaw && `The raw answers were not saved (${noRaw}).`,
    noLine &&
      `The run was not logged (${noLine}), so it can't be labelled and doesn't count.`,
  ];
  return `${lines.filter(Boolean).join('\n')}\n\n${list}`;
}

/** A run that did not happen: save its log line, and give what to print. */
function didNotRun(run, store) {
  const noLine = unsaved(() => append(store, run));
  const toolUse = run.reason === 'tool-use';
  const held =
    toolUse && !noLine ? '; later runs are held until it is cleared' : '';
  const unheld = toolUse
    ? ", so nothing is held: later runs won't stop by themselves"
    : '';
  const lost = noLine ? `The run was not logged (${noLine})${unheld}.\n` : '';
  return `did-not-run: ${run.reason}: ${run.detail}${held}\n${lost}`;
}

async function review(type, plan, store, isTest) {
  const began = Date.now();
  const run = {
    kind: 'run',
    id: newId(),
    type,
    target: plan.target,
    commits: plan.commits,
    test: isTest,
    state: 'did-not-run',
    reason: null,
    detail: null,
    astra: { state: 'not-started' },
    claude: { state: 'not-started' },
    sources: [],
  };
  // Outside the home folder: on Windows the temp folder is inside it.
  const base = (WINDOWS && process.env.ProgramData) || tmpdir();
  const work = mkdtempSync(join(base, 'astra-review-'));
  let claims; // set when the run finished
  let raw;
  try {
    const held = heldRun(readLog(store).entries);
    if (held)
      throw new DidNotRun(
        'held',
        `run ${held.id} used ${held.astra.tools.join(', ')}; once the owner agrees: clear ${held.id}`,
      );
    const codex = findCodex();
    await checkVersion(codex, work);
    const text = plan.text();
    scan(text, work);
    refuseInstructions();
    const answers = await ask(text, work, codex, run, store);
    claims = merge(answers.findings);
    raw = answers.raw;
    run.state = 'ran';
    run.sources = claims.map((claim) => claim.source);
  } catch (error) {
    if (!(error instanceof DidNotRun)) throw error;
    run.reason = error.reason;
    run.detail = error.message.replace(/\s+/g, ' ').trim().slice(0, 600);
    process.exitCode = 3;
  } finally {
    // A process that is still closing can hold the folder on Windows; the answer matters more than the folder.
    try {
      rmSync(work, { recursive: true, force: true, maxRetries: 5 });
    } catch (error) {
      process.stderr.write(
        `astra-review: left a temp folder: ${error.message}\n`,
      );
    }
  }
  run.seconds = Math.round((Date.now() - began) / 1000);
  const said = claims
    ? finished(run, claims, raw, store)
    : didNotRun(run, store);
  process.stdout.write(`${run.id}\n${said}`);
}

// --- labels, clear and summary ---------------------------------------------------------------------------------------

/** The claim a `same-as-N` label names, or undefined for any other label. */
const sameAs = (label) => /^same-as-(\d+)$/.exec(label)?.[1];

/** The `real` and `elsewhere` findings of one run by who made them. A same-as claim joins the one it names. */
function tally(sources, labels) {
  const groups = new Map();
  sources.forEach((source, i) => {
    const root = sameAs(labels[i + 1]) ?? String(i + 1);
    groups.set(root, (groups.get(root) ?? new Set()).add(source));
  });
  const counts = { astra: 0, claude: 0, both: 0 };
  for (const [root, finders] of groups)
    if (labels[root] === 'real' || labels[root] === 'elsewhere')
      counts[finders.size > 1 ? 'both' : [...finders][0]] += 1;
  return counts;
}

const tallyLine = ({ astra, claude, both }) =>
  `real or elsewhere: Astra alone ${astra}, Claude alone ${claude}, both ${both}`;

/** Each labelled run's labels; a later line wins. */
const labelsOf = (log) =>
  new Map(log.filter((e) => e.kind === 'labels').map((e) => [e.id, e.labels]));
const isLabelled = ({ id, sources }, labels) =>
  sources.every((_, i) => labels.get(id)?.[i + 1] !== undefined);

/** The items among `runs` that section 7 of the design counts: both read it, and every claim has a label. */
const itemsIn = (runs, labels) =>
  runs.filter(
    (r) =>
      r.state === 'ran' && r.claude.state === 'ran' && isLabelled(r, labels),
  );
const ITEMS_TO_DECIDE = 15; // for each kind, section 7

/** A logged time as the owner reads a clock: Central, to the minute. */
const central = (time) =>
  `${new Date(time).toLocaleString('sv-SE', { timeZone: 'America/Chicago', dateStyle: 'short', timeStyle: 'short' })} CT`;

function record(store, id, pairs) {
  const before = readLog(store).entries;
  const run = before.find((e) => e.kind === 'run' && e.id === id);
  if (!run) usage(`no run ${id}`);
  if (run.state !== 'ran')
    usage(`run ${id} did not happen, so it has no claims`);
  const labels = {};
  for (const pair of pairs) {
    const [, claim, label] =
      LABEL.exec(pair) ?? usage(`not a claim and a label: ${pair}`);
    if (claim in labels) usage(`claim ${claim} is labelled twice`);
    labels[claim] = label;
  }
  const claims = run.sources.map((_, i) => String(i + 1));
  const given = Object.keys(labels);
  if (given.length !== claims.length || !claims.every((n) => n in labels))
    usage(
      `run ${id} has ${countOfClaims(claims.length)}: label each of them and no other`,
    );
  for (const [claim, label] of Object.entries(labels)) {
    const other = sameAs(label);
    if (other === undefined) continue;
    if (other === claim || !(other in labels) || sameAs(labels[other]))
      usage(`claim ${claim}: ${label} must name a claim with its own label`);
  }
  const earlier = before.findLast((e) => e.kind === 'labels' && e.id === id);
  append(store, { kind: 'labels', id, labels });
  const log = readLog(store).entries;
  const sameType = log.filter(
    (e) => e.kind === 'run' && e.type === run.type && !e.test,
  );
  const items = itemsIn(sameType, labelsOf(log)).length;
  const due =
    items >= ITEMS_TO_DECIDE ? ', so section 7 of the design applies' : '';
  const names = { astra: 'Astra', claude: 'Claude' };
  const rows = run.sources.map(
    (source, i) => `claim ${i + 1} (${names[source]}): ${labels[i + 1]}`,
  );
  const lines = [
    `recorded ${id}`,
    earlier && `replaces the labels recorded at ${central(earlier.time)}`,
    ...rows,
    tallyLine(tally(run.sources, labels)),
    `${run.type}: ${items} of ${ITEMS_TO_DECIDE} items${due}`,
  ];
  process.stdout.write(`${lines.filter(Boolean).join('\n')}\n`);
}

function clear(store, id) {
  const log = readLog(store).entries;
  const used = log.some(
    (e) => e.kind === 'run' && e.id === id && e.reason === 'tool-use',
  );
  if (!used || log.some((e) => e.kind === 'clear' && e.id === id))
    usage(`no tool-use run ${id} is waiting to be cleared`);
  append(store, { kind: 'clear', id });
  process.stdout.write(`cleared ${id}\n`);
}

function summary(store) {
  const { entries: log, unread } = readLog(store);
  const runs = log.filter((e) => e.kind === 'run');
  const labels = labelsOf(log);
  const out = [];
  for (const isTest of [false, true])
    for (const type of ['doc', 'diff']) {
      const mine = runs.filter((r) => r.type === type && r.test === isTest);
      const ran = mine.filter((r) => r.state === 'ran');
      const not = mine.filter((r) => r.state !== 'ran');
      const reasons = Object.entries(Object.groupBy(not, (r) => r.reason))
        .map(([reason, list]) => `${reason} ${list.length}`)
        .join(', ');
      const items = itemsIn(ran, labels);
      const total = { astra: 0, claude: 0, both: 0 };
      for (const r of items)
        for (const [who, n] of Object.entries(
          tally(r.sources, labels.get(r.id) ?? {}),
        ))
          total[who] += n;
      out.push(
        isTest ? `${type}, --test runs` : type,
        `  ran: ${ran.length}`,
        `  did-not-run: ${not.length}${reasons && ` (${reasons})`}`,
        `  items that count: ${items.length}`,
        `  ${tallyLine(total)}`,
      );
    }
  const open = runs.filter((r) => r.state === 'ran' && !isLabelled(r, labels));
  out.push(`no labels yet: ${open.map((r) => r.id).join(' ') || 'none'}`);
  if (unread > 0) out.push(`lines of the log that cannot be read: ${unread}`);
  process.stdout.write(`${out.join('\n')}\n`);
}

// --- the command line ------------------------------------------------------------------------------------------------

function parse(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        base: { type: 'string' },
        head: { type: 'string' },
        test: { type: 'boolean' },
      },
    });
  } catch (error) {
    usage(error.message);
  }
  const [name, ...args] = parsed.positionals;
  if (name === undefined) usage('no command');
  if (!Object.hasOwn(COMMANDS, name)) usage(`unknown command: ${name}`);
  const { options, args: count } = COMMANDS[name];
  const stray = Object.keys(parsed.values).find((o) => !options.includes(o));
  if (stray) usage(`${name} takes no --${stray}`);
  if (args.length < count[0] || args.length > count[1])
    usage(`wrong number of arguments for ${name}`);
  return { name, args, values: parsed.values };
}

async function main(argv) {
  const { name, args, values } = parse(argv);
  const { root, store } = repository();
  if (name === 'record') record(store, args[0], args.slice(1));
  else if (name === 'clear') clear(store, args[0]);
  else if (name === 'summary') summary(store);
  else {
    const plan =
      name === 'diff' ? planDiff(root, values) : planDoc(root, args[0]);
    await review(name, plan, store, values.test === true);
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof UsageError)) throw error;
  process.stderr.write(`astra-review: ${error.message}\n${USAGE}\n`);
  process.exitCode = 2;
}
