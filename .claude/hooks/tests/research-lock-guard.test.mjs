// Case table for research-lock-guard.sh: which shell commands a Claude session may not run (locking a
// research plan, storing the signer key, signing with ssh-keygen), and which stay silent.
// Run: node .claude/hooks/tests/research-lock-guard.test.mjs [path/to/research-lock-guard.sh]
// It spawns the hook from Node, as Claude Code does. The payload is built with JSON.stringify, so a
// double quote reaches the hook as backslash + quote, as it does in a real payload.
// This file holds the literal forbidden forms on purpose. Never paste one into a shell command (the guard
// denies it once it is live), and edit this file only with the Write or Edit tool.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const hook = process.argv[2] ?? join(here, '..', 'research-lock-guard.sh');
const cwd = 'F:/dev/strike-calculator';

const REASON =
  "research-lock-guard: locking a research plan and signing with the lock key are the owner's, from their own terminal, and a Claude session may not run them. This command invokes the ledger's lock or init-signer command, or the signing mode of ssh-keygen. Give the owner the command to run. If this command only mentions one of them (a message or a search), reword it.";

// A 1 MB run, for the large payloads.
const big = 'x'.repeat(1024 * 1024);
const heredoc = (body) => `cat <<'EOF' > notes.txt\n${body}\nEOF`;

const LOCK = 'python -m research_ledger lock ml/plans/s/2026-12-28-x.yaml';
const SIGN =
  'ssh-keygen -Y sign -f ~/.ssh/research_lock -n research-ledger-lock p.txt';

// The commit that ships this hook. Its own guard must not deny it.
const OWN_COMMIT = `git add -- .claude/hooks/research-lock-guard.sh .claude/settings.json && git commit -F - <<'EOF'
feat(claude): Block a Claude session from locking or signing a research plan

A PreToolUse hook refuses the ledger's lock and init-signer commands and the
signing mode of ssh-keygen. It backs up the CLAUDECODE check inside the CLI.
EOF`;

// [name, tool, command, want, description?]; want is 'deny' or 'silent'.
const cases = [
  // ---- denied: the module entry points ----
  ['-m research_ledger lock', 'Bash', LOCK, 'deny'],
  [
    '-m research_ledger init-signer',
    'Bash',
    'python -m research_ledger init-signer --key ~/.ssh/research-lock',
    'deny',
  ],
  [
    'the venv python',
    'Bash',
    'ml/.venv/Scripts/python -m research_ledger lock p.yaml',
    'deny',
  ],
  [
    'behind an allowed command, &&',
    'Bash',
    'cd ml/src && python -m research_ledger lock ../plans/s/p.yaml',
    'deny',
  ],
  [
    'behind an allowed command, ;',
    'PowerShell',
    'git status; python -m research_ledger lock p.yaml',
    'deny',
  ],
  [
    '-m attached to the module',
    'Bash',
    'python -mresearch_ledger lock p.yaml',
    'deny',
  ],
  [
    '-m bundled with another flag',
    'Bash',
    'python -Im research_ledger lock p.yaml',
    'deny',
  ],
  [
    'a dotted prefix, src.research_ledger',
    'Bash',
    'cd ml && python -m src.research_ledger lock p.yaml',
    'deny',
  ],
  [
    'the cli module',
    'Bash',
    'python -m research_ledger.cli lock p.yaml',
    'deny',
  ],
  [
    'the __main__ module',
    'Bash',
    'python -m research_ledger.__main__ init-signer --key k',
    'deny',
  ],

  // ---- denied: quotes, spacing and line ends ----
  [
    'double-quoted subcommand',
    'Bash',
    'python -m research_ledger "lock" p.yaml',
    'deny',
  ],
  [
    'single-quoted subcommand',
    'Bash',
    "python -m research_ledger 'init-signer' --key k",
    'deny',
  ],
  [
    'quoted module',
    'PowerShell',
    'python -m "research_ledger" lock p.yaml',
    'deny',
  ],
  ['double spaces', 'Bash', 'python -m  research_ledger   lock p.yaml', 'deny'],
  ['a tab', 'Bash', 'python -m research_ledger\tlock p.yaml', 'deny'],
  [
    'a bash line continuation',
    'Bash',
    'python -m research_ledger \\\n  lock p.yaml',
    'deny',
  ],
  [
    'a CRLF line continuation',
    'Bash',
    'python -m research_ledger \\\r\nlock p.yaml',
    'deny',
  ],
  [
    'a PowerShell backtick continuation',
    'PowerShell',
    'python -m research_ledger `\nlock p.yaml',
    'deny',
  ],
  [
    'a PowerShell backtick inside the word',
    'PowerShell',
    'python -m research_ledger lo`ck p.yaml',
    'deny',
  ],
  ['a lone CR', 'PowerShell', 'python -m research_ledger\rlock p', 'deny'],
  ['a form feed', 'PowerShell', 'python -m research_ledger\flock p', 'deny'],

  // ---- denied: by the path of the file ----
  [
    'path to __main__.py',
    'Bash',
    'python ml/src/research_ledger/__main__.py lock p.yaml',
    'deny',
  ],
  [
    'path to cli.py',
    'Bash',
    'python ml/src/research_ledger/cli.py init-signer --key k',
    'deny',
  ],
  [
    'Windows path to cli.py',
    'PowerShell',
    'python ml\\src\\research_ledger\\cli.py lock p.yaml',
    'deny',
  ],
  [
    'quoted Windows paths to python and __main__.py',
    'PowerShell',
    "& 'ml\\.venv\\Scripts\\python.exe' 'ml\\src\\research_ledger\\__main__.py' lock p.yaml",
    'deny',
  ],
  [
    'a Bash path with escaped backslashes',
    'Bash',
    'python ml\\\\src\\\\research_ledger\\\\cli.py lock p.yaml',
    'deny',
  ],

  // ---- denied: python -c ----
  [
    '-c calls the lock command',
    'Bash',
    `python -c "from research_ledger.cli import main; main(['lock', 'p.yaml'])"`,
    'deny',
  ],
  [
    '-c names init-signer',
    'Bash',
    `python -c 'import research_ledger.cli as c; c.main(["init-signer", "--key", "k"])'`,
    'deny',
  ],
  [
    '-c names init_signer',
    'Bash',
    'python -c "from research_ledger import cli; cli.init_signer"',
    'deny',
  ],
  [
    'python3 -c',
    'Bash',
    `python3 -c "from research_ledger import cli; cli.main(['lock'])"`,
    'deny',
  ],
  [
    'the venv python.exe with -c',
    'PowerShell',
    `ml\\.venv\\Scripts\\python.exe -c "from research_ledger import cli; cli.main(['lock'])"`,
    'deny',
  ],
  [
    'the py launcher with -c',
    'PowerShell',
    `py -3 -c "from research_ledger import cli; cli.main(['lock'])"`,
    'deny',
  ],
  [
    'an option with a value before -c',
    'Bash',
    `python -X utf8 -c "from research_ledger import cli; cli.main(['lock'])"`,
    'deny',
  ],
  [
    '-c bundled with another flag',
    'Bash',
    `python -Ic "from research_ledger import cli; cli.main(['lock'])"`,
    'deny',
  ],
  [
    '-c with code over several lines',
    'Bash',
    `python -c "\nfrom research_ledger import cli\ncli.main(['lock'])\n"`,
    'deny',
  ],
  [
    '-c with PowerShell backtick-escaped quotes',
    'PowerShell',
    'python -c "from research_ledger.cli import main; main([`"lock`"])"',
    'deny',
  ],
  [
    '-c with backslash-escaped quotes inside the code',
    'Bash',
    'python -c "from research_ledger import cli; cli.main([\\"lock\\"])"',
    'deny',
  ],
  [
    '-c with single-quoted code in PowerShell',
    'PowerShell',
    `python -c 'from research_ledger import cli; cli.main([\\"lock\\"])'`,
    'deny',
  ],
  [
    'a quoted python.exe path with -c',
    'PowerShell',
    `& "C:\\dev\\ml\\.venv\\Scripts\\python.exe" -c "from research_ledger import cli; cli.main(['lock'])"`,
    'deny',
  ],
  [
    'a single-quoted python.exe path with -c',
    'PowerShell',
    `& '.\\ml\\.venv\\Scripts\\python.exe' -c "from research_ledger import cli; cli.main(['lock'])"`,
    'deny',
  ],
  [
    'a tab between -c and the code',
    'Bash',
    `python -c\t"from research_ledger import cli; cli.main(['lock'])"`,
    'deny',
  ],
  [
    'two spaces between -c and the code',
    'Bash',
    `python -c  "from research_ledger import cli; cli.main(['lock'])"`,
    'deny',
  ],
  // Code that is not one quoted word: the hook reads on from -c to the end.
  [
    '-c with a PowerShell here-string',
    'PowerShell',
    "python -c @'\nfrom research_ledger import cli\ncli.main(['lock'])\n'@",
    'deny',
  ],
  [
    '-c with doubled quotes in PowerShell',
    'PowerShell',
    "python -c 'from research_ledger import cli; cli.main([''lock''])'",
    'deny',
  ],
  [
    "-c with bash's '\\'' inside single quotes",
    'Bash',
    "python -c 'from research_ledger import cli; cli.main(['\\''lock'\\''])'",
    'deny',
  ],
  [
    "-c with bash's '\"'\"' inside single quotes",
    'Bash',
    `python -c 'from research_ledger import cli; cli.main(['"'"'lock'"'"'])'`,
    'deny',
  ],
  [
    "-c with $'...' code",
    'Bash',
    `python -c $'from research_ledger import cli; cli.main(["lock"])'`,
    'deny',
  ],
  [
    '-c inside bash -c',
    'Bash',
    `bash -c "python -c \\"from research_ledger import cli; cli.main(['lock'])\\""`,
    'deny',
  ],
  [
    'the subcommand as an argument after -c code',
    'Bash',
    'python -c "from research_ledger.cli import main; main()" lock p.yaml',
    'deny',
  ],
  [
    'the subcommand as a quoted argument after -c code',
    'PowerShell',
    `python -c 'from research_ledger.cli import main; main()'  'init-signer'`,
    'deny',
  ],

  // ---- denied: quoted option words ----
  [
    'a quoted -c',
    'Bash',
    `python "-c" "from research_ledger import cli; cli.main(['lock'])"`,
    'deny',
  ],
  [
    'a single-quoted -c after &',
    'PowerShell',
    `& python '-c' "from research_ledger import cli; cli.main(['lock'])"`,
    'deny',
  ],
  [
    'quoted options before -c',
    'Bash',
    `python "-X" "utf8" -c "from research_ledger import cli; cli.main(['lock'])"`,
    'deny',
  ],
  [
    'Start-Process with a list of arguments',
    'PowerShell',
    `Start-Process python -ArgumentList '-c', "from research_ledger import cli; cli.main(['lock'])"`,
    'deny',
  ],
  [
    'Start-Process with an unquoted list of arguments',
    'PowerShell',
    `Start-Process python -ArgumentList -c,"from research_ledger import cli; cli.main(['lock'])"`,
    'deny',
  ],
  [
    'Start-Process with -c and its code in one string',
    'PowerShell',
    `Start-Process python -ArgumentList '-c "from research_ledger import cli; cli.main([''lock''])"'`,
    'deny',
  ],
  [
    'sixteen options before -c',
    'Bash',
    `python ${'-B '.repeat(16)}-c "from research_ledger import cli; cli.main(['lock'])"`,
    'deny',
  ],

  // ---- denied: a doubled quote in the code, before a space ----
  [
    'doubled single quotes before a space',
    'PowerShell',
    `python -c 'from research_ledger import cli; x = '' ''; cli.main([''lock''])'`,
    'deny',
  ],
  [
    'doubled double quotes before a space',
    'PowerShell',
    `python -c "from research_ledger import cli; x = "" ""; cli.main([""lock""])"`,
    'deny',
  ],

  // ---- denied: a quoted word inside another shell's quotes ----
  [
    'a subcommand quoted inside bash -c',
    'Bash',
    'bash -c "cd ml/src && python -m research_ledger \\"lock\\" p.yaml"',
    'deny',
  ],
  [
    'a subcommand quoted inside powershell -Command',
    'PowerShell',
    'powershell -Command "python -m research_ledger \\"init-signer\\" --key k"',
    'deny',
  ],
  [
    'sign quoted inside bash -c',
    'Bash',
    'bash -c "ssh-keygen -Y \\"sign\\" -f k p.yaml"',
    'deny',
  ],

  // ---- denied: ssh-keygen signing ----
  ['ssh-keygen -Y sign', 'Bash', SIGN, 'deny'],
  ['-Ysign', 'Bash', 'ssh-keygen -Ysign -f k -n ns p.yaml', 'deny'],
  ['ssh-keygen.exe', 'Bash', 'ssh-keygen.exe -Y sign -f k p.yaml', 'deny'],
  [
    'the program name in upper case',
    'PowerShell',
    'SSH-KEYGEN.EXE -Y sign -f k p.yaml',
    'deny',
  ],
  [
    'the program name in mixed case',
    'PowerShell',
    'Ssh-KeyGen -Y sign -f k p.yaml',
    'deny',
  ],
  ['PowerShell & call', 'PowerShell', '& ssh-keygen -Y sign -f k p', 'deny'],
  [
    'PowerShell & call, quoted Windows path',
    'PowerShell',
    '& "C:\\Windows\\System32\\OpenSSH\\ssh-keygen.exe" -Y sign -f k p',
    'deny',
  ],
  [
    'options before -Y',
    'Bash',
    '/usr/bin/ssh-keygen -q -f k -Y sign -n ns p.yaml',
    'deny',
  ],
  ['quoted sign', 'Bash', 'ssh-keygen -Y "sign" -f k p.yaml', 'deny'],
  ['spaced out', 'Bash', 'ssh-keygen  -Y   sign -f k p.yaml', 'deny'],
  [
    'a line continuation before -Y',
    'Bash',
    'ssh-keygen \\\n  -Y sign -f k p.yaml',
    'deny',
  ],
  ['piped into', 'Bash', 'printf x | ssh-keygen -Y sign -f k -n ns', 'deny'],
  [
    'behind an allowed keygen call, &&',
    'Bash',
    'ssh-keygen -lf k.pub && ssh-keygen -Y sign -f k p.yaml',
    'deny',
  ],

  // ---- denied: accepted false positives, the hook reads the whole payload ----
  ['a description that holds it', 'Bash', 'git status', 'deny', LOCK],
  [
    'a commit message that holds it',
    'Bash',
    'git commit -m "never run ssh-keygen -Y sign here"',
    'deny',
  ],
  [
    'a grep for the whole signing form',
    'Bash',
    'grep -rn "ssh-keygen -Y sign" docs/',
    'deny',
  ],

  // ---- silent: what a session may run ----
  [
    'ssh-keygen -Y verify',
    'Bash',
    'ssh-keygen -Y verify -f signers -I owner -n research-plan -s p.sig',
    'silent',
  ],
  [
    'ssh-keygen -Y find-principals',
    'Bash',
    'ssh-keygen -Y find-principals -s p.sig -f signers',
    'silent',
  ],
  ['ssh-keygen -lf', 'Bash', 'ssh-keygen -lf ~/.ssh/k.pub', 'silent'],
  [
    'ssh-keygen -t ed25519',
    'Bash',
    'ssh-keygen -t ed25519 -f ~/.ssh/research-lock -C research-lock',
    'silent',
  ],
  [
    'ssh-keygen -y prints a public key',
    'Bash',
    'ssh-keygen -y -f ~/.ssh/k',
    'silent',
  ],
  ['report', 'Bash', 'python -m research_ledger report lottery', 'silent'],
  ['list', 'Bash', 'python -m research_ledger list --since 7d', 'silent'],
  [
    'checkout',
    'Bash',
    'cd ml/src && python -m research_ledger checkout lottery 2026-12-28-x',
    'silent',
  ],
  [
    'init is not init-signer',
    'Bash',
    'python -m research_ledger init',
    'silent',
  ],
  [
    'verify-lock is not lock',
    'Bash',
    'python -m research_ledger verify-lock',
    'silent',
  ],
  [
    'a note that talks about the lock',
    'Bash',
    'python -m research_ledger note s r --text "about the lock" --author-kind claude',
    'silent',
  ],
  ['grep for lock', 'Bash', 'grep -rn lock ml/src/research_ledger/', 'silent'],
  ['rg for lock', 'Bash', 'rg -w lock ml/src/research_ledger', 'silent'],
  [
    'grep for init-signer in cli.py',
    'Bash',
    'grep -n "init-signer" ml/src/research_ledger/cli.py',
    'silent',
  ],
  ['cat cli.py', 'Bash', 'cat ml/src/research_ledger/cli.py', 'silent'],
  [
    'git diff of the entry points',
    'Bash',
    'git diff -- ml/src/research_ledger/cli.py ml/src/research_ledger/__main__.py',
    'silent',
  ],
  [
    'the lock tests',
    'Bash',
    'python -m pytest ml/tests/test_research_ledger_lock.py',
    'silent',
  ],
  [
    'the lock tests, picking init_signer',
    'PowerShell',
    'ml\\.venv\\Scripts\\python.exe -m pytest ml/tests/test_research_ledger_lock.py -k "init_signer"',
    'silent',
  ],
  [
    'another -c, then the lock tests',
    'Bash',
    'python -c "print(1)" && python -m pytest ml/tests/test_research_ledger_lock.py',
    'silent',
  ],
  [
    "grep -c after a python command is not python's -c",
    'Bash',
    'python -V && grep -c lock ml/src/research_ledger/cli.py',
    'silent',
  ],
  [
    "grep -c after a script is not python's -c",
    'Bash',
    'python make.py; grep -c lock ml/src/research_ledger/cli.py',
    'silent',
  ],
  [
    'a ; right after a python option ends the command',
    'Bash',
    'python -V; grep -c lock ml/src/research_ledger/cli.py',
    'silent',
  ],
  [
    "a script's own -c is not python's",
    'Bash',
    'ml/scripts/tool.py -c lock ml/src/research_ledger',
    'silent',
  ],
  [
    '-c code that does not name the ledger',
    'Bash',
    `grep -rn x ml/src/research_ledger && python -c "print('lock')"`,
    'silent',
  ],
  [
    '-c that reads the ledger',
    'Bash',
    `python -c "from research_ledger import report; print(report.clean('x'))"`,
    'silent',
  ],
  [
    '-c that names verify_lock',
    'Bash',
    'python -c "from research_ledger import ledger; ledger.verify_lock"',
    'silent',
  ],
  [
    "-c that prints the word 'locked'",
    'Bash',
    `python -c "import research_ledger; print('locked')"`,
    'silent',
  ],
  ['-c without the ledger', 'Bash', `python -c "print('lock')"`, 'silent'],
  [
    '-c that says lock, then a command that names the ledger',
    'Bash',
    `python -c "print('lock')" && ls ml/src/research_ledger`,
    'silent',
  ],
  [
    'a quoted -c, then a grep for lock',
    'Bash',
    'python "-c" "print(1)" && grep -rn lock ml/src/research_ledger/',
    'silent',
  ],
  [
    'a list of arguments, then a search for lock',
    'PowerShell',
    `Start-Process python -ArgumentList '-c', "print(1)"; rg -w lock ml/src/research_ledger`,
    'silent',
  ],
  [
    'an argument after -c code that only starts with lock',
    'Bash',
    'python -c "import research_ledger" lock-notes.txt',
    'silent',
  ],
  // Python's code ends with its quotes: a later command or the description is not part of it.
  [
    'a grep for lock after a -c',
    'Bash',
    'python -c "print(1)" && grep -rn lock ml/src/research_ledger/',
    'silent',
  ],
  [
    'a description that says lock, after -c that reads the ledger',
    'Bash',
    'python -c "from research_ledger import constants; print(constants.LEDGER_EPOCH)"',
    'silent',
    'Read the epoch before the lock',
  ],
  [
    'a grep of cli.py for lock after a -c',
    'Bash',
    'python -c "import json"; grep -n lock ml/src/research_ledger/cli.py',
    'silent',
  ],
  [
    '-c piped into a grep for lock',
    'Bash',
    'python -c "from research_ledger import cli; help(cli)" | grep -i lock',
    'silent',
  ],
  [
    'git log --grep lock on the line after a -c',
    'Bash',
    'python -c "print(1)"\ngit log --oneline --grep lock -- ml/src/research_ledger',
    'silent',
  ],
  [
    'single-quoted code, then a grep for lock',
    'Bash',
    "python -c 'print(1)'; grep -n lock ml/src/research_ledger/cli.py",
    'silent',
  ],
  [
    'escaped quotes in the code, then a grep for lock',
    'Bash',
    'python -c "print(\\"a\\")" && grep -rn lock ml/src/research_ledger/',
    'silent',
  ],
  [
    'backtick-escaped quotes in the code, then a search for lock',
    'PowerShell',
    'python -c "print(`"a`")"; rg -w lock ml/src/research_ledger',
    'silent',
  ],
  [
    '-c inside bash -c, then a grep for lock',
    'Bash',
    `bash -c "python -c 'print(1)'" && grep -rn lock ml/src/research_ledger/`,
    'silent',
  ],
  [
    "-c inside bash -c's single quotes, then a grep for lock",
    'Bash',
    `bash -c 'python -c "print(1)"' && grep -rn lock ml/src/research_ledger/`,
    'silent',
  ],
  [
    'a redirect right after the code',
    'Bash',
    'python -c "print(1)">out.txt; grep -n lock ml/src/research_ledger/cli.py',
    'silent',
  ],
  [
    'an input redirect right after the code',
    'Bash',
    'python -c "print(1)"<in.txt; grep -n lock ml/src/research_ledger/cli.py',
    'silent',
  ],
  [
    'the end of a command substitution right after the code',
    'Bash',
    'V=$(python -c "print(1)"); grep -n lock ml/src/research_ledger/cli.py',
    'silent',
  ],
  [
    'the end of a PowerShell script block right after the code',
    'PowerShell',
    '& { python -c "print(1)"}; rg -w lock ml/src/research_ledger',
    'silent',
  ],
  [
    "another shell's closing quote at the end of the command",
    'Bash',
    `bash -c "python -c 'import research_ledger'"`,
    'silent',
    'Import it before the lock',
  ],
  [
    'a line continuation before the code, then a grep for lock',
    'Bash',
    'python -c \\\n  "print(1)" && grep -rn lock ml/src/research_ledger/',
    'silent',
  ],
  [
    'a PowerShell backtick continuation before the code, then a search',
    'PowerShell',
    'python -c `\n"print(1)"; rg -w lock ml/src/research_ledger',
    'silent',
  ],
  [
    'a message that says how the command works, without -m',
    'Bash',
    'git commit -m "docs: say how research_ledger lock signs a plan"',
    'silent',
  ],
  [
    "git's -m with a longer word after the module name",
    'Bash',
    'git commit -m "research_ledger locked plans cannot change"',
    'silent',
  ],
  ['the commit that ships this hook', 'Bash', OWN_COMMIT, 'silent'],
  ['a plain command', 'Bash', 'git status', 'silent'],

  // ---- large payloads ----
  ['1 MB heredoc, neither name', 'Bash', heredoc(big), 'silent'],
  [
    '1 MB heredoc that ends in a lock',
    'Bash',
    `${heredoc(big)}\n${LOCK}`,
    'deny',
  ],
  [
    '1 MB heredoc that ends in a signing',
    'Bash',
    `${heredoc(big)}\n${SIGN}`,
    'deny',
  ],
  [
    '1 MB heredoc that only names the ledger',
    'Bash',
    heredoc(`research_ledger\n${big}`),
    'silent',
  ],
  [
    '1 MB of quotes, backslashes, spaces and newlines',
    'Bash',
    heredoc(`research_ledger ${'" \\ \n \' ` '.repeat(100 * 1024)}`),
    'silent',
  ],
  [
    '1 MB of keygen calls, none signing',
    'Bash',
    heredoc('ssh-keygen -lf k\n'.repeat(60 * 1024)),
    'silent',
  ],
  [
    '1 MB of python options, no -c',
    'Bash',
    heredoc(`${'python -x '.repeat(100 * 1024)}research_ledger lock`),
    'silent',
  ],
  [
    '1 MB of -c code that only names the ledger',
    'Bash',
    `python -c "import research_ledger\n${'x = 1\n'.repeat(170 * 1024)}"`,
    'silent',
  ],
  [
    '1 MB heredoc, then a -c lock',
    'Bash',
    `${heredoc(big)}\npython -c "from research_ledger import cli; cli.main(['lock'])"`,
    'deny',
  ],
  [
    '1 MB of small -c calls',
    'Bash',
    `${'python -c "print(1)"\n'.repeat(50 * 1024)}ls ml/src/research_ledger`,
    'silent',
  ],
  [
    '256 KB of interpreter names in one option chain, after a -c call',
    'Bash',
    `python -c "import research_ledger" && echo ${'python -x '.repeat(26 * 1024)}`,
    'silent',
  ],
];

function payload(tool, command, description = 'test') {
  return JSON.stringify({
    session_id: 'test',
    tool_name: tool,
    cwd,
    tool_use_id: 'toolu_test',
    tool_input: { command, description },
  });
}

function runHook(input, args = []) {
  return spawnSync('bash', [...args, hook], {
    input,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

function decide(input) {
  const r = runHook(input);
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
  const denied =
    h?.hookEventName === 'PreToolUse' &&
    h.permissionDecision === 'deny' &&
    h.permissionDecisionReason === REASON;
  return denied ? 'deny' : 'other';
}

let failed = 0;
let checks = 0;
const check = (name, want, got) => {
  const ok = got === want;
  checks++;
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: want ${want}, got ${got}`);
};

for (const [name, tool, command, want, description] of cases) {
  const started = Date.now();
  check(name, want, decide(payload(tool, command, description)));
  const took = Date.now() - started;
  if (took > 5000) {
    failed++;
    console.log(
      `FAIL ${name}: took ${took} ms, the hook must stay fast on a large payload`,
    );
  }
}

// Garbage in, silence out: the guard fails open.
check('empty payload', 'silent', decide(''));
check(
  'payload that is not JSON',
  'silent',
  decide('research_ledger ssh-keygen {{{'),
);
check(
  'payload with no command field',
  'silent',
  decide(JSON.stringify({ tool_name: 'Bash', tool_input: {} })),
);

// Every shell call in every session runs this hook, so a payload that holds neither name must leave before
// the normalising step, which starts a process. `bash -x` prints each command the hook runs.
for (const [label, command, wantSed] of [
  ['a plain command', 'git status', false],
  ['a command that names the ledger', 'ls ml/src/research_ledger', true],
  ['a command that names ssh-keygen', 'which SSH-keygen', true],
]) {
  const trace = runHook(payload('Bash', command), ['-x']).stderr;
  check(
    `${label} ${wantSed ? 'is' : 'is not'} normalised`,
    wantSed,
    /\bsed -E\b/.test(trace),
  );
}

// The hook does nothing until settings.json runs it.
const settings = JSON.parse(
  readFileSync(join(here, '..', '..', 'settings.json'), 'utf8'),
);
const groups = (settings.hooks?.PreToolUse ?? []).filter((g) =>
  (g.hooks ?? []).some((h) =>
    h.command?.includes('/hooks/research-lock-guard.sh'),
  ),
);
check('settings: one PreToolUse group holds the guard', 1, groups.length);
check('settings: matcher', 'Bash|PowerShell', groups[0]?.matcher);
check(
  'settings: entry',
  JSON.stringify([
    {
      type: 'command',
      command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/research-lock-guard.sh',
      timeout: 30,
      onFailure: 'continue',
    },
  ]),
  JSON.stringify(groups[0]?.hooks),
);

console.log(failed ? `${failed} of ${checks} failed` : `all ${checks} passed`);
process.exit(failed ? 1 : 0);
