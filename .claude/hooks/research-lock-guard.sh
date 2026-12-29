#!/bin/bash
# PreToolUse hook (Bash and PowerShell tools): a Claude session may not lock a research plan or sign with
# a key. Both are the owner's, from their own terminal, with a passphrase only they know. DENIED:
#   - the research ledger's `lock` and `init-signer` commands, after `-m research_ledger` (a dotted prefix,
#     `.cli` or `.__main__` included) or after the path `research_ledger/__main__.py` or `cli.py`;
#   - `python -c` code that names research_ledger and holds lock, init-signer or init_signer as a whole
#     word, or is followed by lock or init-signer as its first argument. The code is the quoted word after
#     `-c`. When it is not one quoted word (no quotes, a PowerShell here-string, a doubled quote, quotes
#     with more glued to them, another shell's quotes), the hook reads from `-c` to the end of the payload
#     instead. At most 16 options before `-c` are read;
#   - `ssh-keygen` with `-Y sign` or `-Ysign`, with any key. The program name may be in any case, since
#     Windows runs SSH-KEYGEN.EXE as the same file.
# Configured in .claude/settings.json with "onFailure": "continue":
#   matcher "Bash|PowerShell", NO "if" filter, so it runs on every shell command.
# It is the second guard: `lock` and `init-signer` also refuse to run when CLAUDECODE=1 is set.
# Spec: docs/superpowers/specs/research-integrity-safeguards-2026-12-22.md, "Second layer".
#
# Fails open, like no-verify-guard.sh and for its reason: under heavy load, starting Git Bash took longer
# than the 30 s timeout, and with "block" that blocked ordinary shell calls in every session. If this
# guard crashes or times out, the command runs.
#
# How: tests on the raw payload (command, description, cwd...), no parser. A payload that names neither
# research_ledger nor ssh-keygen leaves at once. Any other is normalised first: quotes and backticks go,
# the JSON escapes of line ends and tabs become spaces, an escaped backslash becomes `/`, and a run of
# whitespace becomes one space. For `python -c` a second copy keeps the quotes, to find where the code
# ends. sed and grep do the matching, not bash's own regex, which is quadratic on some shapes under Git
# Bash (no-verify-guard.sh has the figures).
#
# Accepted false positives: the hook reads the whole payload and does not parse the shell, so a commit
# message, a description or a search that holds a denied form is denied too. Reword it.
# It catches forgetting, not circumvention.
#
# "Deny" = exit 0 with a static PreToolUse permissionDecision "deny" JSON on stdout. It never exits 2, and
# silence means allow.
# Tests: .claude/hooks/tests/research-lock-guard.test.mjs

# Set before the input is read, and exported so that sed and grep read bytes too.
export LC_ALL=C

INPUT=$(cat)

# A glob, so that it matches the program name in any case without nocasematch.
KEYGEN='[sS][sS][hH]-[kK][eE][yY][gG][eE][nN]'
[[ "$INPUT" == *research_ledger* || "$INPUT" == *${KEYGEN}* ]] || exit 0

deny() {
  printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"research-lock-guard: locking a research plan and signing with the lock key are the owner'\''s, from their own terminal, and a Claude session may not run them. This command invokes the ledger'\''s lock or init-signer command, or the signing mode of ssh-keygen. Give the owner the command to run. If this command only mentions one of them (a message or a search), reword it."}}'
  exit 0
}

# In this order. A backslash before a line end continues a bash line, so it goes with the line end. A quote
# escaped inside another shell's quotes (three backslashes and a quote) goes next. Then each escaped
# backslash becomes `/` before the other escapes are read, so that the `\r` of a Windows path such as
# `ml\research_ledger` is not taken for a CR.
TEXT=$(printf '%s' "$INPUT" | sed -E \
  -e 's#\\\\(\\r)?\\n# #g' \
  -e 's#\\\\\\"##g' \
  -e 's#\\\\#/#g' \
  -e 's#\\"##g' \
  -e 's#\\[nrtf]# #g' \
  -e "s#[\"'\`]##g" \
  -e 's#[[:space:]]+# #g')

# POSIX ERE. NOT_WORD is a character that is no part of a command's name, so `verify-lock`, `verify_lock`
# and `locked` are not the word `lock`.
NOT_WORD='[^[:alnum:]_-]'
END="(${NOT_WORD}|\$)"
SUBCOMMAND='(lock|init-signer)'
BY_MODULE="-[A-Za-z]*m ?([A-Za-z0-9_]+\.)*research_ledger(\.(cli|__main__))? ${SUBCOMMAND}${END}"
BY_PATH="research_ledger/+(__main__|cli)\.py ${SUBCOMMAND}${END}"
SIGNING="${KEYGEN}.*${NOT_WORD}-Y ?sign${END}"
printf '%s\n' "$TEXT" | grep -qE -e "$BY_MODULE" -e "$BY_PATH" -e "$SIGNING" && deny

# A quote as the payload writes it: backslash and quote, or a single quote.
QUOTE="(\\\\\"|')"
# `python` or `py`, then options (each with at most one value), then `-c`. The path, an option and `-c`
# may be quoted, and `-c` may share its quotes with the code. A `;`, `&` or `|` ends the command, so the
# `-c` of a later `grep -c` is not python's. At most 16 options are read: `grep -o` below needs the bound.
PYTHON_C="(python[0-9.]*(\.exe)?|(^|[^[:alnum:]_.-])py(\.exe)?)${QUOTE}?( ${QUOTE}?-[^ ;&|]+( [^- ;&|][^ ;&|]*)?){0,16} (-[A-Za-z]*c|${QUOTE}-[A-Za-z]*c(${QUOTE}| ))"
printf '%s\n' "$TEXT" | grep -qE -e "${PYTHON_C}.*research_ledger" || exit 0

# The second copy keeps the quotes. A quote escaped inside python's code would end the code early, so those
# go first: PowerShell's backtick and quote, then the three backslashes and quote.
QUOTED=$(printf '%s' "$INPUT" | sed -E \
  -e 's#\\\\(\\r)?\\n# #g' \
  -e 's#`\\"##g' \
  -e 's#\\\\\\"##g' \
  -e 's#\\\\#/#g' \
  -e 's#\\[nrtf]# #g' \
  -e 's#`##g' \
  -e 's#[[:space:]]+# #g')

# One quoted word of code.
CODE="(\\\\\"[^\"]*\"|'[^']*')"
# The subcommand as an argument after the code, where `main()` reads it. It is the CLI's first argument.
ARGUMENT="( +${QUOTE}?${SUBCOMMAND}${END})?"
# What shows that the word goes on after its closing quote.
GLUED="([^ ;&|<>)}\"'\\\\]|${QUOTE}[^ ;&|<>)}\"])"
# Code that is not one quoted word: all of the rest. A doubled quote (PowerShell's quote inside a string)
# counts, whatever follows it. It starts at no space or comma: those part `-c` from its code, the comma in
# a PowerShell argument list, and `grep -o` would take the longer match.
OTHER="([^ ,'\\\\]|'[^']*''|\\\\\"[^\"]*\"\\\\\"|${CODE}${GLUED}).*"
# Each piece of code is a line, so the name and the word must be in the same one. `grep -o` tries the
# pattern again from every interpreter name, so each try has to be short. Hence the bound on options
# (without it, 256 KB of `python -x` took 9 s), and one pattern: grep searches for a second `-e` to the end
# of the line after every match (8000 calls of `python -c` took 8 s instead of 0.03 s).
printf '%s\n' "$QUOTED" |
  grep -oE -e "${PYTHON_C}[ ,]*(${CODE}${ARGUMENT}|${OTHER})" |
  grep -E -e research_ledger |
  grep -qE -e "(^|${NOT_WORD})(lock|init-signer|init_signer)${END}" && deny
exit 0
