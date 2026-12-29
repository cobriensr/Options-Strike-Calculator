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
#       before the option: the start of the text; any character that is not an
#         ASCII letter, digit, underscore or hyphen (a space, a quote, `;`, `(`,
#         and, because the hook reads bytes and lists its character sets in ASCII
#         (see LC_ALL below), any multibyte character: a no-break space, but also
#         a letter such as é or the Kelvin sign); or one of the
#         escapes above, so the option may start a line, after a backslash-newline, a
#         CRLF or a PowerShell backtick-newline, and PowerShell's form feed and
#         vertical tab (both count as whitespace there) work as separators.
#       between the option and the key: one or more of a space (or a raw tab,
#         newline, CR, form feed or vertical tab, which JSON never leaves raw), a
#         comma (a PowerShell or Node argument list), a backtick (PowerShell
#         line continuation), two backslashes (a bash backslash-newline as JSON
#         writes it), the escapes above, and the Unicode whitespace that PowerShell
#         splits arguments on (owner decision 2026-12-27; list and probe at UNI_SP
#         below); quotes may sit round the key (backslash + quote, ', and the
#         dollar sign of $'...' or $"...").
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
# such a key but not git's (`node -c hook.js`, `grep -c hook.x`), a
# commit message or a description that holds the option text, and a Bash command
# that holds one of the Unicode spaces between the option and the key (Bash does not
# split there, PowerShell does, and the hook reads the text of either).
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
# upper-case name; rule 2 matches GIT_CONFIG_* the same way). They do it with
# bracket pairs, `[nN]` for n (see `spell` below), not with `shopt -s nocasematch`:
# the hook never turns that option on. Under it bash compiles every regex with
# REG_ICASE, and glibc's search is then quadratic on rule 3's LEAD and SP pieces
# over a long run of tab escapes (ubuntu:26.04 container: a payload that names one
# variable and sets the other after 256K tab escapes took 1.0 s, against 0.13 s for
# the same bytes in spaces). A figure from the CI runner, 8.9 s for 250 KB of tab
# escapes, is another shape and an older hook: `echo hi;<tabs>VAR=1`, measured before
# the skip check below (fa790c230) existed, where the other variable's patterns did
# the scan. It does not compare with the container numbers.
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
# "Whitespace" in these forms includes the Unicode spaces that PowerShell takes as
# whitespace (UNI_SP below): `$env:VAR<U+2003>= 1` sets the variable there.
# Stays silent: a command that only NAMES the variable, such as a grep, a cat of a
# file, or a `git commit -m "..."` whose text holds it mid-line or opens with it
# (`-m "VAR=1 skips ..."`). A payload that holds no `_PUSH_WINDOW_OK` at all
# leaves the hook right there, before any pattern runs, and a variable's patterns
# run only on a payload that holds that variable's name.
# Accepted false prompts, like rule 1's: the hook reads the whole payload and does
# not parse the shell, so a multi-line message with a line that starts with the
# assignment (a heredoc commit body) asks, and so does a message or a description
# with `;`, `&` or `|` right before the assignment, and a Bash command that holds one
# of the Unicode spaces where the patterns take whitespace (Bash does not split
# there, PowerShell does).
#
# Known limits: a deliberate skip of a rule is possible, and the guard can't
# close every route; it catches forgetting, not circumvention. The owner keeps
# the list of known gaps in the main folder's
# .claude/hooks/KNOWN-WORKAROUNDS.local.md, which is not published (owner
# decision 2026-12-23).
#
# "Deny" = exit 0 with a static PreToolUse permissionDecision "deny" JSON on stdout;
# "Ask" = the same with "ask".

# The C locale, for the whole hook, set before the input is read. A bash regex test (`[[ =~ ]]`) hands the
# pattern and the text to the C library, which reads them in the locale bash has at that moment, and bash takes
# that from this assignment (it needs no `export`: nothing the hook starts reads a locale). glibc's regex search
# is slow at every start position in a UTF-8 locale: on the 1 MB `-c` case of rule 2 (a long run of spaces and
# backslashes after `-c`) it took 59 s in an ubuntu:26.04 container (bash 5.3.9, glibc 2.43) under C.UTF-8 and
# 0.14 s under C, and the hook's timeout is 30 s, after which Claude Code lets the command through. With the
# locale pinned, the hook gives the same answers at the same speed whatever its caller exports (a mintty
# terminal often exports a UTF-8 LANG).
# The C locale alone does not make every C library read a byte the same way, so the patterns do not use the
# POSIX classes ([[:space:]], [[:alnum:]], [[:alpha:]]): they list their characters in ASCII (ASP and ALN
# below). Under Git Bash, msys-2.0.dll's regex functions read the classes as Latin-1 even in the C locale:
# [[:space:]] took the byte a0 and [[:alnum:]] took aa, b5, ba, c0 to d6, d8 to f6 and f8 to ff, where glibc
# (ubuntu:24.04 and 26.04) took none of them (probed 2026-12-28, Git Bash 5.3.15). So an assignment's value
# ended at the a0 inside à (c3 a0), Р (d0 a0) or † (e2 80 a0), and `A=àb VAR=1 git push` was silent under Git
# Bash and asked on Linux. With the lists, the patterns read bytes alike everywhere: a byte at or above 0x80 is
# neither a word character nor whitespace, unless it is part of one of the Unicode spaces of UNI_SP below. So a
# character outside ASCII counts as non-word characters, not as a letter: `é-c core.hooksPath` is denied. That
# is a false positive on a word that ends in a non-ASCII letter and is followed by `-c` and a key; it is
# accepted like rule 2's other false positives.
LC_ALL=C
ASP=$' \t\n\v\f\r'                                              # whitespace: space, tab, newline, VT, FF, CR
ALN=0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz # letters and digits
LETTERS=ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz

INPUT=$(cat)

# Rule 1.
if [[ "$INPUT" == *--no-verify* ]]; then
  printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"no-verify-guard: --no-verify skips the commit gate (.githooks/pre-commit), and Claude may not skip it. Run `npm run review`, then commit normally. If the owner wants an unreviewed commit, they make it from their own terminal, which is not gated. If this command only mentions the flag (a message or a search), reword it without the literal flag."}}'
  exit 0
fi

# spell NAME TEXT sets the variable NAME to TEXT with every ASCII letter written as a bracket pair, so
# `GIT_` becomes `[gG][iI][tT]_`, and a pattern built from it ignores case on its own. TEXT may hold other
# characters and regex syntax (`(`, `|`, `[0-9]`, `\.`), which pass through, but no escape or class that
# holds a letter (`\n`, `[[:alpha:]]`): those would be spelled too. It also builds the glob of the fast
# exit below, where `[nN]` is a glob bracket. NAME is not one of spell's own locals (text, out, c, i).
# The letters are the ASCII list, for the reason above LC_ALL (bash's own glob took no byte above 0x7f as
# [[:alpha:]] in the probe, but the list leaves nothing to the library).
spell() {
  local text=$2 out='' c i
  for ((i = 0; i < ${#text}; i++)); do
    c=${text:i:1}
    if [[ $c == ["$LETTERS"] ]]; then out+="[${c,,}${c^^}]"; else out+=$c; fi
  done
  printf -v "$1" '%s' "$out"
}

# Rule 2. The patterns are POSIX ERE for `[[ =~ ]]`, put together from pieces:
#   BEFORE  the option starts a word: the start of the text, a character that is
#           not part of a word, or the JSON escape of a newline, tab, CR, form
#           feed or vertical tab (backslash + n, t, r or f, or backslash + u000b
#           in either hex case: the letter alone would look like the end of a
#           word, and a word that ends in -c is not the option)
#   Q       quotes around a word: a double quote is backslash + quote in JSON,
#           and ANSI-C or locale quoting adds a dollar sign ($'...' or $"...")
#   S       what separates an option from its value: whitespace, a comma, a
#           PowerShell backtick, two backslashes, those escapes (see the header), or
#           one of the Unicode spaces of UNI_SP
#   KEY     core.hooksPath or hook.<...>; key names ignore case but -c does not, so
#           KEY spells its letters as bracket pairs and the pattern as a whole is
#           left case-sensitive
override_denied() {
  printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"no-verify-guard: this command overrides the hook configuration of git for one run (the -c or --config-env option naming core.hooksPath or a hook.* key, or the GIT_CONFIG_* environment variables). That switches off the commit gate (.githooks/pre-commit) or the push scan, and Claude may not switch them off. Run the command without the override. To read the setting or set it for good, use `git config` (setup: scripts/README.md, Push scan setup). If the owner wants a push without the scan, they make it from their own terminal, which is not gated. If this command only mentions the override (a message or a search), reword it without the literal option."}}'
  exit 0
}

# UNI_SP: the UTF-8 bytes of the Unicode whitespace that Windows PowerShell 5.1 splits
# arguments on (owner decision 2026-12-27: `git -c<U+2003>core.hooksPath=/x push` passes
# the override there, and `$env:VAR<U+2003>= 1` sets the variable). Probed on 2026-12-27
# with git 2.55 and an environment read-back, for `-c<char>key`, `--config-env<char>key`,
# `$env:NAME<char>= 7`, `${env:NAME}<char>= 7` and `;<char>$env:NAME= 7`: all five agreed
# on each of these 19 characters and on none of U+180E, U+200B and U+FEFF, which are not
# whitespace there (PowerShell 7 was not installed to probe). JSON leaves all of them raw.
# The patterns' own whitespace set (ASP) is ASCII, so the sequences are written as bytes:
# `$'\xHH'` gives a byte whatever the locale. A UTF-8 reader's [[:space:]] took only some
# of them (U+2003 and U+3000, not U+00A0), which is why the list is explicit and not left to
# the caller's locale. The bytes after a shared prefix sit in a bracket set
# that names each byte (no ranges, so it reads the same under glibc and under Git Bash's
# regex library).
# Under Git Bash, the regex library slows down as a pattern grows, and it is quadratic on
# a match that ends a long run of whitespace after `export` (`export`, 8 KB of spaces and
# the name took about 15 s before this change; the hook's timeout is 30 s; the figures are
# below).
# With the sequences written as 19 alternatives in every pattern, the same payloads took
# about twice as long; with the bracket sets, 1.2 to 1.5 times as long. So a payload
# without any of the four lead bytes below (0xc2, 0xe1, 0xe2, 0xe3: every sequence starts
# with one, so a payload with none cannot hold one) gets the patterns exactly as they were
# before: UNI_ALT is empty for it. Only a payload with a lead byte pays for the longer
# patterns. The test is four literal-byte globs, like rule 1's: a literal glob is exact (it
# matches that byte and no other) and costs next to nothing. The gate earns its place by
# what it avoids: with the Unicode alternatives forced on for ASCII payloads, a reviewer
# measured 1.32 to 1.39 times the run time under Git Bash 5.3.15.
UNI_SP=$'\xc2[\x85\xa0]'                                                 # U+0085 next line, U+00A0 no-break space
UNI_SP+=$'|\xe1\x9a\x80'                                                 # U+1680 ogham space mark
UNI_SP+=$'|\xe2\x80[\x80\x81\x82\x83\x84\x85\x86\x87\x88\x89\x8a\xa8\xa9\xaf]' # U+2000 to U+200A, U+2028, U+2029, U+202F
UNI_SP+=$'|\xe2\x81\x9f'                                                 # U+205F medium mathematical space
UNI_SP+=$'|\xe3\x80\x80'                                                 # U+3000 ideographic space
UNI_ALT=''
if [[ "$INPUT" == *$'\xc2'* || "$INPUT" == *$'\xe1'* || "$INPUT" == *$'\xe2'* || "$INPUT" == *$'\xe3'* ]]; then
  UNI_ALT="|${UNI_SP}"
fi

BEFORE='(^|[^'"${ALN}"'_-]|\\[nrtf]|\\u000[bB])'
Q="[\\\"'\$]*"
S='(['"${ASP}"',`]|\\\\|\\[nrtf]|\\u000[bB]'"${UNI_ALT}"')+'
spell KEY '(core\.hooksPath|hook\.)'
RE_C="${BEFORE}-c${Q}${S}${Q}${KEY}"
RE_CONFIG_ENV="${BEFORE}--config-env${Q}(=|${S})${Q}${KEY}"
if [[ "$INPUT" =~ $RE_C ]] || [[ "$INPUT" =~ $RE_CONFIG_ENV ]]; then
  override_denied
fi

# The environment names ignore case on Windows, so spell them that way.
spell RE_ENV 'GIT_CONFIG_(PARAMETERS|COUNT|KEY_[0-9]|VALUE_[0-9])'
if [[ "$INPUT" =~ $RE_ENV ]]; then
  override_denied
fi

# Rule 3. Static JSON, one reason per variable. Each names its own variable and no
# other, and starts "no-verify-guard: this command sets <VARIABLE>, " (the test reads that).
ASK_NIGHTLY='{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"no-verify-guard: this command sets NIGHTLY_PUSH_WINDOW_OK, which skips the nightly push-window guard (.githooks/pre-push). Claude may set it only with the owner'\''s go for this one push, and a go to push is not a go to skip the guard. Approve only if you mean to skip the guard for this push. If this command only names the variable, put the name mid-line: a name that starts a command or a line counts as setting it."}}'
ASK_UW_STREAM='{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"no-verify-guard: this command sets UW_STREAM_PUSH_WINDOW_OK, which skips the uw-stream push-window guard (.githooks/pre-push). Claude may set it only with the owner'\''s go for this one push, and a go to push is not a go to skip the guard. Approve only if you mean to skip the guard for this push. If this command only names the variable, put the name mid-line: a name that starts a command or a line counts as setting it."}}'

# Fast exit: a payload that holds neither name never meets the patterns below. The glob
# is spelled like the patterns, so it ignores case without nocasematch.
spell PUSH_OK '_PUSH_WINDOW_OK'
[[ "$INPUT" == *${PUSH_OK}* ]] || exit 0

# The patterns are POSIX ERE for `[[ =~ ]]`, put together from pieces. Backslashes
# are literal in the single-quoted values, so `\\` is one backslash for the regex.
# Every letter in LEAD, SP and PRE is spelled as a bracket pair (`spell`, and by hand
# for the JSON escape letters), so the patterns match exactly what they matched under
# nocasematch: the `command` key and the escape letters too. JSON writes those in
# lower case, but a path such as C:\Nightly puts backslash + N in a command, and the
# tests pin both.
#   LEAD  where a command starts: right after `"command":"`, after `;`, `&` or `|`,
#         or after the JSON escape of a newline or CR (backslash + n or r)
#   SP    whitespace: a space or raw tab, the JSON escapes of a tab, form feed
#         or vertical tab (a newline escape is not here: it starts a new command),
#         or one of the Unicode spaces of UNI_SP
#   WORD  an assignment `NAME=value`; the value runs to whitespace, and may hold
#         a quote or a backslash as JSON writes them (backslash + quote, two
#         backslashes). The escape of a tab, form feed or vertical tab ends it, as
#         whitespace does.
#   PRE   what may stand between the command start and the variable: any number of
#         assignment words, `env` and `export`, each followed by whitespace
#   END   the end of a name: not a name character, or the end of the text
# The matcher is linear in the payload on glibc, whatever the shape. Measured in an
# ubuntu:26.04 container (bash 5.3.9, glibc 2.43, one CPU), under the C locale: a
# payload that names one variable and sets the other after 256K tab escapes (512 KB)
# takes 0.12 s, as long as the same bytes in spaces take (0.13 s), and the same bytes
# as 170K U+2003 take 0.1 s; 128K tab escapes take 0.07 s under C.UTF-8 too, and 1.5 MB
# of `-c` junk 0.14 s under either. Under Git Bash on a development machine the 512 KB
# payloads take 2.4 s, tabs, spaces or U+2003 (3 s on a busy one). One shape is not
# linear under Git Bash's library, and was not before the Unicode spaces were added: the
# word `export`, a long run of whitespace, and then the name of the variable. This comment
# holds the one set of figures for it; the tests point here. Under Git Bash on Windows, for
# the hook at 035010b31 (before the Unicode spaces), 1, 2, 4 and 8 KB of spaces took 0.3,
# 0.9, 3.6 and 15.2 s, and on a busier machine 12 KB passed the hook's 30 s timeout; tab
# escapes took 2 s at 4 KB and 31 s at 16 KB. glibc is linear: about 0.1 to 0.3 s for
# 512 KB of it. A payload with no non-ASCII byte gets the patterns it had before, so
# this change made no payload of that kind slower: the old and the new hook took the same
# time on the same bytes of spaces and of tab escapes. A run of U+2003 there is new work:
# the hook before this change did not see U+2003 as whitespace and answered 128 KB of it in
# 0.3 s, and now it pays the same quadratic: about three times as much per character as a
# space costs, and less per byte (8 KB of U+2003 took 6.6 s, 12 KB 13 s, and 16 KB 20 to
# 25 s).
# Probed with long runs of assignment, env and export words, of lines that are
# assignments, of separators and of whitespace. Only a payload that holds one of the
# names pays for it, and only for the patterns of the names it holds: sets_override
# leaves at once for a variable whose name is not in the payload, so a payload that
# sets one variable and does not name the other does not also pay for the other's
# scan.
spell COMMAND command
spell ENV env
spell EXPORT export
LEAD='("'"${COMMAND}"'"['"${ASP}"']*:['"${ASP}"']*"|[;&|]|\\[nNrR])'
SP='(['"${ASP}"']|\\[tTfF]|\\[uU]000[bB]'"${UNI_ALT}"')'
WORD='['"${ALN}"'_]+=([^'"${ASP}"'\\]|\\["\\])*'
PRE="((${WORD}|${ENV}|${EXPORT})${SP}+)*"
END='([^'"${ALN}"'_]|$)'

# True when the payload sets the variable named in $1: an assignment, `export NAME`
# with no value, or PowerShell `$env:NAME =` (also `${env:NAME} =`).
sets_override() {
  local re name
  spell name "$1"
  # Each pattern below holds the name, so a payload without it cannot match; skip the
  # scans. The unquoted ${name} is a glob on purpose: it holds the bracket pairs.
  [[ "$INPUT" == *${name}* ]] || return 1
  re="${LEAD}${SP}*${PRE}${name}="
  [[ "$INPUT" =~ $re ]] && return 0
  re="${LEAD}${SP}*${PRE}${EXPORT}${SP}+${name}${END}"
  [[ "$INPUT" =~ $re ]] && return 0
  re="[\$][{]?${ENV}:${name}[}]?${SP}*="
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
