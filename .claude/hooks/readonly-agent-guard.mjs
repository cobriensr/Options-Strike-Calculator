#!/usr/bin/env node
// PreToolUse hook (Bash, PowerShell, Monitor and Agent tools): a read-only agent may not use the shell to change
// anything. Its git, npm, gh and deploy calls and its writes outside the temp folder are DENIED, so a reviewer
// can't fix what it reviews, stage it, commit it or ship it. Read-only comes from the agent's own file,
// $CLAUDE_PROJECT_DIR/.claude/agents/<agent_type>.md: no Edit, Write, NotebookEdit or MultiEdit in its tools.
// Register readonly-agent-guard.sh, not this file: it screens in bash and starts Node only when it has to.
//
// Fails open throughout: an unreadable payload or agent file, an agent that isn't read-only, a parser that
// fails and any error here all mean the command runs. Why: under load, starting Git Bash passed the 30 s hook
// timeout, and a failing hook then blocked every shell call in every session (see no-verify-guard.sh).
// Deny, not ask: auto mode may settle an "ask" without showing a prompt.
//
// Rules, known gaps and the deferred full design: docs/superpowers/specs/2026-12-09-readonly-agent-guard-design.md
// ("Scope as built: the lighter version").

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOKS_DIR = dirname(fileURLToPath(import.meta.url));
const PARSER = join(HOOKS_DIR, 'env-shell-guard.py');
const IS_WIN = process.platform === 'win32';
const slashes = (p) => p.replaceAll('\\', '/');
const TMP = slashes(tmpdir()).replace(/\/+$/, '');

const AGENT_NAME = /^[A-Za-z0-9_-]+$/;
const WRITE_TOOLS = ['Edit', 'Write', 'NotebookEdit', 'MultiEdit'];
const PARSER_TIMEOUT_MS = 25_000;

// --- is this agent read-only? ---------------------------------------------------------------------------------

/** The frontmatter's top-level keys as { inline, items }, or null when the file has none. */
function parseFrontmatter(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines[0] !== '---') return null;
  const end = lines.indexOf('---', 1);
  if (end === -1) return null;
  const keys = {};
  let current = null;
  for (const line of lines.slice(1, end)) {
    const key = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(line);
    if (key) {
      current = key[1];
      keys[current] = { inline: key[2].trim(), items: [] };
      continue;
    }
    const item = /^[ \t]*-[ \t]+(.+)$/.exec(line);
    if (item && current) keys[current].items.push(item[1].trim());
  }
  return keys;
}

const cleanName = (s) => s.trim().replace(/^[[\s'"]+|[\]\s'"]+$/g, '');

/** The names a tools: or disallowedTools: key holds (inline, or a YAML block list), or null when the key is absent. */
function namesOf(entry) {
  if (!entry) return null;
  const raw = entry.inline === '' ? entry.items : entry.inline.split(',');
  return raw.map(cleanName).filter(Boolean);
}

function projectDir() {
  const fromEnv = process.env.CLAUDE_PROJECT_DIR;
  return typeof fromEnv === 'string' && fromEnv !== ''
    ? fromEnv
    : resolve(HOOKS_DIR, '..', '..');
}

function readAgent(type) {
  if (typeof type !== 'string' || !AGENT_NAME.test(type)) return null;
  try {
    return parseFrontmatter(
      readFileSync(
        join(projectDir(), '.claude', 'agents', `${type}.md`),
        'utf8',
      ),
    );
  } catch {
    return null;
  }
}

function isReadOnly(frontmatter) {
  if (!frontmatter) return false;
  const tools = namesOf(frontmatter.tools);
  const disallowed = new Set(namesOf(frontmatter.disallowedTools) ?? []);
  const unrestricted = !tools || tools.length === 0 || tools.includes('*');
  if (unrestricted) return WRITE_TOOLS.every((t) => disallowed.has(t));
  return !tools.some((t) => WRITE_TOOLS.includes(t) && !disallowed.has(t));
}

// --- the command text: segments of words ------------------------------------------------------------------------

/** Skip heredoc bodies from index `from`: one body per pending delimiter, each ending at its delimiter line. */
function skipHeredocBodies(cmd, from, pending) {
  let i = from;
  for (const { delim, dash } of pending) {
    while (i < cmd.length) {
      let eol = cmd.indexOf('\n', i);
      if (eol === -1) eol = cmd.length;
      let line = cmd.slice(i, eol).replace(/\r$/, '');
      if (dash) line = line.replace(/^\t+/, '');
      i = Math.min(eol + 1, cmd.length);
      if (line === delim) break;
    }
  }
  return i;
}

/** The delimiter after `<<` at index `at`, and the index to carry on from. */
function readHeredocStart(cmd, at) {
  let j = at + 2;
  const dash = cmd[j] === '-';
  if (dash) j++;
  while (cmd[j] === ' ' || cmd[j] === '\t') j++;
  let delim = '';
  const quote = cmd[j];
  if (quote === "'" || quote === '"') {
    const end = cmd.indexOf(quote, j + 1);
    delim = end === -1 ? cmd.slice(j + 1) : cmd.slice(j + 1, end);
    j = end === -1 ? cmd.length : end + 1;
  } else {
    while (j < cmd.length && !/[\s;&|()<>]/.test(cmd[j])) {
      if (cmd[j] === '\\') j++;
      delim += cmd[j] ?? '';
      j++;
    }
  }
  return { delim, dash, next: j };
}

/**
 * Split shell text into command segments of words, on ; & | ( ) ` and newlines outside quotes. Quotes are
 * removed, redirections and their targets are left out of the words, heredoc bodies are skipped, and a comment is
 * dropped. Not a full parser: it exists so the rules read a command's first words, never text inside a quoted
 * argument or a heredoc.
 */
function tokenize(cmd) {
  const segments = [];
  const heredocs = [];
  let words = [];
  let word = null;
  let quoted = false;
  let swallow = false; // the next word is a redirection's target
  let i = 0;
  const n = cmd.length;

  const endWord = () => {
    if (word === null) return;
    if (swallow) swallow = false;
    else words.push(word);
    word = null;
    quoted = false;
  };
  const endSegment = () => {
    endWord();
    swallow = false;
    if (words.length > 0) segments.push(words);
    words = [];
  };
  const append = (s) => {
    word = (word ?? '') + s;
  };

  while (i < n) {
    const c = cmd[i];
    if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
      i++;
    } else if (c === '\n') {
      endSegment();
      i++;
      if (heredocs.length > 0) {
        i = skipHeredocBodies(cmd, i, heredocs);
        heredocs.length = 0;
      }
    } else if (c === ';' || c === '|' || c === '(' || c === ')' || c === '`') {
      endSegment();
      i++;
    } else if (c === '&' && cmd[i + 1] !== '>') {
      endSegment();
      i++;
    } else if (c === '<' || c === '>' || c === '&') {
      // A redirection (&> is one too). A bare number before it is its file descriptor, not an argument.
      if (word !== null && !quoted && /^\d+$/.test(word)) word = null;
      else endWord();
      if ((c === '<' || c === '>') && cmd[i + 1] === '(') {
        i++; // process substitution: the "(" ends the segment on the next turn
      } else if (cmd.startsWith('<<<', i)) {
        swallow = true;
        i += 3;
      } else if (cmd.startsWith('<<', i)) {
        const hd = readHeredocStart(cmd, i);
        if (hd.delim !== '') heredocs.push({ delim: hd.delim, dash: hd.dash });
        i = hd.next;
      } else {
        let j = i + 1;
        if (c === '&') {
          j++; // the ">" of &>
          if (cmd[j] === '>') j++; // &>>
        } else {
          if (c === '>' && (cmd[j] === '>' || cmd[j] === '|')) j++;
          else if (c === '<' && cmd[j] === '>') j++;
          if (cmd[j] === '&') j++; // >&2, <&3
        }
        swallow = true;
        i = j;
      }
    } else if (c === "'") {
      const end = cmd.indexOf("'", i + 1);
      append(end === -1 ? cmd.slice(i + 1) : cmd.slice(i + 1, end));
      quoted = true;
      i = end === -1 ? n : end + 1;
    } else if (c === '"') {
      let j = i + 1;
      let s = '';
      while (j < n && cmd[j] !== '"') {
        if (cmd[j] === '\\' && j + 1 < n && '"\\$`\n'.includes(cmd[j + 1])) {
          if (cmd[j + 1] !== '\n') s += cmd[j + 1];
          j += 2;
        } else {
          s += cmd[j];
          j++;
        }
      }
      append(s);
      quoted = true;
      i = j + 1;
    } else if (c === '\\') {
      if (i + 1 < n && cmd[i + 1] !== '\n') append(cmd[i + 1]);
      i += 2;
    } else if (c === '#' && word === null) {
      while (i < n && cmd[i] !== '\n') i++;
    } else {
      append(c);
      i++;
    }
  }
  endSegment();
  return segments;
}

const KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'while',
  'until',
  'do',
  '{',
  '!',
  'time',
  'nohup',
  'exec',
  'builtin',
]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** A command word's name: its basename, lower-cased, without .exe, .cmd, .bat or a @version suffix. */
function commandName(arg) {
  const base = slashes(arg).split('/').pop().toLowerCase();
  return base.replace(/\.(exe|cmd|bat)$/, '').replace(/(?<=.)@[^@]*$/, '');
}

/** Drop what runs a command rather than being it: VAR=value, env, command, timeout <n>, npx, shell keywords. */
function stripLead(input) {
  const words = [...input];
  let viaNpx = false;
  let changesDir = false;
  while (words.length > 0) {
    const a = words[0];
    const name = commandName(a);
    if (KEYWORDS.has(a) || ASSIGNMENT.test(a)) {
      words.shift();
    } else if (name === 'command') {
      words.shift();
      while (words[0]?.startsWith('-')) {
        // `command -v X` and `command -V X` only look X up: nothing runs.
        if (/^-[A-Za-z]*[vV]/.test(words[0])) words.length = 0;
        else words.shift();
      }
    } else if (name === 'env') {
      words.shift();
      while (words[0]?.startsWith('-')) {
        const opt = words.shift();
        if (opt === '-C' || opt === '--chdir') {
          changesDir = true;
          words.shift();
        } else if (opt.startsWith('--chdir=')) {
          changesDir = true;
        } else if (['-u', '--unset', '-S', '--split-string'].includes(opt)) {
          words.shift();
        }
      }
    } else if (name === 'timeout') {
      words.shift();
      while (words[0]?.startsWith('-')) {
        const opt = words.shift();
        if (['-s', '-k', '--signal', '--kill-after'].includes(opt))
          words.shift();
      }
      words.shift(); // the duration
    } else if (name === 'npx') {
      viaNpx = true;
      words.shift();
      while (words[0]?.startsWith('-')) {
        const opt = words.shift();
        if (opt === '-p' || opt === '--package') words.shift();
      }
    } else {
      break;
    }
  }
  if (['cd', 'pushd', 'popd'].includes(words[0])) changesDir = true;
  return { words, viaNpx, changesDir };
}

// --- the rules: each returns { label, why } for a command it denies, else null ------------------------------------

const GIT_VALUED = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env',
  '--attr-source',
  '--super-prefix',
]);
const GIT_DENY = new Set([
  'commit',
  'push',
  'pull',
  'add',
  'rm',
  'mv',
  'reset',
  'checkout',
  'restore',
  'switch',
  'rebase',
  'merge',
  'cherry-pick',
  'revert',
  'clean',
  'am',
  'bisect',
]);
const GIT_WHY = 'it changes the repository or working tree';

function gitRule(args) {
  let k = 0;
  while (k < args.length && args[k].startsWith('-'))
    k += GIT_VALUED.has(args[k]) ? 2 : 1;
  const sub = args[k];
  const rest = args.slice(k + 1);
  let label = null;
  if (sub === undefined) label = null;
  else if (GIT_DENY.has(sub)) label = `git ${sub}`;
  else if (sub === 'apply')
    label = rest.some((a) => ['--check', '--stat', '--numstat'].includes(a))
      ? null
      : 'git apply';
  else if (sub === 'stash')
    label = ['list', 'show'].includes(rest[0])
      ? null
      : ['git stash', rest[0]].filter(Boolean).join(' ');
  else if (sub === 'worktree')
    label = ['add', 'remove', 'move'].includes(rest[0])
      ? `git worktree ${rest[0]}`
      : null;
  else if (sub === 'branch')
    label = rest.find((a) =>
      ['-d', '-D', '-m', '-M', '--delete', '--move'].includes(a),
    );
  else if (sub === 'tag')
    label = rest.find((a) => a === '-d' || a === '--delete');
  if (label && (sub === 'branch' || sub === 'tag') && label.startsWith('-'))
    label = `git ${sub} ${label}`;
  return label ? { label, why: GIT_WHY } : null;
}

const NPM_VALUED = new Set([
  '--prefix',
  '--workspace',
  '--cache',
  '--registry',
  '--userconfig',
  '--loglevel',
]);
// npm's install, uninstall and update commands and their aliases.
const NPM_DENY = new Set([
  'install',
  'i',
  'in',
  'ins',
  'isntall',
  'add',
  'it',
  'install-test',
  'ci',
  'clean-install',
  'ic',
  'uninstall',
  'remove',
  'rm',
  'r',
  'un',
  'unlink',
  'update',
  'up',
  'upgrade',
]);
const NPM_RUN_DENY = new Set(['review', 'review:steps', 'build', 'format']);

function npmRule(args) {
  let k = 0;
  while (k < args.length && args[k].startsWith('-'))
    k += NPM_VALUED.has(args[k]) ? 2 : 1;
  const sub = args[k];
  if (NPM_DENY.has(sub))
    return {
      label: `npm ${sub}`,
      why: 'it changes node_modules and the lock file',
    };
  if (sub === 'run' || sub === 'run-script') {
    const script = args.slice(k + 1).find((a) => !a.startsWith('-'));
    if (NPM_RUN_DENY.has(script))
      return {
        label: `npm ${sub} ${script}`,
        why: 'it takes the gate lock, rewrites files or builds',
      };
  }
  return null;
}

const WRITE_FLAGS = ['--write', '-w', '--fix', '-u', '--update'];
const FLAG_LEADERS = new Set(['npm', 'prettier', 'eslint', 'vitest']);

function writeFlagRule(words, args) {
  for (const a of args) {
    const flag = WRITE_FLAGS.find((f) => a === f || a.startsWith(`${f}=`));
    if (flag)
      return {
        label: words.slice(0, 6).join(' ').slice(0, 80),
        why: `its \`${flag}\` flag makes the tool rewrite files`,
      };
  }
  return null;
}

const GH_DENY = {
  pr: [
    'create',
    'merge',
    'close',
    'reopen',
    'comment',
    'edit',
    'review',
    'ready',
  ],
  issue: ['create', 'close', 'reopen', 'comment', 'edit', 'delete'],
  release: ['create', 'delete', 'edit'],
  workflow: ['run'],
  run: ['rerun', 'cancel'],
};
const GH_WHY = 'it writes to GitHub';

function ghApiRule(args) {
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    let method = null;
    if (a === '-X' || a === '--method') method = args[k + 1] ?? null;
    else if (a.startsWith('--method=')) method = a.slice('--method='.length);
    else if (/^-X./.test(a)) method = a.slice(2);
    if (method !== null && method.toUpperCase() !== 'GET') {
      const shown = a === '-X' || a === '--method' ? `${a} ${method}` : a;
      return { label: `gh api ${shown}`, why: GH_WHY };
    }
    if (
      ['-f', '-F', '--field', '--raw-field', '--input'].includes(a) ||
      /^-[fF]./.test(a) ||
      /^--(field|raw-field|input)=/.test(a)
    ) {
      return { label: `gh api ${a}`, why: GH_WHY };
    }
  }
  return null;
}

function ghRule(args) {
  const positional = [];
  for (let k = 0; k < args.length && positional.length < 2; k++) {
    if (args[k] === '-R' || args[k] === '--repo') k++;
    else if (!args[k].startsWith('-')) positional.push(args[k]);
  }
  const [group, verb] = positional;
  if (group === 'api') return ghApiRule(args);
  return GH_DENY[group]?.includes(verb)
    ? { label: `gh ${group} ${verb}`, why: GH_WHY }
    : null;
}

const DEPLOY_VALUED = new Set(['--scope', '-s', '--token', '-t']);
const DEPLOY_INFO = new Set(['--version', '-v', '--help', '-h', 'whoami']);
const DEPLOY_READ = new Set(['logs', 'ls', 'list', 'inspect', 'status']);

/** vercel and railway (read subcommands DEPLOY_READ) and neonctl (none): allowed alone with only info arguments. */
function deployRule(name, args, readSubs) {
  let k = 0;
  while (DEPLOY_VALUED.has(args[k])) k += 2;
  const rest = args.slice(k);
  if (rest.length > 0 && rest.every((a) => DEPLOY_INFO.has(a))) return null;
  const sub = rest.find((a) => !a.startsWith('-'));
  if (readSubs.has(sub)) return null;
  return {
    label: sub ? `${name} ${sub}` : name,
    why: 'it deploys or changes infrastructure; a version, help or whoami call and, for vercel and railway, logs, ls, inspect and status are read-only',
  };
}

function checkSegment({ words, viaNpx }) {
  if (words.length === 0) return null;
  const name = commandName(words[0]);
  const args = words.slice(1);
  let hit = null;
  if (name === 'git') hit = gitRule(args);
  else if (name === 'npm') hit = npmRule(args);
  else if (name === 'gh') hit = ghRule(args);
  else if (name === 'vercel' || name === 'vc' || name === 'railway')
    hit = deployRule(name === 'vc' ? 'vercel' : name, args, DEPLOY_READ);
  else if (name === 'neonctl' || name === 'neon')
    hit = deployRule(name, args, new Set());
  if (!hit && (viaNpx || FLAG_LEADERS.has(name)))
    hit = writeFlagRule(words, args);
  return hit;
}

// --- shell write targets, from env-shell-guard.py -----------------------------------------------------------------

/** The T targets and P destinations the parser lists for this payload; none when it fails or answers ASK. */
function parserTargets(raw) {
  const r = spawnSync('python3', ['-I', '-S', '-X', 'utf8', PARSER], {
    input: raw,
    timeout: PARSER_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.error || r.status !== 0 || !r.stdout || r.stdout.length === 0)
    return [];
  const records = r.stdout.toString('utf8').split('\0');
  if (records[0] !== 'OK') return [];
  const targets = [];
  for (const rec of records.slice(1)) {
    if (rec.startsWith('T')) {
      targets.push(rec.slice(1));
    } else if (rec.startsWith('P')) {
      const dest = rec.slice(1).split('\x01')[1];
      if (dest) targets.push(dest);
    }
  }
  return targets;
}

/** The script words of a sed or perl segment (`sed -i 's/a/b/' f`, `perl -pi -e '…' f`): the parser lists them as targets beside the file. */
function scriptWords({ words }) {
  const name = commandName(words[0] ?? '');
  if (name !== 'sed' && name !== 'perl') return [];
  const args = words.slice(1);
  const eScripts = args.filter((a, k) => args[k - 1] === '-e');
  const bare =
    name === 'sed' && eScripts.length === 0
      ? args.find((a) => !a.startsWith('-'))
      : undefined;
  return bare === undefined ? eScripts : [bare];
}

/** Collapse . and .. in a slash path, keeping a drive prefix; .. at the root stays at the root. */
function collapse(p) {
  const drive = /^[A-Za-z]:/.exec(p)?.[0] ?? '';
  const rest = p.slice(drive.length);
  const absolute = rest.startsWith('/');
  const out = [];
  for (const part of rest.split('/')) {
    if (part === '' || part === '.') continue;
    if (part !== '..') out.push(part);
    else if (out.length > 0 && out.at(-1) !== '..') out.pop();
    else if (!absolute) out.push('..');
  }
  return `${drive}${absolute ? '/' : ''}${out.join('/')}`;
}

/** Git Bash /c/... and /tmp/... forms to the Windows paths they name; other paths unchanged. */
function mapMsys(p) {
  if (!IS_WIN) return p;
  const drive = /^\/([A-Za-z])(?:\/(.*))?$/.exec(p);
  if (drive) return `${drive[1].toUpperCase()}:/${drive[2] ?? ''}`;
  if (p === '/tmp' || p.startsWith('/tmp/'))
    return TMP + p.slice('/tmp'.length);
  return p;
}

/** The absolute, collapsed path a write target names, or null when it can't be known (a relative one with no cwd). */
function resolveTarget(target, cwd, changesDir) {
  const t = slashes(target);
  if (/^[A-Za-z]:\//.test(t) || t.startsWith('/')) return mapMsys(collapse(t));
  if (changesDir || typeof cwd !== 'string' || cwd === '') return null;
  return mapMsys(collapse(`${slashes(cwd).replace(/\/+$/, '')}/${t}`));
}

const DEV_TARGETS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr']);
const OUTSIDE_TEMP = 'a shell write outside the temp folder';
const foldCase = (p) => (IS_WIN ? p.toLowerCase() : p);

/** Why a write target is not allowed, or null when it is. A target with $ or a backtick can't be known: not judged. */
function targetProblem(target, cwd, changesDir) {
  if (target.includes('~')) return OUTSIDE_TEMP;
  if (
    DEV_TARGETS.has(target) ||
    target.toLowerCase() === 'nul' ||
    /[$`]/.test(target)
  )
    return null;
  const resolved = resolveTarget(target, cwd, changesDir);
  if (resolved === null)
    return `${OUTSIDE_TEMP}; a relative path can't be checked here, so use an absolute path inside the temp folder`;
  return foldCase(resolved).startsWith(`${foldCase(TMP)}/`)
    ? null
    : OUTSIDE_TEMP;
}

// --- the verdict --------------------------------------------------------------------------------------------------

function denyReason(agent, what) {
  return `readonly-agent-guard: ${agent} is a read-only agent (its tools have no Edit or Write), so it may not ${what}. Report the change as a finding instead of making it. Scratch output may go only to a literal absolute path inside the temp folder (${TMP}), e.g. the scratchpad folder your brief names.`;
}

function agentCallReason(type) {
  return `readonly-agent-guard: ${type} is a read-only agent (its tools have no Edit or Write), so it may not be dispatched with a name. A named dispatch runs as a teammate, and the guard may not see which agent a teammate is, so it could not keep it read-only. Dispatch it again without \`name\`; SendMessage still reaches an unnamed agent by its id. A read-only agent may write scratch output only to a literal absolute path inside the temp folder (${TMP}).`;
}

/** The deny reason for this payload, or null to let the call run. */
function decide(raw) {
  const payload = JSON.parse(raw);
  if (!payload || typeof payload !== 'object') return null;
  const tool = payload.tool_name;
  const input = payload.tool_input ?? {};

  // A named dispatch runs as a teammate whose payload may carry its name, not its type: deny the name.
  if (tool === 'Agent') {
    const named =
      input.name !== undefined &&
      input.name !== null &&
      String(input.name).trim() !== '';
    return named && isReadOnly(readAgent(input.subagent_type))
      ? agentCallReason(input.subagent_type)
      : null;
  }
  if (tool !== 'Bash' && tool !== 'PowerShell' && tool !== 'Monitor')
    return null;

  const agent = payload.agent_type;
  if (!isReadOnly(readAgent(agent))) return null;
  if (tool !== 'Bash')
    return denyReason(
      agent,
      `use the \`${tool}\` tool (the guard does not read its commands)`,
    );

  const command = input.command;
  if (typeof command !== 'string' || command.trim() === '') return null;

  const segments = tokenize(command).map(stripLead);
  for (const segment of segments) {
    const hit = checkSegment(segment);
    if (hit) return denyReason(agent, `run \`${hit.label}\` (${hit.why})`);
  }

  const targets = parserTargets(raw);
  for (const script of segments.flatMap(scriptWords)) {
    const at = targets.indexOf(script);
    if (at !== -1) targets.splice(at, 1);
  }
  const changesDir = segments.some((segment) => segment.changesDir);
  for (const target of targets) {
    const problem = targetProblem(target, payload.cwd, changesDir);
    if (problem)
      return denyReason(agent, `write to \`${target}\` (${problem})`);
  }
  return null;
}

try {
  const reason = decide(readFileSync(0, 'utf8'));
  if (reason) {
    process.stdout.write(
      `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })}\n`,
    );
  }
} catch {
  // fail open
}
