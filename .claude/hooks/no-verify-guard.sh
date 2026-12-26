#!/bin/bash
# PreToolUse hook (Bash and PowerShell tools): a shell command is DENIED when it
# contains `--no-verify` (rule 1) or overrides git's hook configuration for that
# one command (rule 2, owner decision 2026-12-22), and the owner is ASKED when it
# sets a push-window override variable (rule 3, owner decision 2026-12-22).
# Configured in .claude/settings.json with "onFailure": "continue":
#   matcher "Bash|PowerShell", NO "if" filter, so it runs on every shell command.
# Fails open (owner, 2026-10-29): under heavy load, starting Git Bash took
# longer than the 30 s timeout, and with "block" that blocked ordinary shell
# calls in every session. If the guard crashes or times out, the command runs;
# the pre-commit hook still gates normal commits.
#
# Why: `git commit --no-verify` skips .githooks/pre-commit, the commit gate
# that blocks a Claude commit whose staged files differ from what the last
# passing `npm run review` sealed.
# Deny, not ask (owner, 2026-10-29): the gate covers Claude only, so the owner
# makes any unreviewed commit from their own terminal, and auto mode may
# settle an "ask" without showing a prompt.
# Checked 2026-12-23 against https://code.claude.com/docs/en/hooks.md, section
# "PreToolUse `ask` decisions in auto mode": a hook's "ask" normally goes to the
# permission prompt in auto mode, and the classifier does not decide it. The two
# exceptions are calls that Claude Code's own checks also flag (writes to
# protected paths, commands that ask to run outside the sandbox) and
# SubagentHandback calls.
# Spec: docs/superpowers/specs/commit-gate-2026-10-28.md
#
# How: bash tests on the raw payload (command, description, cwd...), no python
# and no lib, so it can't break on a parser. Rule 1 is one substring test. It
# matches `--no-verify`, not bare `no-verify`, so commands that only name this
# file (cat, git log -- hooks/no-verify-guard.sh) pass. Any other mention is
# denied, e.g. a commit message or grep that contains `--no-verify`; that
# false positive is the price of not parsing the shell.
#
# Rule 2, a one-command override of git's hook configuration (owner decision,
# 2026-12-22). Git can replace its configuration for a single command without
# touching a file, and that switches off the same gates the flag does. Denied,
# on any git subcommand (a push and a commit alike), with a reason of its own:
#   - the `-c` option or the `--config-env` option whose key is `core.hooksPath`
#     (git then reads another hooks folder, so .githooks/pre-commit and
#     .githooks/pre-push never run) or any `hook.<...>` key (git 2.54 config
#     hooks: `hook.<name>.enabled`, `.command` and `.event` switch off or
#     replace the push scan `hook.private-content-push`; scripts/README.md,
#     "Push scan setup"). Git ignores the case of section and key names, so
#     `CORE.hookspath` and `HOOK.x.command` count; the option names are
#     case-sensitive (`-C` is a different option). Quotes around the key count.
#     Git 2.55 (probed) takes `-c` only with the key in the NEXT argument and
#     `--config-env` with the key after `=` or in the next argument. It rejects
#     `-ckey=v`, `-c=key=v` and abbreviated `--config-en`, so those are not
#     matched. The payload is JSON, which shapes the pattern: a double quote
#     arrives as backslash + quote; a newline, tab, CR and form feed as backslash
#     + n, t, r and f; a vertical tab as backslash + u000b (JSON.stringify writes
#     lower-case hex, and the pattern takes either case). Exactly what is
#     accepted:
#       before the option: the start of the text; any character that is not a
#         letter, digit, underscore or hyphen (a space, a quote, `;`, `(`, a
#         multibyte character such as a no-break space); or one of the escapes
#         above, so the option may start a line, after a backslash-newline, a
#         CRLF or a PowerShell backtick-newline, and PowerShell's form feed and
#         vertical tab (both count as whitespace there) work as separators.
#       between the option and the key: one or more of a space (or a raw tab,
#         newline, CR, form feed or vertical tab, which JSON never leaves raw), a
#         comma (a PowerShell or Node argument list), a backtick (PowerShell
#         line continuation), two backslashes (a bash backslash-newline as JSON
#         writes it), and the escapes above; quotes may sit round the key
#         (backslash + quote, ', and the dollar sign of $'...' or $"...").
#   - the environment form: any command that names GIT_CONFIG_PARAMETERS,
#     GIT_CONFIG_COUNT, GIT_CONFIG_KEY_<n> or GIT_CONFIG_VALUE_<n>, in either
#     case (Windows environment names ignore case), in bash (`VAR=... git push`,
#     `export`) or PowerShell (`$env:VAR = ...`). Their only use is a
#     per-command config override, and none of this repo's documented commands
#     sets them. Only a command that itself names one of the four variables is
#     denied (a grep for GIT_CONFIG_COUNT); one that names only the prefix
#     GIT_CONFIG_ is allowed.
# Stays silent: `git config core.hooksPath .githooks` (the once-per-clone
# setup), `git config --get core.hooksPath`, `git hook list` and `git hook run`,
# overrides of other keys (`-c color.ui=never`, `-c user.name=x`), and commands
# that only name things (`ls .claude/hooks`, `grep -rn hooksPath scripts/`).
# False positives, accepted like rule 1's: `-c` or `--config-env` followed by
# such a key but not git's (`node -c hook.js`, `grep -c hook.x`), and a
# commit message or a description that holds the option text.
#
# Rule 3, a command that sets a push-window override asks the owner (owner
# decision, 2026-12-22; spec: docs/superpowers/specs/2026-12-22-uw-stream-push-guard-design.md,
# "The override"). The pre-push hook refuses a push that falls in a window it
# guards: the nightly run (override: NIGHTLY_PUSH_WINDOW_OK=1) or the uw-stream
# redeploy window (override: UW_STREAM_PUSH_WINDOW_OK=1). Setting either variable
# skips that guard for one push. A Claude session sets one only with the owner's
# go for that push, and a go to push is not a go to skip the guard. Prose does
# not hold that, so this rule asks: a command that SETS either variable gets a
# static permissionDecision "ask" JSON, one reason per variable that names the
# variable it found, and the owner approves or denies that one push. A command
# that sets both is named for NIGHTLY_PUSH_WINDOW_OK, the one the hook looks for
# first. It asks and does not deny because the owner may say yes. Rule 1's header
# records that auto mode may settle an "ask" without showing a prompt (owner,
# 2026-10-29), and the 2026-12-23 note there says the current docs send an "ask"
# to the prompt in auto mode, bar the two exceptions listed. As a second guard,
# `autoMode.soft_deny` in the owner's user settings (~/.claude/settings.json, not
# published) carries a matching entry that words the override as its own
# action; this rule and that entry go together, and the entry is outside this
# repository.
# Rules 1 and 2 (deny) run first and win. Rule 3 runs after them, on the raw
# payload, and its patterns ignore case, because Windows environment names do (in
# Git Bash a lower-case assignment keeps its lower-case key, but node's
# process.env lookup ignores case on Windows, so the guard finds it under the
# upper-case name; rule 2 matches GIT_CONFIG_* the same way).
# What counts as setting the variable:
#   - an assignment `VAR=` at the start of the command, or right after `;`, `&`
#     (so `&&` and a background `&`), `|` (so `||`) or a newline, with any
#     whitespace between, or after `env ` or `export `; any number of other
#     assignments, `env ` and `export ` words may come before it (`A=1 VAR=1 git
#     push`, `env A=1 VAR=1 git push`). The start of the command is the text right
#     after `"command":"` in the payload, and a newline is backslash + n there (or
#     backslash + r + n for CRLF), as for rule 2.
#   - `export VAR` with no `=`: it exports a value set earlier.
#   - PowerShell `$env:VAR =` or `${env:VAR} =`, anywhere, with any whitespace
#     round the `=`.
# Stays silent: a command that only NAMES the variable, such as a grep, a cat of a
# file, or a `git commit -m "..."` whose text holds it mid-line or opens with it
# (`-m "VAR=1 skips ..."`). A payload that holds no `_PUSH_WINDOW_OK` at all
# leaves the hook right there, before any pattern runs, and a variable's patterns
# run only on a payload that holds that variable's name.
# Accepted false prompts, like rule 1's: the hook reads the whole payload and does
# not parse the shell, so a multi-line message with a line that starts with the
# assignment (a heredoc commit body) asks, and so does a message or a description
# with `;`, `&` or `|` right before the assignment.
#
# Known limits: a deliberate skip of a rule is possible, and the guard can't
# close every route; it catches forgetting, not circumvention. The owner keeps
# the list of known gaps in the main folder's
# .claude/hooks/KNOWN-WORKAROUNDS.local.md, which is not published (owner
# decision 2026-12-23).
#
# "Deny" = exit 0 with a static PreToolUse permissionDecision "deny" JSON on stdout;
# "Ask" = the same with "ask".

INPUT=$(cat)

# Rule 1.
if [[ "$INPUT" == *--no-verify* ]]; then
  printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"no-verify-guard: --no-verify skips the commit gate (.githooks/pre-commit), and Claude may not skip it. Run `npm run review`, then commit normally. If the owner wants an unreviewed commit, they make it from their own terminal, which is not gated. If this command only mentions the flag (a message or a search), reword it without the literal flag."}}'
  exit 0
fi

# Rule 2. The patterns are POSIX ERE for `[[ =~ ]]`, put together from pieces:
#   BEFORE  the option starts a word: the start of the text, a character that is
#           not part of a word, or the JSON escape of a newline, tab, CR, form
#           feed or vertical tab (backslash + n, t, r or f, or backslash + u000b
#           in either hex case: the letter alone would look like the end of a
#           word, and a word that ends in -c is not the option)
#   Q       quotes around a word: a double quote is backslash + quote in JSON,
#           and ANSI-C or locale quoting adds a dollar sign ($'...' or $"...")
#   S       what separates an option from its value: whitespace, a comma, a
#           PowerShell backtick, two backslashes, or those escapes (see the header)
#   KEY     core.hooksPath or hook.<...>; the letters are bracket pairs because
#           key names ignore case but -c does not, so nocasematch is not used here
override_denied() {
  printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"no-verify-guard: this command overrides the hook configuration of git for one run (the -c or --config-env option naming core.hooksPath or a hook.* key, or the GIT_CONFIG_* environment variables). That switches off the commit gate (.githooks/pre-commit) or the push scan, and Claude may not switch them off. Run the command without the override. To read the setting or set it for good, use `git config` (setup: scripts/README.md, Push scan setup). If the owner wants a push without the scan, they make it from their own terminal, which is not gated. If this command only mentions the override (a message or a search), reword it without the literal option."}}'
  exit 0
}

BEFORE='(^|[^[:alnum:]_-]|\\[nrtf]|\\u000[bB])'
Q="[\\\"'\$]*"
S='([[:space:],`]|\\\\|\\[nrtf]|\\u000[bB])+'
KEY='([cC][oO][rR][eE]\.[hH][oO][oO][kK][sS][pP][aA][tT][hH]|[hH][oO][oO][kK]\.)'
RE_C="${BEFORE}-c${Q}${S}${Q}${KEY}"
RE_CONFIG_ENV="${BEFORE}--config-env${Q}(=|${S})${Q}${KEY}"
if [[ "$INPUT" =~ $RE_C ]] || [[ "$INPUT" =~ $RE_CONFIG_ENV ]]; then
  override_denied
fi

# The environment names ignore case on Windows, so match them that way.
RE_ENV='GIT_CONFIG_(PARAMETERS|COUNT|KEY_[0-9]|VALUE_[0-9])'
shopt -s nocasematch
if [[ "$INPUT" =~ $RE_ENV ]]; then
  override_denied
fi

# Rule 3. Static JSON, one reason per variable. Each names its own variable and no
# other, and starts "no-verify-guard: this command sets <VARIABLE>, " (the test reads that).
ASK_NIGHTLY='{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"no-verify-guard: this command sets NIGHTLY_PUSH_WINDOW_OK, which skips the nightly push-window guard (.githooks/pre-push). Claude may set it only with the owner'\''s go for this one push, and a go to push is not a go to skip the guard. Approve only if you mean to skip the guard for this push. If this command only names the variable, put the name mid-line: a name that starts a command or a line counts as setting it."}}'
ASK_UW_STREAM='{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"no-verify-guard: this command sets UW_STREAM_PUSH_WINDOW_OK, which skips the uw-stream push-window guard (.githooks/pre-push). Claude may set it only with the owner'\''s go for this one push, and a go to push is not a go to skip the guard. Approve only if you mean to skip the guard for this push. If this command only names the variable, put the name mid-line: a name that starts a command or a line counts as setting it."}}'

# Fast exit: a payload that holds neither name never meets the patterns below.
# nocasematch (above, for rule 2) is set again so this rule does not depend on it.
shopt -s nocasematch
[[ "$INPUT" == *_PUSH_WINDOW_OK* ]] || exit 0

# The patterns are POSIX ERE for `[[ =~ ]]`, put together from pieces. Backslashes
# are literal in the single-quoted values, so `\\` is one backslash for the regex.
#   LEAD  where a command starts: right after `"command":"`, after `;`, `&` or `|`,
#         or after the JSON escape of a newline or CR (backslash + n or r)
#   SP    whitespace: a space or raw tab, or the JSON escapes of a tab, form feed
#         or vertical tab (a newline escape is not here: it starts a new command)
#   WORD  an assignment `NAME=value`; the value runs to whitespace, and may hold
#         a quote or a backslash as JSON writes them (backslash + quote, two
#         backslashes). The escape of a tab, form feed or vertical tab ends it, as
#         whitespace does.
#   PRE   what may stand between the command start and the variable: any number of
#         assignment words, `env` and `export`, each followed by whitespace
#   END   the end of a name: not a name character, or the end of the text
# The matcher is linear in the payload, whatever the shape (probed with long runs
# of assignment, env and export words, of lines that are assignments, of
# separators and of whitespace: about 15 microseconds a word on a development
# machine; a CI runner is several times slower). Only a payload that holds one of the
# names pays for it, and only for the patterns of the names it holds: sets_override
# leaves at once for a variable whose name is not in the payload, so a payload that
# sets one variable and does not name the other does not also pay for the other's
# scan (250 KB of tabs after a `;` took 8.9 s on the runner before that check).
LEAD='("command"[[:space:]]*:[[:space:]]*"|[;&|]|\\[nr])'
SP='([[:space:]]|\\[tf]|\\u000[bB])'
WORD='[[:alnum:]_]+=([^[:space:]\\]|\\["\\])*'
PRE="((${WORD}|env|export)${SP}+)*"
END='([^[:alnum:]_]|$)'

# True when the payload sets the variable named in $1: an assignment, `export NAME`
# with no value, or PowerShell `$env:NAME =` (also `${env:NAME} =`).
sets_override() {
  local re
  # Each pattern below holds the name, so a payload without it cannot match; skip the
  # scans. nocasematch (set above) folds ASCII case here as it does in the patterns.
  # In a UTF-8 locale the regexes also fold U+017F (long s) to s and U+0131 (dotless i)
  # to i, which this test and the fast exit above it (the _PUSH_WINDOW_OK check) do not.
  # No such spelling can name the real variable: bash cannot assign a non-ASCII name,
  # and Node's process.env does not see one on Windows.
  [[ "$INPUT" == *"$1"* ]] || return 1
  re="${LEAD}${SP}*${PRE}$1="
  [[ "$INPUT" =~ $re ]] && return 0
  re="${LEAD}${SP}*${PRE}export${SP}+$1${END}"
  [[ "$INPUT" =~ $re ]] && return 0
  re="[\$][{]?env:$1[}]?${SP}*="
  [[ "$INPUT" =~ $re ]]
}

if sets_override NIGHTLY_PUSH_WINDOW_OK; then
  printf '%s\n' "$ASK_NIGHTLY"
  exit 0
fi
if sets_override UW_STREAM_PUSH_WINDOW_OK; then
  printf '%s\n' "$ASK_UW_STREAM"
  exit 0
fi
exit 0
