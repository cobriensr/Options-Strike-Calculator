import { redact } from './redact.mjs';

// Command shapes. Two uses:
//  - commandShape: tags that say why a shell command might have stopped for an
//    approval prompt (heredoc, compound command, ask-rule git, ...).
//  - repeatPattern: a normalised form of a shell command, so "the same
//    sequence typed again" can be counted across sessions.

const HEREDOC_START = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/;

/** Replace heredoc bodies with a marker so their contents never affect matching. */
export function stripHeredocs(command) {
  const lines = String(command ?? '').split('\n');
  const out = [];
  let end = null;
  for (const line of lines) {
    if (end !== null) {
      if (line.trim() === end) end = null;
      continue;
    }
    out.push(line);
    const m = HEREDOC_START.exec(line);
    if (m) end = m[2];
  }
  return out.join('\n');
}

/** Drop quoted strings so operators inside them are not mistaken for shell syntax. */
export function stripQuotes(command) {
  return command.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, 'S');
}

// Mirrors permissions.ask in ~/.claude/settings.json (the rules that always
// stop for the owner). Update both together; if this list drifts, "ask-rule"
// waits show up under their other tags instead.
const ASK_RULES = [
  [
    'git',
    /\bgit\s+(?:-C\s+\S+\s+)?(?:push\b.*(?:--force|\s-f\b)|reset\s+--hard|clean\s+-[A-Za-z]*f|branch\s+(?:-D|--delete\s+--force)|checkout\s+--|restore\s+(?:--staged\s+)?--worktree|commit\s+--amend|rebase\s+(?:-i|--interactive))/,
  ],
  // rm is a rule only as a command (start of line, after a separator or wrapper), so `git rm -r` and `docker rm -f` are not.
  [
    'rm',
    /(?:^|[;&|\n({]|\$\()\s*(?:(?:sudo|time|nohup|command|xargs|then|do|else)\s+|[A-Za-z_]\w*=\S*\s+)*rm\s+-[A-Za-z]*[rf]/,
  ],
  ['sudo', /\bsudo\b/],
  [
    'chmod',
    /(?:^|[;&|\n({]|\$\()\s*(?:sudo\s+)?chmod\s+(?:-[A-Za-z]+\s+)*777\b/,
  ],
];

/** Tags describing the form of a shell command; "simple" when none apply. */
export function commandShape(command) {
  const raw = String(command ?? '');
  const tags = [];
  const body = stripQuotes(stripHeredocs(raw));
  for (const [name, re] of ASK_RULES)
    if (re.test(body)) tags.push(`ask-rule:${name}`);
  if (HEREDOC_START.test(raw)) {
    tags.push(
      /\bpython3?\s+-\s*<</.test(raw)
        ? 'python-heredoc'
        : /\bcat\s*>>?\s*\S+\s*<</.test(raw)
          ? 'cat-heredoc'
          : 'heredoc',
    );
  }
  if (/&&|\|\||;|\n/.test(body.trim())) tags.push('compound');
  if (/\|(?!\|)/.test(body)) tags.push('pipe');
  if (/\$\(|`/.test(body)) tags.push('substitution');
  if (/^\s*cd\s/.test(body) && tags.includes('compound'))
    tags.push('cd-prefix');
  if (/(?<![0-9&])>>?\s*[^\s&|]/.test(body.replace(/\d?>&\d/g, '')))
    tags.push('redirect');
  return tags.length ? tags.join('+') : 'simple';
}

const SUBCOMMAND_TOOLS = new Set([
  'git',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'gh',
  'railway',
  'vercel',
  'docker',
  'uv',
  'pip',
  'cargo',
  'sentry-cli',
]);
const SCRIPT_RUNNERS = new Set([
  'node',
  'python',
  'python3',
  'bash',
  'sh',
  'pwsh',
  'powershell',
]);
const SKIPPED = new Set([
  'cd',
  'echo',
  'printf',
  'true',
  'false',
  'export',
  'set',
  'sleep',
  'then',
  'else',
  'fi',
  'done',
  ':',
  'pushd',
  'popd',
]);
// A single one of these on its own is looking around, not a repeated step.
const LOOKING = new Set([
  'ls',
  'cat',
  'head',
  'tail',
  'pwd',
  'date',
  'wc',
  'grep',
  'rg',
  'find',
  'which',
  'test',
  'stat',
  'file',
  'diff',
  'sort',
  'uniq',
  'tr',
  'cut',
  'sed',
  'awk',
  'jq',
  'tee',
  'mkdir',
  'cp',
  'mv',
]);
const LOOKING_GIT = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'branch',
  'ls-files',
  'remote',
  'config',
  'rev-list',
  'cat-file',
  'worktree',
]);

// Programs that only wrap another command: look through them to the real one.
const WRAPPERS = new Set([
  'timeout',
  'time',
  'nohup',
  'nice',
  'command',
  'exec',
  'env',
]);

function segmentPattern(segment) {
  // Redirections (>, >>, 2>&1, <, heredoc markers) are not part of the command's identity.
  let tokens = segment
    .trim()
    .split(/\s+/)
    .filter((t) => t && !/^\d*[<>]/.test(t));
  while (
    tokens.length &&
    (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]) ||
      tokens[0] === 'do' ||
      tokens[0] === '(' ||
      tokens[0] === '{')
  )
    tokens.shift();
  tokens = tokens
    .map((t) => t.replace(/^[({]+/, '').replace(/[)}]+$/, ''))
    .filter(Boolean);
  while (tokens.length && WRAPPERS.has(tokens[0].split('/').at(-1))) {
    tokens.shift();
    while (
      tokens.length &&
      (tokens[0].startsWith('-') || /^\d+[smhd]?$/.test(tokens[0]))
    )
      tokens.shift();
  }
  if (tokens.length === 0) return null;
  const program = tokens[0]
    .replaceAll('\\', '/')
    .split('/')
    .at(-1)
    .replace(/\.exe$/i, '');
  if (SKIPPED.has(program)) return null;
  const rest = tokens.slice(1);
  const flags = rest
    .filter((t) => t.startsWith('-') && t.length > 1 && !/^-\d+$/.test(t))
    .map((t) => t.split('=')[0])
    .slice(0, 3);
  const positional = rest.filter(
    (t) => !t.startsWith('-') && !/^<[a-z-]+>$/.test(t),
  );
  let head = program;
  let trivial = LOOKING.has(program);
  if (SUBCOMMAND_TOOLS.has(program) && positional[0]) {
    head = `${program} ${positional[0]}`;
    if (program === 'npm' && positional[0] === 'run' && positional[1])
      head = `npm run ${positional[1]}`;
    trivial = program === 'git' && LOOKING_GIT.has(positional[0]);
  } else if (
    SCRIPT_RUNNERS.has(program) &&
    positional[0] &&
    !positional[0].startsWith('$')
  ) {
    const script = positional[0].replaceAll('\\', '/').split('/').at(-1);
    head = `${program} ${script === 'S' ? 'inline' : script}`;
  }
  return { text: [head, ...flags].join(' '), trivial };
}

/**
 * Normalised form of a shell command: quoted strings, paths and values dropped,
 * each pipeline / && / ; stage reduced to program, subcommand and flags.
 * Returns null when nothing but looking-around commands remain.
 */
export function repeatPattern(command) {
  const hadHeredoc = HEREDOC_START.test(String(command ?? ''));
  // Mask first: a pattern is built from bare words, and a secret passed as a flag value is one.
  const body = stripQuotes(redact(stripHeredocs(command)));
  const stages = [];
  let allTrivial = true;
  for (const piece of body.split(/&&|\|\||;|\||\n/)) {
    const seg = segmentPattern(piece);
    if (!seg) continue;
    stages.push(seg.text);
    if (!seg.trivial) allTrivial = false;
    if (stages.length === 6) break;
  }
  if (hadHeredoc) {
    stages.push('<<heredoc');
    allTrivial = false;
  }
  if (stages.length === 0 || allTrivial) return null;
  return stages.join(' ; ');
}

/**
 * The one tag that best explains an approval prompt, for grouping: an ask rule
 * always prompts; a heredoc usually does; a compound command often does.
 */
export function primaryShape(shape) {
  if (!shape) return 'other';
  const tags = shape.split('+');
  return (
    tags.find((t) => t.startsWith('ask-rule:')) ??
    ['python-heredoc', 'cat-heredoc', 'heredoc', 'compound'].find((t) =>
      tags.includes(t),
    ) ??
    'other'
  );
}
