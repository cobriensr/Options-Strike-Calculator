#!/bin/bash
# PreToolUse hook for the spec review gate: keeps Claude out of the review log
# and off the owner's waiver phrase. Design: docs/superpowers/specs/
# 2026-11-21-spec-review-gate-design.md, "Keeping Claude out of the log".
# Configured in .claude/settings.json as:
#   PreToolUse, matcher "Bash|PowerShell|CronCreate|ScheduleWakeup|RemoteTrigger|SendMessage",
#   no "if" filter, timeout 30, "onFailure": "continue"
#
# It denies (exit 0 plus a permissionDecision "deny" JSON on stdout, the way
# no-verify-guard.sh does) when
#   - a Bash or PowerShell command names the review log (spec-reviews.tsv) or its
#     folder (.claude/state, either slash, any case). The text from the
#     "tool_input" key on is scanned, so a description or a commit message that
#     names the log is denied too; commands and messages for this work say "the
#     review log". A cwd or transcript_path before that key isn't scanned.
#   - a CronCreate, ScheduleWakeup, RemoteTrigger or SendMessage input contains
#     "waive review", in any case. Each of those can put a prompt in front of the
#     UserPromptSubmit waiver hook, and a prompt that Claude wrote must not start
#     with the owner's phrase. Bash is not guarded for the phrase: that would
#     deny every grep and commit message about this feature.
# The Edit, Write and NotebookEdit tools are kept out of the folder by a
# permissions.deny rule in settings.json, which needs no script.
#
# Which check applies comes from tool_name, read only from the text before the
# "tool_input" key (Claude Code sends it first), so a body that holds a nested
# "tool_name" can't choose the branch. With no tool_name there (a payload in
# another order, or none), both checks run on the text from "tool_input" on, so
# the guard fails toward a deny for the six matched tools; a Bash command that
# holds the phrase is then denied too. With no "tool_input" key at all, the whole
# text is scanned and tool_name is read from it; with no tool_name either, the
# command is let through.
# The text is split at the key with a regex that captures from the key to the
# end (linear in the size, as in spec-review-record.sh's cut at background_tasks).
# A glob cut such as ${text#*'"tool_input"'} is quadratic when the key is absent.
#
# Why no "if" filter: Bash's `if` strips redirects before it matches
# (env-shell-guard.sh, probe 2026-10-26), so a filter would let `>> <log>`
# through. The script therefore runs on every shell command, and its first test
# after reading the input is one builtin substring check that exits 0 when
# nothing is named.
#
# It always exits 0. A deny is exit 0 plus the JSON; an exit of 2 would block the
# tool, which a broken guard must never do. It fails open ("onFailure":
# "continue", and a missing library or an unreadable payload just exits 0): a
# missing guard only makes a forgery possible, while a broken one on "block"
# would stop every shell command in every session.
#
# Bash builtins only: no python, node, git, cat or command substitution, so it
# starts no child process (see _spec-review-lib.sh for why).
#
# Known limits: a deliberate skip of the gate is possible, and the guard can't
# close every route. Each one leaves a trace in the transcript or the local
# .claude history (not published). The owner keeps the list in the main folder's
# .claude/hooks/KNOWN-WORKAROUNDS.local.md, which is not published (owner
# decision 2026-11-21).

set -uo pipefail # no -e: read returns 1 at end of input

HOOK_DIR=${BASH_SOURCE[0]//\\//} # a Windows hook path may use either slash
if [[ $HOOK_DIR == */* ]]; then HOOK_DIR=${HOOK_DIR%/*}; else HOOK_DIR=.; fi
source "$HOOK_DIR/_spec-review-lib.sh"
declare -F srl_field >/dev/null || { printf 'spec-review gate: library missing at %s\n' "$HOOK_DIR" >&2; exit 0; }

# scan TEXT: sets LOG_HIT when TEXT names the log or its folder, and PHRASE_HIT
# when it holds the waiver phrase. TEXT is lower case. In the raw JSON a Windows
# path arrives with its backslashes doubled (.claude\\state), a slash may arrive
# escaped (.claude\/state), and a payload that isn't JSON-escaped has one.
scan() {
  LOG_HIT=0
  PHRASE_HIT=0
  if [[ $1 == *'spec-reviews.tsv'* || $1 == *'.claude/state'* || $1 == *'.claude\\state'* || $1 == *'.claude\/state'* || $1 == *'.claude\state'* ]]; then
    LOG_HIT=1
  fi
  [[ $1 == *'waive review'* ]] && PHRASE_HIT=1
}

srl_read_input
LOW=${SRL_INPUT,,}

# The fast exit: nothing named anywhere, nothing to do.
scan "$LOW"
(( LOG_HIT || PHRASE_HIT )) || exit 0

# Something is named somewhere. Split at the "tool_input" key: what the tool is
# comes from the text before it, and only the text from it on is scanned. In the
# raw JSON a key inside a string value has escaped quotes, so only a real key
# matches. The head is cut from the original text, the tail from the lower-case.
TOOL=""
CUT_RE='"tool_input"(.*)'
if [[ $LOW =~ $CUT_RE ]]; then
  TAIL=${BASH_REMATCH[0]}
  SRL_INPUT=${SRL_INPUT:0:${#SRL_INPUT}-${#TAIL}}
  scan "$TAIL"
  (( LOG_HIT || PHRASE_HIT )) || exit 0
  srl_field tool_name TOOL
else
  srl_field tool_name TOOL || exit 0
fi

DENY=0
case $TOOL in
  Bash*|PowerShell*) DENY=$LOG_HIT ;;
  '') DENY=$(( LOG_HIT || PHRASE_HIT )) ;;
  *) DENY=$PHRASE_HIT ;;
esac
(( DENY )) || exit 0

printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"spec-review gate: Claude can'\''t write the review log or schedule a waiver. To skip a review, the owner types waive review <key> at the start of a prompt."}}'
exit 0
