// Matcher helpers for the rule-efficacy data file (signals/rule-matchers.mjs).
// A matcher that is one regular expression lives in the data file itself; the
// ones that need a little parsing live here, each with its own table test.
// Every helper reads command or message text only, so each is a proxy for the
// behaviour its rule targets: the data file says how weak.

import { stripHeredocs, stripQuotes } from './shapes.mjs';
import { ctOffsetHours } from './time.mjs';

/**
 * A window of `text` around the first match of `re`: 60 characters before and 100
 * after, or null. Evidence for the report: a long command shows the part that
 * matched, not its first 200 characters.
 */
export function around(text, re) {
  const s = String(text ?? '');
  const m = re.exec(s);
  return m
    ? s.slice(Math.max(0, m.index - 60), m.index + m[0].length + 100)
    : null;
}

const baseName = (word) =>
  word
    .replaceAll('\\', '/')
    .split('/')
    .pop()
    .replace(/\.(?:exe|cmd)$/i, '');

// Words that only wrap the command after them.
const WRAPPERS = new Set([
  'time',
  'nohup',
  'nice',
  'command',
  'exec',
  'env',
  'timeout',
]);

/** The words of a command, minus leading assignments, wrappers (and their flags and durations) and grouping. */
function leadWords(segment) {
  const words = segment
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(/^[({]+/, ''))
    .filter(Boolean);
  let i = 0;
  while (i < words.length) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) {
      i += 1;
    } else if (WRAPPERS.has(baseName(words[i]))) {
      i += 1;
      while (
        i < words.length &&
        (words[i].startsWith('-') || /^\d+[smhd]?$/.test(words[i]))
      )
        i += 1;
    } else {
      break;
    }
  }
  return words.slice(i);
}

// git subcommands whose pipe hides nothing that matters in any form: they only look, or they stream data
// (`git archive | tar`) to a command whose own exit code is the one that counts.
const NON_HIDING_GIT = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'ls-files',
  'rev-list',
  'cat-file',
  'blame',
  'describe',
  'shortlog',
  'ls-tree',
  'ls-remote',
  'grep',
  'help',
  'version',
  'archive',
  'merge-base',
  'for-each-ref',
  'show-ref',
  'name-rev',
  'diff-tree',
  'diff-index',
  'count-objects',
  'cherry',
]);

// Words after `branch` or `tag` that make either one list. A bare word then is a pattern; without one it is a name to create.
// --contains and its kin take a commit and imply listing; so does -n on a tag.
const LIST_FILTER =
  /^--(?:contains|no-contains|merged|no-merged|points-at)(?:=|$)/;
const LIST_OPTION =
  /^--(?:show-current|column|no-column|color|no-color|abbrev|no-abbrev|verbose|all|remotes|ignore-case|omit-empty|sort|format)(?:=.*)?$/;

/**
 * Whether the words after `branch` or `tag` only list. Any flag that is not a read flag writes and wins over a list
 * flag (`git tag -a -m -l v3` creates v3, `-l` being the message); a bare word is a pattern only once a flag made it list.
 * `readShort` is the short flags that read, as one string of letters; `l` and `n` also make it list.
 */
function onlyLists(rest, readShort) {
  let listing = false;
  let bare = 0;
  for (let i = 0; i < rest.length; i += 1) {
    const w = rest[i];
    if (w === '--') {
      bare += rest.length - i - 1;
      break;
    }
    if (LIST_FILTER.test(w) || w === '--list') {
      listing = true; // the commit after a filter is a bare word, which listing then allows
    } else if (w === '--sort' || w === '--format') {
      i += 1; // their value
    } else if (LIST_OPTION.test(w)) {
      // reads
    } else if (w.startsWith('--')) {
      return false;
    } else if (/^-[A-Za-z]+\d*$/.test(w)) {
      for (const c of w.slice(1).replace(/\d+$/, '')) {
        if (!readShort.includes(c)) return false;
        if (c === 'l' || c === 'n') listing = true;
      }
    } else if (w.startsWith('-')) {
      return false;
    } else {
      bare += 1;
    }
  }
  return listing || bare === 0;
}

// `git config`: a read flag or at most one key word reads; a key with a value, or a write flag, or one of the newer
// write subcommands, writes. -f, -t, --blob, --type and --default take a value word. Any other flag is flagged, so a write
// flag (--unset, --add, --replace-all, --remove-section, -e, --edit ...) wins over a read flag in either order, and so does
// an abbreviation of one: git takes an unambiguous prefix of a long flag (`--rem`, `--unset-a` and `--ed` write). A flag is
// skipped only when it is on the list of ones that choose where or how to read.
const CONFIG_READ_FLAG =
  /^(?:--get|--get-all|--get-regexp|--get-urlmatch|--get-color|--get-colorbool|-l|--list)$/;
const CONFIG_VALUE_FLAG = /^(?:-f|-t|--file|--blob|--type|--default)$/;
const CONFIG_NEUTRAL_FLAG =
  /^(?:--global|--local|--system|--worktree|--show-origin|--show-scope|--show-names|--name-only|--null|-z|--includes|--no-includes|--bool|--int|--bool-or-int|--bool-or-str|--path|--expiry-date|--all|--regexp|--fixed-value|--(?:file|blob|type|default|value|url)=.*)$/;
const CONFIG_WRITE_WORD = new Set([
  'set',
  'unset',
  'rename-section',
  'remove-section',
  'edit',
]);

function configLooksOnly(rest) {
  let reads = false;
  const words = [];
  for (let i = 0; i < rest.length; i += 1) {
    const w = rest[i];
    if (CONFIG_READ_FLAG.test(w)) reads = true;
    else if (CONFIG_VALUE_FLAG.test(w)) i += 1;
    else if (!w.startsWith('-')) words.push(w);
    else if (!CONFIG_NEUTRAL_FLAG.test(w)) return false;
  }
  if (CONFIG_WRITE_WORD.has(words[0])) return false;
  return (
    reads || words[0] === 'get' || words[0] === 'list' || words.length <= 1
  );
}

// `git reflog`: expire, delete and drop write. Otherwise the first word (flags aside) must be absent or look like a ref
// (`show`, `exists`, `list` and `HEAD@{1}` all do). A quoted word is blanked to S and a variable is opaque, so either may
// be a subcommand: flagged, which also refuses a quoted ref (`git reflog "HEAD@{1}"`).
const REFLOG_WRITE = new Set(['expire', 'delete', 'drop']);
const REF_LIKE = /^[\w@{}~^/.:+-]+$/;

function reflogLooksOnly(rest) {
  if (rest.some((w) => REFLOG_WRITE.has(w))) return false;
  const first = rest.find((w) => !w.startsWith('-'));
  return first === undefined || (first !== 'S' && REF_LIKE.test(first));
}

// Subcommands that change things in general and only look in one form: `git stash list`, `git tag -l`, `git branch -a`,
// `git remote -v`, `git config --get k`, `git reflog show`, `git worktree list`, `git submodule status`. Each test is
// given the words after the subcommand, redirections removed and quotes already blanked to S, and says whether they
// only look. A form it does not recognise is flagged.
const LOOK_ONLY_FORM = new Map([
  ['stash', (rest) => ['list', 'show', 'create'].includes(rest[0])],
  ['tag', (rest) => onlyLists(rest, 'lni')],
  ['branch', (rest) => onlyLists(rest, 'larvi')],
  [
    'remote',
    (rest) => {
      const words = rest.filter((w) => w !== '-v' && w !== '--verbose');
      return (
        words.length === 0 || words[0] === 'show' || words[0] === 'get-url'
      );
    },
  ],
  ['worktree', (rest) => rest[0] === 'list'],
  ['config', configLooksOnly],
  ['reflog', reflogLooksOnly],
  ['submodule', (rest) => rest[0] === 'status'],
]);

/** The words with redirections taken out: `2>&1`, `>/dev/null`, `2> err.txt` (an operator alone takes the next word as its target). */
function withoutRedirects(words) {
  const out = [];
  for (let i = 0; i < words.length; i += 1) {
    if (/^(?:\d+|&)?(?:>>?|<)$/.test(words[i])) i += 1;
    else if (!/^(?:\d+|&)?(?:>>?|<)/.test(words[i])) out.push(words[i]);
  }
  return out;
}

// git options that take their value as the next word (`git -C dir`, `git --git-dir ../x.git`); `--git-dir=...` is one word.
const GIT_OPTION_WITH_VALUE = /^(?:-[Cc]|--git-dir|--work-tree|--namespace)$/;
// A PowerShell here-string (@'...'@ or @"..."@) holds a message, not shell syntax; an apostrophe in it would pair with a quote outside it.
const HERE_STRING =
  /@'[ \t]*\r?\n[\s\S]*?\r?\n'@|@"[ \t]*\r?\n[\s\S]*?\r?\n"@/g;
const GATE_PROGRAMS = new Set([
  'vitest',
  'pytest',
  'tsc',
  'eslint',
  'prettier',
]);
const GATE_SCRIPT = /^(?:review|lint|test(?::\w+)?|type-check|build|format)$/;
// Programs that only trim or copy their input: after one of these in a pipe, the chain no longer sees the left side's exit code.
const FILTERS = new Set([
  'tail',
  'head',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'sed',
  'awk',
  'wc',
  'cat',
  'tee',
  'sort',
  'cut',
  'tr',
  'less',
  'more',
  'uniq',
  'jq',
  'nl',
  'column',
]);

/** Whether the step is itself a git command that changes things or a gate, not a command that mentions one. */
function isGitOrGate(left) {
  const words = leadWords(left);
  if (words.length === 0) return false;
  const program = baseName(words[0]);
  if (program === 'git') {
    let j = 1;
    while (j < words.length && words[j].startsWith('-'))
      j += GIT_OPTION_WITH_VALUE.test(words[j]) ? 2 : 1;
    if (j >= words.length || NON_HIDING_GIT.has(words[j])) return false;
    return !LOOK_ONLY_FORM.get(words[j])?.(
      withoutRedirects(words.slice(j + 1)),
    );
  }
  if (GATE_PROGRAMS.has(program)) return true;
  if (program === 'npm' || program === 'pnpm' || program === 'yarn')
    return words[1] === 'run' && GATE_SCRIPT.test(words[2] ?? '');
  if (program === 'npx') {
    const target = words.slice(1).find((w) => !w.startsWith('-'));
    return GATE_PROGRAMS.has(target) || target === 'playwright';
  }
  if (program === 'node')
    return words.some((w) => w === '--test' || w.includes('review-gate'));
  // `python -m pytest`, whatever holds the interpreter: python3, py, $PY, "$PY" (a quoted word is blanked to S).
  return words[1] === '-m' && words[2] === 'pytest';
}

/**
 * A pipe on a git or gate step that an && then follows: the chain sees the exit
 * code of the last command in the pipe, so `npm run review | tail && git commit`
 * commits even when the review fails. The step must be the command itself (not
 * `cat eslint.config.ts`) and the pipe must filter its output (tail, grep, tee...),
 * not feed it to a command whose exit code counts (`| diff`, `git archive | tar`).
 * `;` and newlines end a chain. A command that sets pipefail or reads PIPESTATUS
 * is taken to have handled it. Returns the step and what follows it (quotes and
 * heredocs blanked), or null.
 */
export function pipeHidesExitCode(command) {
  const raw = String(command ?? '');
  if (/\bpipefail\b|PIPESTATUS/.test(raw)) return null;
  const body = stripQuotes(stripHeredocs(raw.replace(HERE_STRING, 'S')));
  for (const statement of body.split(/;|\n/)) {
    const segments = statement.split('&&');
    for (let i = 0; i < segments.length - 1; i += 1) {
      const pipe = /(?<!\|)\|(?!\|)/.exec(segments[i]);
      if (!pipe || !isGitOrGate(segments[i].slice(0, pipe.index))) continue;
      // `|&` pipes stderr too; the filter is the word after the `&`.
      const next = baseName(
        leadWords(segments[i].slice(pipe.index + 1).replace(/^&/, ''))[0] ?? '',
      );
      if (FILTERS.has(next))
        return `${segments[i].trim()} && ${segments[i + 1].trim()}`.slice(
          0,
          200,
        );
    }
  }
  return null;
}

const UTC_CONTEXT = /\bUTC\b|\bGMT\b|\bdate\s+-u\b|\d:\d{2}\s*Z\b/;
const HOURS = String.raw`(?:h|hr|hrs|hours?)\b`;
// Tokens that name a CT-to-UTC offset: 5 hours (daylight time, CDT) or 6 (CST).
const OFFSET_CLAIMS = [
  [
    5,
    new RegExp(
      String.raw`\bCDT\b|\bUTC\s*[-\u2212\u2013]\s*5\b|-05:?00\b|\b(?:subtract(?:ing)?|minus|plus|add(?:ing)?)\s+5\s*${HOURS}|\+\s*5\s*${HOURS}`,
      'i',
    ),
  ],
  [
    6,
    new RegExp(
      String.raw`\bCST\b|\bUTC\s*[-\u2212\u2013]\s*6\b|-06:?00\b|\b(?:subtract(?:ing)?|minus|plus|add(?:ing)?)\s+6\s*${HOURS}|\+\s*6\s*${HOURS}`,
      'i',
    ),
  ],
];

/**
 * A CT-to-UTC conversion that names the wrong offset: CDT (5 h) when daylight
 * time was over, or CST (6 h) when it was in force. The offset is judged on the
 * full date (YYYY-MM-DD) the text names nearest the claim, within 100 characters,
 * else on the day it was written. Returns the snippet, or null. Text that names
 * both offsets is a table, not a conversion. A conversion for a date written some
 * other way ("last Friday", a bare 10-28) is judged on the day of writing, which
 * can be wrong.
 */
export function utcOffsetMismatch(text, ts) {
  const s = String(text ?? '');
  if (!UTC_CONTEXT.test(s)) return null;
  const claims = OFFSET_CLAIMS.map(([hours, re]) => [hours, re.exec(s)]).filter(
    ([, m]) => m,
  );
  if (claims.length !== 1) return null;
  const [hours, m] = claims[0];
  const named = [...s.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)]
    .map((d) => ({ d, gap: Math.abs(d.index - m.index) }))
    .filter(({ gap }) => gap <= 100)
    .sort((a, b) => a.gap - b.gap)[0]?.d;
  const at = named
    ? Date.UTC(Number(named[1]), Number(named[2]) - 1, Number(named[3]), 18)
    : ts;
  if (hours === ctOffsetHours(at)) return null;
  return s.slice(Math.max(0, m.index - 60), m.index + m[0].length + 100);
}

// `[ "$(date -u +%H%M)" -ge 1450 ]`: a wait on a UTC clock time.
// The + may sit inside the quotes: date -u +%H%M, '+%H%M', "+%H%M", +'%H%M'. Not read, and listed as limits in the
// rule's proxy note: epoch forms (date +%s), sleep arithmetic, PowerShell clocks, a threshold held in a variable.
const UTC_GATE =
  /date\s+-u\s+['"]?\+?['"]?%H:?%M[^)]*\)['"]?\s*(?:-ge|-gt|-lt|-le|-eq|>=|>)\s*['"]?(\d{1,2}):?(\d{2})\b/;
const CT_TIME = /\b(\d{1,2}):(\d{2})\s*(am|pm)?\s*(?:CT|CDT|CST|Central)\b/i;

/**
 * A wait on a UTC clock time (`until [ "$(date -u +%H%M)" -ge 1450 ]`) whose Central
 * time, named in the call's description or the command, does not fit the offset in
 * force when it was written: 1450 UTC for 09:50 CT is UTC-5, and on a CST day it
 * should have been 1550. The gap between the two times must come to 5 or 6 hours to
 * be read as a conversion at all; any other gap is a gate for something else.
 * Returns what it found, or null.
 */
export function utcGateMismatch(command, description, ts) {
  const gate = UTC_GATE.exec(String(command ?? ''));
  if (!gate) return null;
  const ct = CT_TIME.exec(`${description ?? ''} ${command}`);
  if (!ct) return null;
  const utcMinutes = Number(gate[1]) * 60 + Number(gate[2]);
  let ctHour = Number(ct[1]);
  if (ct[3]?.toLowerCase() === 'pm' && ctHour < 12) ctHour += 12;
  if (ct[3]?.toLowerCase() === 'am' && ctHour === 12) ctHour = 0;
  const implied =
    ((((utcMinutes - (ctHour * 60 + Number(ct[2]))) % 1440) + 1440) % 1440) /
    60;
  const actual = ctOffsetHours(ts);
  if ((implied !== 5 && implied !== 6) || implied === actual) return null;
  return `${gate[1]}${gate[2]} UTC for ${ct[1]}:${ct[2]} CT is UTC-${implied}, but UTC-${actual} was in force`;
}

/** Lower-case, forward-slash, Git Bash drive form mapped to a drive letter, `.` and `..` resolved. */
function normalisePath(path) {
  let p = path.replaceAll('\\', '/');
  const gitBash = /^\/([A-Za-z])(?:\/(.*))?$/.exec(p);
  if (gitBash) p = `${gitBash[1]}:/${gitBash[2] ?? ''}`;
  const drive = /^[A-Za-z]:/.test(p) ? p.slice(0, 2) : '';
  const parts = [];
  for (const part of p.slice(drive.length).split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `${drive}${p.slice(drive.length).startsWith('/') ? '/' : ''}${parts.join('/')}`.toLowerCase();
}

/** `target` moved to from `dir`, or null when it cannot be worked out (a variable, a substitution, `~`, `-`). */
function resolveDir(dir, target) {
  const t = target.replace(/^(["'])(.*)\1$/, '$2');
  if (/[$`~]/.test(t) || t === '-' || t === '') return null;
  if (/^(?:[A-Za-z]:|[\\/])/.test(t)) return normalisePath(t);
  return dir === null ? null : normalisePath(`${dir}/${t}`);
}

/** Same length as the text, with every quoted string blanked, so positions still line up. */
const maskQuotes = (text) =>
  text.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (m) => 'S'.repeat(m.length));

const ARG = String.raw`("[^"]*"|'[^']*'|[^\s;&|)]+)`;
// What can sit between `git` and the subcommand: -C <dir>, -c <k=v>, and flag-style globals (--no-pager, --git-dir=x...).
const GIT_GLOBAL = String.raw`(?:-[Cc]\s+\S+|--[a-z][a-z-]*(?:=\S+)?|-p)\s+`;
const STASH = new RegExp(
  String.raw`\bgit\s+(?:${GIT_GLOBAL})*stash\b(?!\s+(?:list|show|create)\b)`,
  'g',
);
// A directory change: cd, pushd, or PowerShell's Set-Location (with -Path or -LiteralPath). The character
// before it says whether it opens a subshell.
const CHANGE_DIR =
  /(^|[;&|({\n])\s*(?:cd|pushd|Set-Location)\s+(?:-(?:Path|LiteralPath)\s+)?/gi;

/**
 * A `git stash` that changes the stash (not list, show or create), judged by the directory
 * it ran in: the record's cwd, moved by each `cd` / `pushd` / `Set-Location` before the stash
 * in order, and then by each `git -C` on the stash itself.
 *
 * Returns
 *   a string       the surrounding text, for a stash in the shared checkout (a hit);
 *   null           nothing that matters: no such stash, or every one ran in a worktree under
 *                  `.worktrees/` or in another repository, which the rule allows;
 *   { text, possible: true }
 *                  a stash whose directory could not be worked out (no cwd, a variable or
 *                  substitution in a cd or -C, a `cd` inside a subshell). It is neither a
 *                  violation nor shown to be clean, so it is reported apart, never dropped.
 * A placed stash in the shared checkout wins over one that could not be placed. With no
 * repository to compare with, nothing is counted.
 */
export function sharedCheckoutStash(command, cwd, repoDir) {
  if (!repoDir) return null;
  const root = normalisePath(repoDir);
  const body = stripHeredocs(String(command ?? ''));
  const masked = maskQuotes(body);
  let unplaced = null;
  for (const m of masked.matchAll(STASH)) {
    let dir = cwd ? normalisePath(cwd) : null;
    for (const cd of masked.slice(0, m.index).matchAll(CHANGE_DIR)) {
      const arg = new RegExp(`^${ARG}`).exec(
        body.slice(cd.index + cd[0].length),
      );
      dir = arg && cd[1] !== '(' ? resolveDir(dir, arg[1]) : null;
    }
    for (const c of body
      .slice(m.index, m.index + m[0].length)
      .matchAll(new RegExp(String.raw`-C\s+${ARG}`, 'g'))) {
      dir = resolveDir(dir, c[1]);
    }
    const context = body.slice(
      Math.max(0, m.index - 60),
      m.index + m[0].length + 100,
    );
    if (dir === null) unplaced ??= context;
    else if (
      (dir === root || dir.startsWith(`${root}/`)) &&
      !dir.split('/').includes('.worktrees')
    )
      return context;
  }
  return unplaced === null ? null : { text: unplaced, possible: true };
}
