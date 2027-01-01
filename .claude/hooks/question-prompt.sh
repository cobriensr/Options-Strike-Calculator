#!/bin/bash
# Stop hook: a turn that ends with a question for the owner in plain text is blocked, so that the session asks
# it with AskUserQuestion. A question in text scrolls away among a dozen sessions; a prompt stays until it is
# answered. Design: docs/superpowers/specs/2026-12-31-question-prompt-check-design.md.
# Tests: .claude/hooks/tests/question-prompt.test.mjs.
# Configured in .claude/settings.json as: Stop, no matcher, timeout 30, no "onFailure", so a crash or a timeout
# lets the turn end.
#
# This file is the quick test only. It runs at every turn end of every session, so it starts no process to
# decide: bash reads the payload and exits unless it holds a "?", "wait", "on hold for", "need your" or
# "needs your", in any case. The test is looser than the rule (it sees the whole payload, not only the last
# message), so a payload that passes goes to question-prompt.mjs on stdin, never argv, and the .mjs decides
# and prints the block. Always exits 0: a Stop hook's exit 2 would block the turn with stderr as the reason.

IFS= read -r -N 1000000000 INPUT || true # read returns 1 at end of input
shopt -s nocasematch
[[ $INPUT == *'?'* || $INPUT == *wait* || $INPUT == *'on hold for'* ||
  $INPUT == *'need your'* || $INPUT == *'needs your'* ]] || exit 0

DIR=${BASH_SOURCE[0]//\\//} # a Windows hook path may use either slash
if [[ $DIR == */* ]]; then DIR=${DIR%/*}; else DIR=.; fi
printf '%s' "$INPUT" | node "$DIR/question-prompt.mjs"
exit 0
