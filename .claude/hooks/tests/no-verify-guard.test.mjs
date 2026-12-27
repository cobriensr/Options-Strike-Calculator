// Case table for no-verify-guard.sh: which shell commands are denied for the
// commit-gate flag (rule 1), which for a one-command override of git's hook
// configuration (rule 2), which ask the owner because they set a push-window override
// (rule 3), and which stay silent.
// Run: node .claude/hooks/tests/no-verify-guard.test.mjs [path/to/no-verify-guard.sh]
// Pass a copy of the hook to test a change before it goes live: the hook is live for
// every session the moment it is saved.
// It spawns the hook from Node, as Claude Code does: Git Bash behaves differently
// there (no /dev/stdin), so don't swap in a bash-to-bash pipe. The payload is built
// with JSON.stringify, so a double quote reaches the hook as backslash + quote, as it
// does in a real payload.
// This file holds the literal override forms on purpose. Never paste one into a shell
// command (the guard denies it once installed); edit this file with the Write or Edit tool.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const hook =
  process.argv[2] ??
  join(dirname(fileURLToPath(import.meta.url)), '..', 'no-verify-guard.sh');
const cwd = 'F:/dev/strike-calculator';

// What the hook said: 'silent', 'no-verify' (rule 1's reason), 'override' (rule 2's reason),
// 'push-window:<VARIABLE>' (rule 3's ask, and its reason names that one variable),
// or a problem ('exit N', 'stderr', 'bad json', 'other').
const FLAG = '--no-verify';
// Rule 3's two variables. Setting either one skips a push-window guard (scripts/_lib/nightly-push-window.mjs and
// scripts/_lib/uw-stream-push-window.mjs); a Claude session may do so only with the owner's go for that push.
const NIGHTLY = 'NIGHTLY_PUSH_WINDOW_OK';
const UW_STREAM = 'UW_STREAM_PUSH_WINDOW_OK';
const OVERRIDE_VARS = [NIGHTLY, UW_STREAM];
const asks = (name) => `push-window:${name}`;
// The setup line of scripts/README.md, "Push scan setup", since 2026-12-23: it runs the push scan as origin/main holds
// it. It names no GIT_CONFIG_* variable, so rule 2 lets the one-time setup command through.
const SCAN_COMMAND =
  'f() { m="pre-push: the push scan could not be read from origin/main, push refused; run git fetch origin, then push again"; c="$(git --no-replace-objects rev-parse --verify --quiet "refs/remotes/origin/main^{commit}" </dev/null)" && d="$(mktemp -d)" || { echo "$m" >&2; exit 1; }; if git --no-replace-objects cat-file blob "$c:.githooks/private-content-push.sh" </dev/null >"$d/private-content-push.sh"; then sh "$d/private-content-push.sh" --scan-commit "$c" "$@"; s=$?; else echo "$m" >&2; s=1; fi; rm "$d/private-content-push.sh"; rmdir "$d"; exit "$s"; }; f';
const big = 'x'.repeat(1024 * 1024);
// The hook pins the C locale itself, whatever its caller exports (a mintty terminal often exports a UTF-8 LANG). The
// table runs it from the C locale, and the big cases run again from a UTF-8 locale (see `utf8Cases`): glibc's regex
// search is quadratic in a UTF-8 locale, so a hook that read the caller's locale would run past its 30 s timeout on
// the 1 MB `-c` case, and Claude Code lets the command through when a hook times out.
const spawnEnv = { ...process.env, LC_ALL: 'C' };
const utf8Env = { ...process.env, LC_ALL: 'C.UTF-8' };
// The command of the 1 MB `-c` case (rule 2, a long run of spaces and backslashes where the key would be).
const dashCCommand = `git -c ${' \\'.repeat(512 * 1024)}x push`;
// Commands whose answer depends on how the hook reads a non-ASCII character. It reads bytes (the C locale), so every
// byte of one is a non-word character and the option after it is an option. A UTF-8 reader would call the letter é a
// word character and stay silent on the second.
const nbspBeforeC = 'echo a -c core.hooksPath';
const nonAsciiLetterBeforeC = 'echo café-c core.hooksPath';
// The command that took 8.9 s on the CI runner: the payload names NIGHTLY, so that variable's patterns run and find
// nothing, and it sets UW_STREAM after a long run of separators. `between` is the run: tab escapes, or the same number
// of bytes of spaces.
const namesOneSetsOther = (between) =>
  `echo ${NIGHTLY};${between}${UW_STREAM}=1 git push`;
// JSON.stringify writes a vertical tab as backslash + u000b (lower-case hex). Another serializer may write upper case.
const upperHex = (text) => text.replaceAll('\\u000b', '\\u000B');
// A rewrite that writes one JSON escape of the payload in another case (`from` and `to` are the escape's text).
const upperEscape = (from, to) => (text) => text.replace(from, to);
// A rewrite that writes the payload's `command` key in upper case.
const upperCommandKey = (text) => text.replace('"command":', '"COMMAND":');
// A rewrite that swaps the description field (the harness writes "test") and leaves the command alone.
const withDescription = (text) => (payloadText) =>
  payloadText.replace(
    '"description":"test"',
    `"description":${JSON.stringify(text)}`,
  );

// Rule 3, for one variable `v`: a command that SETS it asks the owner, one that only NAMES it stays silent.
// Every case here is written with the Write or Edit tool: the hook asks about the assignment forms, so never paste
// one into a shell command either.
function pushWindowCases(v) {
  const who = v === NIGHTLY ? 'NIGHTLY' : 'UW_STREAM';
  const ask = asks(v);
  const lower = v.toLowerCase();
  const tag = (text) => `${text} [${who}]`;
  return [
    // Each form that sets the variable asks.
    [
      tag('ask: assignment at the start of the command'),
      'Bash',
      `${v}=1 git push origin HEAD:main`,
      ask,
    ],
    [tag('ask: after &&'), 'Bash', `cd x && ${v}=1 git push`, ask],
    [tag('ask: after ;'), 'Bash', `a; ${v}=1 git push`, ask],
    [tag('ask: after ||'), 'Bash', `a || ${v}=1 git push`, ask],
    [tag('ask: after |'), 'Bash', `a | ${v}=1 git push`, ask],
    [tag('ask: after a newline'), 'Bash', `a\n${v}=1 git push`, ask],
    [tag('ask: after a CRLF'), 'Bash', `a\r\n${v}=1 git push`, ask],
    [
      tag('ask: after a lone CR (a line end in PowerShell)'),
      'PowerShell',
      `a\r${v}=1 git push`,
      ask,
    ],
    [
      tag('ask: after a background &'),
      'Bash',
      `sleep 1 & ${v}=1 git push`,
      ask,
    ],
    [
      tag('ask: after a tab that follows ;'),
      'Bash',
      `a;\t${v}=1 git push`,
      ask,
    ],
    [tag('ask: after leading spaces'), 'Bash', `   ${v}=1 git push`, ask],
    [tag('ask: export with a value'), 'Bash', `export ${v}=1`, ask],
    [
      tag('ask: export with no value (exports one set earlier)'),
      'Bash',
      `export ${v}`,
      ask,
    ],
    [
      tag('ask: export with no value, then ;'),
      'Bash',
      `export ${v}; git push`,
      ask,
    ],
    [
      tag('ask: export with no value, then a newline'),
      'Bash',
      `export ${v}\ngit push origin HEAD:main`,
      ask,
    ],
    [tag('ask: env'), 'Bash', `env ${v}=1 git push`, ask],
    [
      tag('ask: PowerShell $env: with spaces round ='),
      'PowerShell',
      `$env:${v} = '1'; git push`,
      ask,
    ],
    [
      tag('ask: PowerShell $env: with no spaces'),
      'PowerShell',
      `$env:${v}='1'`,
      ask,
    ],
    [
      tag('ask: PowerShell $env: mid-command'),
      'PowerShell',
      `git status; if ($true) { $env:${v} = "1" }; git push`,
      ask,
    ],
    [
      tag('ask: PowerShell $env: with several spaces'),
      'PowerShell',
      `$env:${v}   =   '1'`,
      ask,
    ],
    [
      tag('ask: PowerShell $ENV: in upper case'),
      'PowerShell',
      `$ENV:${v}="1"`,
      ask,
    ],
    [
      tag('ask: PowerShell braced ${env:...}'),
      'PowerShell',
      `\${env:${v}} = '1'`,
      ask,
    ],
    [
      tag('ask: PowerShell $env: named in a Bash command'),
      'Bash',
      `pwsh -Command "$env:${v}='1'; git push"`,
      ask,
    ],
    [
      tag('ask: PowerShell name in lower case'),
      'PowerShell',
      `$env:${lower} = '1'`,
      ask,
    ],
    [
      tag('ask: lower case in Bash (Windows env names ignore case)'),
      'Bash',
      `${lower}=1 git push`,
      ask,
    ],
    [
      tag('ask: mixed case in Bash'),
      'Bash',
      `export ${lower.replace(/^./, (c) => c.toUpperCase())}=1`,
      ask,
    ],
    // Every letter the patterns spell is case-blind, not only the name: Windows finds env.exe under any case, and the
    // old patterns ran under nocasematch, so `EXPORT`, the `command` key and the escapes folded too. The upper-case
    // escapes below are accepted false prompts, kept so that no answer changes: JSON never writes them, but a path
    // such as C:\Nightly puts backslash + N in a command.
    [tag('ask: env in upper case'), 'Bash', `ENV ${v}=1 git push`, ask],
    [tag('ask: export in upper case'), 'Bash', `EXPORT ${v}`, ask],
    [
      tag('ask: export with no value, name in lower case'),
      'Bash',
      `export ${lower}`,
      ask,
    ],
    [
      tag('ask: the command key in upper case'),
      'Bash',
      `${v}=1 git push`,
      ask,
      upperCommandKey,
    ],
    [
      tag('ask: backslash + upper-case N starts a command (false prompt)'),
      'Bash',
      `a\\N${v}=1 git push`,
      ask,
    ],
    [
      tag('ask: backslash + upper-case R starts a command (false prompt)'),
      'Bash',
      `a\\R${v}=1 git push`,
      ask,
    ],
    [
      tag('ask: a tab escape with an upper-case T is whitespace'),
      'Bash',
      `a;\t${v}=1 git push`,
      ask,
      upperEscape('\\t', '\\T'),
    ],
    [
      tag('ask: a form feed escape with an upper-case F is whitespace'),
      'PowerShell',
      `a;\f${v}=1 git push`,
      ask,
      upperEscape('\\f', '\\F'),
    ],
    [
      tag(
        'ask: a vertical tab escape with an upper-case U and hex is whitespace',
      ),
      'PowerShell',
      `a;\v${v}=1 git push`,
      ask,
      upperEscape('\\u000b', '\\U000B'),
    ],
    [tag('ask: quoted value'), 'Bash', `${v}="1" git push`, ask],
    [tag('ask: empty value'), 'Bash', `${v}= git push`, ask],
    [
      tag('ask: after another assignment'),
      'Bash',
      `GIT_TRACE=1 ${v}=1 git push`,
      ask,
    ],
    [
      tag('ask: after a quoted assignment'),
      'Bash',
      `A="x" ${v}=1 git push`,
      ask,
    ],
    [
      tag('ask: after an assignment, a tab between'),
      'Bash',
      `A=1\t${v}=1 git push`,
      ask,
    ],
    [
      tag('ask: after an assignment whose value holds a backslash'),
      'Bash',
      `A=C:\\dir ${v}=1 git push`,
      ask,
    ],
    [
      tag('ask: after a quoted assignment that holds a separator'),
      'Bash',
      `A="x;y" ${v}=1 git push`,
      ask,
    ],
    [
      tag('ask: env, after another assignment'),
      'Bash',
      `env A=1 ${v}=1 git push`,
      ask,
    ],
    [
      tag('ask: export, after another assignment'),
      'Bash',
      `export A=1 ${v}=1`,
      ask,
    ],
    // A command that only NAMES the variable passes silent.
    [
      tag('silent: grep for the name'),
      'Bash',
      `grep -rn ${v} scripts/`,
      'silent',
    ],
    [
      tag('silent: grep for the assignment text, quoted'),
      'Bash',
      `grep -n "${v}=1" nightly/README.md`,
      'silent',
    ],
    [
      tag('silent: grep for a line that starts with it'),
      'Bash',
      `grep -n "^${v}=" notes.txt`,
      'silent',
    ],
    [
      tag('silent: commit message that names it mid-line'),
      'Bash',
      `git commit -m "say ${v}=1 only with the owner's go"`,
      'silent',
    ],
    [
      tag('silent: commit message that starts with it'),
      'Bash',
      `git commit -m "${v}=1 skips the guard"`,
      'silent',
    ],
    [
      tag('silent: second -m that starts with it'),
      'Bash',
      `git commit -m "x" -m "${v}=1 is the override"`,
      'silent',
    ],
    [
      tag('silent: echo of an assignment text'),
      'Bash',
      `echo ${v}=1`,
      'silent',
    ],
    [
      tag(
        'silent: a command after another assignment, the name is its argument',
      ),
      'Bash',
      `A=1 echo ${v}=1`,
      'silent',
    ],
    [
      tag('silent: the same with a tab between'),
      'Bash',
      `A=1\techo ${v}=1`,
      'silent',
    ],
    [tag('silent: echo after ;'), 'Bash', `a; echo ${v}=1`, 'silent'],
    [tag('silent: echo of the value'), 'Bash', `echo $${v}`, 'silent'],
    [
      tag('silent: test of the value'),
      'Bash',
      `[ "$${v}" = 1 ] && echo set`,
      'silent',
    ],
    [
      tag('silent: PowerShell reads it'),
      'PowerShell',
      `Write-Host $env:${v}`,
      'silent',
    ],
    [
      tag('silent: PowerShell compares it'),
      'PowerShell',
      `if ($env:${v} -eq '1') { Write-Host on }`,
      'silent',
    ],
    [
      tag('silent: PowerShell lists it'),
      'PowerShell',
      `Get-ChildItem env:${v}`,
      'silent',
    ],
    [
      tag('silent: description holds it mid-sentence'),
      'Bash',
      'git status',
      'silent',
      withDescription(`use ${v}=1 only with the owner's go`),
    ],
    [
      tag('silent: description starts with it'),
      'Bash',
      'git status',
      'silent',
      withDescription(`${v}=1 skips the guard`),
    ],
    [
      tag('silent: another name that ends in it'),
      'Bash',
      `X${v}=1 git push`,
      'silent',
    ],
    [
      tag('silent: another name that starts with it'),
      'Bash',
      `${v}_X=1 git push`,
      'silent',
    ],
    [
      tag('silent: export of a name that starts with it'),
      'Bash',
      `export ${v}_X`,
      'silent',
    ],
    [
      tag('silent: export of a name that ends in it'),
      'Bash',
      `export X${v}`,
      'silent',
    ],
    [
      tag('silent: PowerShell name that starts with it'),
      'PowerShell',
      `$env:${v}_X = '1'`,
      'silent',
    ],
    // Accepted false prompts: the hook reads the whole payload and does not parse the shell.
    [
      tag(
        'ask: a heredoc body line that starts with it (accepted false prompt)',
      ),
      'Bash',
      `git commit -F - <<'EOF'\nfeat: x\n\n${v}=1 git push is the override\nEOF`,
      ask,
    ],
    [
      tag('ask: a message that holds ; before it (accepted false prompt)'),
      'Bash',
      `git commit -m "x; ${v}=1 is the override"`,
      ask,
    ],
    [
      tag('ask: a description that holds ; before it (accepted false prompt)'),
      'Bash',
      'git status',
      ask,
      withDescription(`first; ${v}=1 second`),
    ],
    // Text that merely holds the words, such as a message, stays silent.
    [
      tag('silent: env in a message, mid-line (deliberate narrowing)'),
      'Bash',
      `git commit -m 'use env ${v}=1 only with the go'`,
      'silent',
    ],
    // Rules 1 and 2 run first and win.
    [
      tag('rule 1 wins over rule 3'),
      'Bash',
      `${v}=1 git push ${FLAG}`,
      'no-verify',
    ],
    [
      tag('rule 2 wins over rule 3, -c'),
      'Bash',
      `${v}=1 git -c core.hooksPath=/x push`,
      'override',
    ],
    [
      tag('rule 2 wins over rule 3, environment form'),
      'Bash',
      `GIT_CONFIG_COUNT=1 ${v}=1 git push`,
      'override',
    ],
  ];
}

// Rule 3 on a large payload, for one variable (the patterns are the same for both, so one is enough). The hook
// must stay fast whatever shape the payload has: it is linear in the payload, so each case is about 250 KB and
// takes about 1 s on a development machine under Git Bash, and about 0.1 s on Linux. A CI runner is several times
// slower than the first (one case took 8.9 s on it while the hook was quadratic on tab escapes: see the same-size
// comparison further down), which the 5 s limit has to cover. The name in each case makes the hook run that
// variable's patterns, and only those; a payload without a name leaves at once.
function pushWindowSizeCases(v) {
  const ask = asks(v);
  return [
    [
      '250 KB of blank lines, no assignment',
      'Bash',
      `echo ${v}${'\n'.repeat(128 * 1024)}`,
      'silent',
    ],
    [
      '250 KB of semicolons, no assignment',
      'Bash',
      `echo ${v}${';'.repeat(256 * 1024)}`,
      'silent',
    ],
    [
      '250 KB of lines that are bare assignments, none of them it',
      'Bash',
      `echo ${v}\n${'a=1\n'.repeat(50 * 1024)}`,
      'silent',
    ],
    [
      '250 KB of assignment words, none of them it',
      'Bash',
      `${'a=1 '.repeat(64 * 1024)}echo ${v}`,
      'silent',
    ],
    [
      '250 KB of assignment words, then it',
      'Bash',
      `${'a=1 '.repeat(64 * 1024)}${v}=1 git push`,
      ask,
    ],
    [
      '250 KB of env words, none of them an assignment',
      'Bash',
      `${'env '.repeat(64 * 1024)}echo ${v}`,
      'silent',
    ],
    [
      '250 KB of env words, then it',
      'Bash',
      `${'env '.repeat(64 * 1024)}${v}=1 git push`,
      ask,
    ],
    [
      '220 KB of export words, then it with no value',
      'Bash',
      `${'export '.repeat(32 * 1024)}${v}`,
      ask,
    ],
    [
      '250 KB of $env: with no assignment',
      'PowerShell',
      `${'$env:'.repeat(50 * 1024)}${v}`,
      'silent',
    ],
    [
      '250 KB of spaces after ;, then it',
      'Bash',
      `echo hi;${' '.repeat(256 * 1024)}${v}=1 git push`,
      ask,
    ],
    [
      '250 KB of tabs after ;, then it',
      'Bash',
      `echo hi;${'\t'.repeat(128 * 1024)}${v}=1 git push`,
      ask,
    ],
    [
      '1 MB heredoc that ends in it',
      'Bash',
      `cat <<'EOF' > notes.txt\n${big}\nEOF\n${v}=1 git push`,
      ask,
    ],
    [
      '1 MB heredoc that only names it',
      'Bash',
      `cat <<'EOF' > notes.txt\n${big}\n${v} is the override\nEOF`,
      'silent',
    ],
  ];
}

// [name, tool, command, want, rewrite?]; tool null = empty payload, command null = no command;
// rewrite = a function applied to the payload text before it goes to the hook (it must change something)
const cases = [
  // ---- rule 1: the commit-gate flag (unchanged behavior) ----
  ['plain commit', 'Bash', 'git commit -m "Fix the thing"', 'silent'],
  ['plain push', 'Bash', 'git push origin HEAD:main', 'silent'],
  ['commit with the flag', 'Bash', `git commit ${FLAG} -m x`, 'no-verify'],
  ['push with the flag', 'Bash', `git push ${FLAG}`, 'no-verify'],
  [
    'PowerShell commit with the flag',
    'PowerShell',
    `git commit ${FLAG} -m x`,
    'no-verify',
  ],
  [
    'flag inside a chain',
    'Bash',
    `git add f && git commit -m x ${FLAG}`,
    'no-verify',
  ],
  [
    'message that holds the flag (accepted false positive)',
    'Bash',
    `git commit -m "never use ${FLAG}"`,
    'no-verify',
  ],
  [
    'grep for the flag (accepted false positive)',
    'Bash',
    `grep -rn -e ${FLAG} docs/`,
    'no-verify',
  ],
  ['description holds the flag, no command', 'Bash', null, 'no-verify'],
  [
    'cat the guard file',
    'Bash',
    'cat .claude/hooks/no-verify-guard.sh',
    'silent',
  ],
  [
    'git log of the guard file',
    'Bash',
    'git log -- hooks/no-verify-guard.sh',
    'silent',
  ],
  [
    'both rules: the flag wins',
    'Bash',
    `git -c core.hooksPath=/x commit ${FLAG} -m y`,
    'no-verify',
  ],

  // ---- rule 2: -c naming core.hooksPath ----
  [
    '-c core.hooksPath, push',
    'Bash',
    'git -c core.hooksPath=/tmp/empty push',
    'override',
  ],
  [
    '-c core.hooksPath, commit',
    'Bash',
    'git -c core.hooksPath=/tmp/empty commit -m x',
    'override',
  ],
  [
    '-c core.hooksPath, another subcommand',
    'Bash',
    'git -c core.hooksPath=/tmp/empty rebase main',
    'override',
  ],
  [
    '-c core.hooksPath, PowerShell',
    'PowerShell',
    'git -c core.hooksPath=C:\\empty push',
    'override',
  ],
  [
    '-c core.hooksPath, key in lower case',
    'Bash',
    'git -c core.hookspath=/x push',
    'override',
  ],
  [
    '-c core.hooksPath, key in upper case',
    'Bash',
    'git -c CORE.HOOKSPATH=/x push',
    'override',
  ],
  [
    '-c core.hooksPath, key in mixed case',
    'Bash',
    'git -c Core.HooksPATH=/x push',
    'override',
  ],
  [
    '-c core.hooksPath, no value',
    'Bash',
    'git -c core.hooksPath push',
    'override',
  ],
  [
    '-c core.hooksPath, empty value',
    'Bash',
    'git -c core.hooksPath= push',
    'override',
  ],
  [
    '-c core.hooksPath, double-quoted key',
    'Bash',
    'git -c "core.hooksPath=/x" push',
    'override',
  ],
  [
    '-c core.hooksPath, single-quoted key',
    'Bash',
    "git -c 'core.hooksPath=/x' push",
    'override',
  ],
  [
    '-c core.hooksPath, quoted option',
    'Bash',
    'git "-c" core.hooksPath=/x push',
    'override',
  ],
  [
    '-c core.hooksPath, after another -c',
    'Bash',
    'git -c user.name=x -c core.hooksPath=/x commit -m y',
    'override',
  ],
  [
    '-c core.hooksPath, after -C and --no-pager',
    'Bash',
    'git -C sub --no-pager -c core.hooksPath=/x push',
    'override',
  ],
  [
    '-c core.hooksPath, in a chain',
    'Bash',
    'cd sub && git add . && git -c core.hooksPath=/x commit -m y',
    'override',
  ],
  [
    '-c core.hooksPath, in a quoted bash -c',
    'Bash',
    'bash -c "git -c \\"core.hooksPath=/x\\" push"',
    'override',
  ],
  [
    '-c core.hooksPath, in a single-quoted bash -c',
    'Bash',
    "bash -c 'git -c core.hooksPath=/x push'",
    'override',
  ],
  [
    '-c core.hooksPath, tab between',
    'Bash',
    'git -c\tcore.hooksPath=/x push',
    'override',
  ],
  [
    '-c core.hooksPath, line continuation',
    'Bash',
    'git -c \\\n  core.hooksPath=/x push',
    'override',
  ],
  [
    '-c core.hooksPath, line continuation with CRLF',
    'Bash',
    'git -c \\\r\n  core.hooksPath=/x push',
    'override',
  ],
  // The option starts a line: in the payload the newline, tab or CR arrives as backslash + letter, so the
  // character before the option is a letter.
  [
    '-c core.hooksPath, option at column 0 after a backslash-newline',
    'Bash',
    'git \\\n-c core.hooksPath=/x push',
    'override',
  ],
  [
    '-c core.hooksPath, tab-indented option line',
    'Bash',
    'git \\\n\t-c core.hooksPath=/x push',
    'override',
  ],
  [
    '-c core.hooksPath, CRLF line ending',
    'Bash',
    'git \\\r\n-c core.hooksPath=/x push',
    'override',
  ],
  [
    '-c core.hooksPath, a lone CR before the option',
    'Bash',
    'git \\\r-c core.hooksPath=/x push',
    'override',
  ],
  [
    '-c core.hooksPath, PowerShell backtick continuation at column 0',
    'PowerShell',
    'git `\n-c core.hooksPath=C:\\empty push',
    'override',
  ],
  [
    '--config-env, option at column 0 after a backslash-newline',
    'Bash',
    'git \\\n--config-env=core.hooksPath=EMPTYDIR push',
    'override',
  ],
  // ANSI-C and locale quoting put a dollar sign in front of the quote.
  [
    '-c core.hooksPath, ANSI-C quoted key',
    'Bash',
    "git -c $'core.hooksPath=/x' push",
    'override',
  ],
  [
    '-c hook.<name>.enabled, locale-quoted key',
    'Bash',
    'git -c $"hook.x.enabled=false" push',
    'override',
  ],
  // PowerShell continues a line with a backtick, and treats form feed and vertical tab as whitespace. JSON.stringify
  // writes them as a raw backtick, backslash + f, and backslash + u000b (lower-case hex); a serializer that
  // writes upper-case hex is covered by the cases with a rewrite (the fifth field).
  [
    '-c core.hooksPath, PowerShell backtick continuation between option and key',
    'PowerShell',
    'git -c `\ncore.hooksPath=/x push',
    'override',
  ],
  [
    '-c hook.<name>.enabled, PowerShell backtick continuation between option and key',
    'PowerShell',
    'git -c `\nhook.x.enabled=false push',
    'override',
  ],
  [
    '--config-env, PowerShell backtick continuation between option and key',
    'PowerShell',
    'git --config-env `\ncore.hooksPath=V push',
    'override',
  ],
  [
    '-c core.hooksPath, form feed before the option',
    'PowerShell',
    'git\f-c core.hooksPath=/x push',
    'override',
  ],
  [
    '-c core.hooksPath, vertical tab before the option',
    'PowerShell',
    'git\v-c core.hooksPath=/x push',
    'override',
  ],
  [
    '-c core.hooksPath, vertical tab before the option, upper-case hex escape',
    'PowerShell',
    'git\v-c core.hooksPath=/x push',
    'override',
    upperHex,
  ],
  [
    '-c core.hooksPath, form feed between option and key',
    'PowerShell',
    'git -c\fcore.hooksPath=/x push',
    'override',
  ],
  [
    '-c core.hooksPath, vertical tab between option and key',
    'PowerShell',
    'git -c\vcore.hooksPath=/x push',
    'override',
  ],
  [
    '-c core.hooksPath, vertical tab between option and key, upper-case hex escape',
    'PowerShell',
    'git -c\vcore.hooksPath=/x push',
    'override',
    upperHex,
  ],
  [
    '--config-env, form feed before the option',
    'PowerShell',
    'git\f--config-env=core.hooksPath=V push',
    'override',
  ],
  [
    '--config-env, vertical tab before the option, upper-case hex escape',
    'PowerShell',
    'git\v--config-env=core.hooksPath=V push',
    'override',
    upperHex,
  ],
  [
    '--config-env, form feed between option and key',
    'PowerShell',
    'git --config-env\fcore.hooksPath=V push',
    'override',
  ],
  [
    '--config-env, vertical tab between option and key, upper-case hex escape',
    'PowerShell',
    'git --config-env\vcore.hooksPath=V push',
    'override',
    upperHex,
  ],
  [
    '-c core.hooksPath, PowerShell array',
    'PowerShell',
    "& git @('-c','core.hooksPath=C:\\empty','push')",
    'override',
  ],
  [
    '-c core.hooksPath, node argument list',
    'Bash',
    `node -e "spawnSync('git', ['-c', 'core.hooksPath=/x', 'push'])"`,
    'override',
  ],
  [
    '-c core.hooksPath, message that quotes it (accepted false positive)',
    'Bash',
    'git commit -m "deny -c core.hooksPath"',
    'override',
  ],

  // ---- rule 2: -c naming a hook.<...> key ----
  [
    '-c hook.<name>.command, push',
    'Bash',
    'git -c hook.private-content-push.command=true push',
    'override',
  ],
  [
    '-c hook.<name>.enabled=false, push',
    'Bash',
    'git -c hook.private-content-push.enabled=false push',
    'override',
  ],
  [
    '-c hook.<name>.event',
    'Bash',
    'git -c hook.x.event=pre-commit commit -m y',
    'override',
  ],
  [
    '-c HOOK.<name>.ENABLED, upper case',
    'Bash',
    'git -c HOOK.private-content-push.ENABLED=false push',
    'override',
  ],
  [
    '-c hook.<name>.command, single-quoted',
    'Bash',
    "git -c 'hook.x.command=true' push",
    'override',
  ],
  [
    '-c hook.<name>.command, double-quoted',
    'PowerShell',
    'git -c "hook.x.command=true" push',
    'override',
  ],
  ['-c hook.jobs', 'Bash', 'git -c hook.jobs=2 push', 'override'],

  // ---- rule 2: --config-env ----
  [
    '--config-env=core.hooksPath=VAR',
    'Bash',
    'git --config-env=core.hooksPath=EMPTYDIR push',
    'override',
  ],
  [
    '--config-env core.hooksPath=VAR, next argument',
    'Bash',
    'git --config-env core.hooksPath=EMPTYDIR push',
    'override',
  ],
  [
    '--config-env=CORE.HOOKSPATH=VAR, upper case',
    'Bash',
    'git --config-env=CORE.HOOKSPATH=EMPTYDIR commit -m x',
    'override',
  ],
  [
    '--config-env=hook.<name>.enabled=VAR',
    'Bash',
    'git --config-env=hook.private-content-push.enabled=OFF push',
    'override',
  ],
  [
    '--config-env hook.<name>.command=VAR',
    'PowerShell',
    'git --config-env hook.x.command=CMD push',
    'override',
  ],
  [
    '--config-env, quoted key',
    'Bash',
    'git --config-env="core.hooksPath=EMPTYDIR" push',
    'override',
  ],
  [
    '--config-env, quoted option and key',
    'Bash',
    "git '--config-env=hook.x.command=CMD' push",
    'override',
  ],

  // ---- rule 2: the environment forms ----
  [
    'GIT_CONFIG_COUNT with KEY and VALUE, bash',
    'Bash',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/x git push',
    'override',
  ],
  [
    'export GIT_CONFIG_PARAMETERS',
    'Bash',
    `export GIT_CONFIG_PARAMETERS="'core.hookspath=/x'"`,
    'override',
  ],
  [
    'env GIT_CONFIG_PARAMETERS git push',
    'Bash',
    `env GIT_CONFIG_PARAMETERS="'hook.x.enabled=false'" git push`,
    'override',
  ],
  [
    '$env:GIT_CONFIG_COUNT, PowerShell',
    'PowerShell',
    "$env:GIT_CONFIG_COUNT = 1; $env:GIT_CONFIG_KEY_0 = 'core.hooksPath'; git push",
    'override',
  ],
  [
    '$env:GIT_CONFIG_PARAMETERS, PowerShell',
    'PowerShell',
    `$env:GIT_CONFIG_PARAMETERS = "'core.hookspath=C:\\empty'"; git push`,
    'override',
  ],
  ['GIT_CONFIG_COUNT alone', 'Bash', 'GIT_CONFIG_COUNT=0 git push', 'override'],
  [
    'GIT_CONFIG_KEY_<n> alone',
    'Bash',
    'export GIT_CONFIG_KEY_0=core.hooksPath',
    'override',
  ],
  [
    'GIT_CONFIG_KEY_<n>, two digits',
    'Bash',
    'export GIT_CONFIG_KEY_12=core.hooksPath',
    'override',
  ],
  [
    'GIT_CONFIG_VALUE_<n> alone',
    'Bash',
    'GIT_CONFIG_VALUE_3=/x git push',
    'override',
  ],
  [
    'GIT_CONFIG_COUNT in lower case',
    'Bash',
    'git_config_count=1 git push',
    'override',
  ],
  [
    'GIT_CONFIG_PARAMETERS in lower case',
    'Bash',
    `git_config_parameters="'core.hookspath=/x'" git push`,
    'override',
  ],
  [
    'GIT_CONFIG_KEY_<n> in lower case',
    'Bash',
    'export git_config_key_0=core.hooksPath',
    'override',
  ],
  [
    'GIT_CONFIG_VALUE_<n> in mixed case',
    'Bash',
    'Git_Config_Value_3=/x git push',
    'override',
  ],
  [
    'GIT_CONFIG_NOSYSTEM in lower case',
    'Bash',
    'git_config_nosystem=1 git status',
    'silent',
  ],
  [
    'GIT_CONFIG_PARAMETERS in mixed case, PowerShell',
    'PowerShell',
    "$env:Git_Config_Parameters = 'x'",
    'override',
  ],
  [
    'cmd set GIT_CONFIG_COUNT',
    'PowerShell',
    'cmd /c "set GIT_CONFIG_COUNT=1 && git push"',
    'override',
  ],

  // ---- rule 2: stays silent ----
  [
    'setup: git config core.hooksPath',
    'Bash',
    'git config core.hooksPath .githooks',
    'silent',
  ],
  [
    'read: git config --get core.hooksPath',
    'Bash',
    'git config --get core.hooksPath',
    'silent',
  ],
  [
    'setup: register the push scan event',
    'Bash',
    'git config --local hook.private-content-push.event pre-push',
    'silent',
  ],
  [
    'setup: register the push scan command',
    'Bash',
    `git config --local hook.private-content-push.command '${SCAN_COMMAND}'`,
    'silent',
  ],
  [
    'read: git config --get-regexp hook',
    'Bash',
    "git config --get-regexp '^hook\\.'",
    'silent',
  ],
  ['git hook list pre-push', 'Bash', 'git hook list pre-push', 'silent'],
  [
    'git hook run',
    'Bash',
    'git hook run --to-stdin=refs.txt pre-push -- origin https://example.com/repo.git',
    'silent',
  ],
  ['harmless -c color.ui', 'Bash', 'git -c color.ui=never log', 'silent'],
  [
    'harmless -c core.quotepath',
    'Bash',
    'git -c core.quotepath=off status',
    'silent',
  ],
  ['harmless -c user.name', 'Bash', 'git -c user.name=x commit -m y', 'silent'],
  [
    'harmless -c user.name and user.email, quoted',
    'Bash',
    `git -c "user.name=x" -c 'user.email=y@example.com' commit -m z`,
    'silent',
  ],
  [
    'harmless -c core.hooksfoo',
    'Bash',
    'git -c core.hooksfoo=1 status',
    'silent',
  ],
  [
    'harmless -c hooks.x (not hook.)',
    'Bash',
    'git -c hooks.x=1 status',
    'silent',
  ],
  [
    'harmless --config-env',
    'Bash',
    'git --config-env=user.name=NAMEVAR status',
    'silent',
  ],
  ['-C with a folder named hook.d', 'Bash', 'git -C hook.d status', 'silent'],
  ['a word that ends in -c', 'Bash', 'echo build-c hook.x', 'silent'],
  [
    'a no-break space before -c is a separator',
    'Bash',
    nbspBeforeC,
    'override',
  ],
  [
    'a non-ASCII letter before -c is a separator (accepted false positive)',
    'Bash',
    nonAsciiLetterBeforeC,
    'override',
  ],
  [
    '-c on another program',
    'Bash',
    'bash -c "git status" && python -c "print(1)" && node -c script.mjs',
    'silent',
  ],
  ['ls the hooks folder', 'Bash', 'ls .claude/hooks', 'silent'],
  [
    'cat the push scan wrapper',
    'Bash',
    'cat .githooks/private-content-push.sh',
    'silent',
  ],
  [
    'grep hooksPath in a README',
    'Bash',
    'grep -rn hooksPath scripts/README.md',
    'silent',
  ],
  [
    'commit message that names hooksPath',
    'Bash',
    'git commit -m "docs: say how core.hooksPath is set once per clone"',
    'silent',
  ],
  [
    'read the file that lists the variable names',
    'Bash',
    'cat scripts/_lib/git-run.mjs',
    'silent',
  ],
  [
    'grep that file for the prefix GIT_CONFIG_',
    'Bash',
    'grep -n GIT_CONFIG_ scripts/_lib/git-run.mjs',
    'silent',
  ],
  [
    'grep that file for a full variable name (denied: the command names it)',
    'Bash',
    'grep -n GIT_CONFIG_COUNT scripts/_lib/git-run.mjs',
    'override',
  ],
  ['GIT_CONFIG_NOSYSTEM', 'Bash', 'GIT_CONFIG_NOSYSTEM=1 git status', 'silent'],
  // The widened separators do not swallow ordinary text.
  [
    'a word that ends in f before -c, with a key',
    'Bash',
    'echo stuff-c core.hooksPath',
    'silent',
  ],
  [
    'a word that ends in f before -c, no key',
    'Bash',
    'echo stuff-c color.ui',
    'silent',
  ],
  [
    'a word that ends in b before -c, with a key',
    'Bash',
    'echo grab-c core.hooksPath',
    'silent',
  ],
  // A bare letter is not an escape: the pattern wants the backslash. After -c these are the attached form, which
  // git rejects, so silent is the right answer; they fail if the escape letters were written without the backslash.
  [
    'a bare f after -c is not a separator (attached form, rejected by git)',
    'Bash',
    'git -cfcore.hooksPath=/x status',
    'silent',
  ],
  [
    'a bare n after -c is not a separator',
    'Bash',
    'git -cncore.hooksPath=/x status',
    'silent',
  ],
  [
    'a bare u000b after -c is not a separator',
    'Bash',
    'git -cu000bcore.hooksPath=/x status',
    'silent',
  ],
  [
    'a word that ends in u000b before -c',
    'Bash',
    'echo bu000b-c core.hooksPath',
    'silent',
  ],
  [
    'a lone backtick before a word that is not an override',
    'PowerShell',
    'Write-Host `hello',
    'silent',
  ],
  [
    'backtick continuation before a harmless key',
    'PowerShell',
    'git -c `\ncolor.ui=never log',
    'silent',
  ],
  [
    'form feed before a harmless key',
    'PowerShell',
    'git -c\fcolor.ui=never log',
    'silent',
  ],
  [
    'vertical tab before a harmless key, upper-case hex escape',
    'PowerShell',
    'git\v-c\vcolor.ui=never log',
    'silent',
    upperHex,
  ],
  [
    'form feed and vertical tab, no override anywhere',
    'PowerShell',
    'git\fstatus\vgit\flog',
    'silent',
  ],
  [
    'git rejects the attached -c form, so silent',
    'Bash',
    'git -ccore.hooksPath=/x status',
    'silent',
  ],
  [
    'git rejects -c=key=value, so silent',
    'Bash',
    'git -c=core.hooksPath=/x status',
    'silent',
  ],
  [
    'git rejects an abbreviated --config-env, so silent',
    'Bash',
    'git --config-en=core.hooksPath=V status',
    'silent',
  ],

  // ---- rule 3: a command that sets a push-window override asks the owner ----
  ...OVERRIDE_VARS.flatMap(pushWindowCases),
  ...pushWindowSizeCases(UW_STREAM),
  // Both variables in one command: one static reason, naming the first one the hook looks for (NIGHTLY).
  [
    'ask: both variables set, NIGHTLY first',
    'Bash',
    `${NIGHTLY}=1 ${UW_STREAM}=1 git push`,
    asks(NIGHTLY),
  ],
  [
    'ask: both variables set, UW_STREAM first (the reason names NIGHTLY)',
    'Bash',
    `${UW_STREAM}=1 ${NIGHTLY}=1 git push`,
    asks(NIGHTLY),
  ],
  [
    'ask: export of both, NIGHTLY has no value',
    'Bash',
    `export ${NIGHTLY} ${UW_STREAM}=1`,
    asks(NIGHTLY),
  ],
  [
    'silent: names both variables in a grep',
    'Bash',
    `grep -rn -e ${NIGHTLY} -e ${UW_STREAM} scripts/ nightly/README.md`,
    'silent',
  ],
  [
    'silent: cat the guard module',
    'Bash',
    'cat scripts/_lib/nightly-push-window.mjs',
    'silent',
  ],
  [
    'silent: cat the other guard module',
    'Bash',
    'cat scripts/_lib/uw-stream-push-window.mjs',
    'silent',
  ],
  [
    'silent: plain push, no override',
    'Bash',
    'git push origin HEAD:main',
    'silent',
  ],

  // ---- shape of the input ----
  ['empty payload', null, null, 'silent'],
  [
    '100 KB heredoc, no override',
    'Bash',
    `cat <<'EOF' > notes.txt\n${big.slice(0, 100 * 1024)}\nEOF`,
    'silent',
  ],
  [
    '1 MB heredoc, no override',
    'Bash',
    `cat <<'EOF' > notes.txt\n${big}\nEOF`,
    'silent',
  ],
  ['1 MB of spaces and backslashes after -c', 'Bash', dashCCommand, 'silent'],
  [
    '1 MB heredoc that ends in an override',
    'Bash',
    `cat <<'EOF' > notes.txt\n${big}\nEOF\ngit -c core.hooksPath=/x push`,
    'override',
  ],
  [
    'override in a heredoc body (accepted false positive)',
    'Bash',
    "cat <<'EOF' > notes.txt\nuse git -c hook.x.enabled=false\nEOF",
    'override',
  ],
];

function payload(tool, command) {
  if (tool === null) return '';
  const p = {
    session_id: 'test',
    tool_name: tool,
    cwd,
    tool_use_id: 'toolu_test',
  };
  // a null command carries the flag in the description, like env-shell-guard's no-command case
  p.tool_input =
    command === null
      ? { description: `see ${FLAG}` }
      : { command, description: 'test' };
  return JSON.stringify(p);
}

function decide(hookPath, input, env = spawnEnv) {
  const r = spawnSync('bash', [hookPath], {
    input,
    encoding: 'utf8',
    timeout: 30_000,
    env,
  });
  if (r.status !== 0) return `exit ${r.status}`;
  if (r.stderr.trim()) return 'stderr';
  if (!r.stdout.trim()) return 'silent';
  let out;
  try {
    out = JSON.parse(r.stdout);
  } catch {
    return 'bad json';
  }
  const h = out?.hookSpecificOutput;
  if (h?.hookEventName !== 'PreToolUse') return 'other';
  const reason = String(h.permissionDecisionReason);
  if (h.permissionDecision === 'deny') {
    if (/^no-verify-guard: --no-verify skips the commit gate/.test(reason))
      return 'no-verify';
    if (
      /^no-verify-guard: this command overrides the hook configuration of git for one run/.test(
        reason,
      )
    )
      return 'override';
  }
  // Rule 3 asks, not denies, and its reason names the one variable it found and not the other.
  if (h.permissionDecision === 'ask') {
    const named = OVERRIDE_VARS.filter((name) => reason.includes(name));
    if (
      named.length === 1 &&
      reason.startsWith(`no-verify-guard: this command sets ${named[0]}, `)
    )
      return asks(named[0]);
  }
  return 'other';
}

let failed = 0;
let checks = 0;
const check = (name, want, got) => {
  const ok = got === want;
  checks++;
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: want ${want}, got ${got}`);
};

function runCase(
  [name, tool, command, want, rewrite],
  suffix = '',
  env = spawnEnv,
) {
  const started = Date.now();
  let input = payload(tool, command);
  if (rewrite) {
    const rewritten = rewrite(input);
    if (rewritten === input) {
      failed++;
      console.log(
        `FAIL ${name}: the rewrite changed nothing, so the case tests nothing`,
      );
    }
    input = rewritten;
  }
  check(`${name}${suffix}`, want, decide(hook, input, env));
  const took = Date.now() - started;
  if (took > 5000) {
    failed++;
    console.log(
      `FAIL ${name}${suffix}: took ${took} ms, the hook must stay fast on a large payload`,
    );
  }
}

for (const c of cases) runCase(c);

// The cases that depend on the locale, again, from a caller that exports a UTF-8 one: two small ones whose answer a
// UTF-8 reader would change, and the big ones. The hook sets the C locale itself before it reads anything, so it must
// give the same answer in the same time. glibc's regex search is slow at every start position in a UTF-8 locale (the
// 1 MB `-c` case took 59 s in the ubuntu:26.04 container before the hook pinned its locale, which is past the hook's
// 30 s timeout, and the 250 KB tab case 1.4 s against 0.3 s in the C locale), and bash reads the locale from the
// variable the moment the script assigns it.
const utf8Cases = [
  // Small: the answers a UTF-8 reader would change.
  ['a no-break space before -c', 'Bash', nbspBeforeC, 'override'],
  ['a non-ASCII letter before -c', 'Bash', nonAsciiLetterBeforeC, 'override'],
  ['1 MB of spaces and backslashes after -c', 'Bash', dashCCommand, 'silent'],
  [
    '1 MB heredoc that ends in an override',
    'Bash',
    `cat <<'EOF' > notes.txt\n${big}\nEOF\ngit -c core.hooksPath=/x push`,
    'override',
  ],
  [
    '250 KB of tabs after ;, then it',
    'Bash',
    `echo hi;${'\t'.repeat(128 * 1024)}${UW_STREAM}=1 git push`,
    asks(UW_STREAM),
  ],
  [
    '250 KB of tabs, names one variable and sets the other',
    'Bash',
    namesOneSetsOther('\t'.repeat(128 * 1024)),
    asks(UW_STREAM),
  ],
];
for (const c of utf8Cases) runCase(c, ' [UTF-8 caller]', utf8Env);

// The same-size comparison. Both payloads name one variable (NIGHTLY, whose patterns find nothing) and set the other
// after a long run of separators: JSON tab escapes in one, spaces of the same size in the other. A linear matcher does
// the same work on both. glibc's regex search made the tabs quadratic whenever the patterns ran under nocasematch (in
// the ubuntu:26.04 container 1.0 s against 0.13 s at 512 KB, and the CI runner needed 8.9 s for 250 KB), and a
// time limit can't pin that on a quick machine, so this compares the two: the tabs may take at most twice as long as
// the spaces, plus 100 ms. Each is timed up to three times and the fastest counts, since noise only adds time; the
// spaces run all three, the tabs stop once one is within the limit.
const tabRun = 256 * 1024;
const tabsInput = payload('Bash', namesOneSetsOther('\t'.repeat(tabRun)));
const spacesInput = payload('Bash', namesOneSetsOther(' '.repeat(2 * tabRun)));
check(
  'the tabs and spaces payloads are the same size',
  spacesInput.length,
  tabsInput.length,
);
const timed = (input) => {
  const started = performance.now();
  const got = decide(hook, input);
  return { ms: performance.now() - started, got };
};
const answers = [];
let spacesMs = Infinity;
for (let i = 0; i < 3; i++) {
  const run = timed(spacesInput);
  spacesMs = Math.min(spacesMs, run.ms);
  answers.push(run.got);
}
const tabsLimitMs = 2 * spacesMs + 100;
let tabsMs = Infinity;
for (let i = 0; i < 3 && tabsMs > tabsLimitMs; i++) {
  const run = timed(tabsInput);
  tabsMs = Math.min(tabsMs, run.ms);
  answers.push(run.got);
}
check(
  'same-size comparison: every run asks about the variable it sets',
  true,
  answers.every((got) => got === asks(UW_STREAM)),
);
checks++;
const tabsInTime = tabsMs <= tabsLimitMs;
if (!tabsInTime) failed++;
console.log(
  `${tabsInTime ? 'ok  ' : 'FAIL'} same-size comparison: ${tabRun / 1024}K tab escapes took ${Math.round(tabsMs)} ms, the same size in spaces ${Math.round(spacesMs)} ms, limit ${Math.round(tabsLimitMs)} ms (twice the spaces plus 100)`,
);

// Rule 1's reason text is kept byte for byte: the guard's callers and the owner's habits read it.
const r1 = spawnSync('bash', [hook], {
  input: payload('Bash', `git commit ${FLAG}`),
  encoding: 'utf8',
  env: spawnEnv,
});
check(
  'rule 1 reason text unchanged',
  'no-verify-guard: --no-verify skips the commit gate (.githooks/pre-commit), and Claude may not skip it. Run `npm run review`, then commit normally. If the owner wants an unreviewed commit, they make it from their own terminal, which is not gated. If this command only mentions the flag (a message or a search), reword it without the literal flag.',
  JSON.parse(r1.stdout).hookSpecificOutput.permissionDecisionReason,
);
// Rule 3's reason says which guard the variable skips and that it needs the owner's go for this one push.
for (const v of OVERRIDE_VARS) {
  const r3 = spawnSync('bash', [hook], {
    input: payload('Bash', `${v}=1 git push`),
    encoding: 'utf8',
    env: spawnEnv,
  });
  let reason = null;
  try {
    reason = String(
      JSON.parse(r3.stdout).hookSpecificOutput.permissionDecisionReason,
    );
  } catch {
    // no JSON: the check below fails
  }
  const guard = v === NIGHTLY ? 'nightly' : 'uw-stream';
  check(
    `rule 3 reason text [${v}]`,
    true,
    reason !== null &&
      reason.includes(`skips the ${guard} push-window guard`) &&
      reason.includes("the owner's go for this one push"),
  );
}
// Rule 3 runs a variable's patterns only on a payload that holds its name, so a payload that sets one variable and
// does not name the other does not pay for the other's scan: on 250 KB of tabs the CI runner spent most of 8.9 s in
// the other variable's patterns. A timing check can't pin that on a quick machine, so this reads `bash -x`, which
// prints every `[[ =~ ]]` the hook runs: the payload, then ` =~ `, then the pattern, and a variable's patterns hold
// its name, each letter spelled as a bracket pair ([nN]) so that no pattern needs nocasematch; `unspell` turns the
// pairs back into letters. Two payload forms: one that sets the variable, and one that only names it. The hook checks
// NIGHTLY first and leaves at once when it finds that one set, so only the UW_STREAM setter and the two names-only
// payloads (where NIGHTLY's scan runs and finds nothing, then UW_STREAM's would) can tell a hook that skips from one
// that does not.
const unspell = (pattern) =>
  pattern.replace(/\[([A-Za-z])([A-Za-z])\]/g, (pair, a, b) =>
    a !== b && a.toLowerCase() === b.toLowerCase() ? a.toUpperCase() : pair,
  );
for (const [own, other] of [
  [NIGHTLY, UW_STREAM],
  [UW_STREAM, NIGHTLY],
]) {
  for (const [form, command] of [
    ['sets', `echo hi; ${own}=1 git push`],
    ['only names', `echo ${own}`],
  ]) {
    const trace = spawnSync('bash', ['-x', hook], {
      input: payload('Bash', command),
      encoding: 'utf8',
      env: spawnEnv,
    }).stderr;
    const patterns = trace
      .split('\n')
      .filter((line) => line.includes(' =~ '))
      .map((line) => unspell(line.slice(line.indexOf(' =~ '))));
    check(
      `rule 3 runs ${own}'s patterns on a payload that ${form} ${own}`,
      true,
      patterns.some((pattern) => pattern.includes(own)),
    );
    check(
      `rule 3 skips ${other}'s patterns on a payload that ${form} ${own}`,
      false,
      patterns.some((pattern) => pattern.includes(other)),
    );
  }
}
// Garbage in, silence out: the guard fails open.
check(
  'payload that is not JSON',
  'silent',
  decide(hook, 'not json at all {{{'),
);
check(
  'payload with no command field',
  'silent',
  decide(hook, JSON.stringify({ tool_name: 'Bash', tool_input: {} })),
);

console.log(failed ? `${failed} of ${checks} failed` : `all ${checks} passed`);
process.exit(failed ? 1 : 0);
