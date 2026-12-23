#!/bin/bash
# PreToolUse hook (Bash and PowerShell tools): a shell command that pipes a git
# or gate step and then chains on with `&&` is DENIED.
# Register it in .claude/settings.json (hooks.PreToolUse) with "onFailure":
# "continue", the same shape as the no-verify-guard.sh entry:
#   matcher "Bash|PowerShell", NO "if" filter, so it runs on every shell command,
#   command "$CLAUDE_PROJECT_DIR"/.claude/hooks/pipe-exit-guard.sh, timeout 30.
# Fails open, for the reason no-verify-guard.sh gives (owner, 2026-10-29):
# under heavy load, starting Git Bash took longer than the 30 s timeout, and
# with "block" that blocked ordinary shell calls in every session. If the
# guard crashes or times out, the command runs. The guard catches the habit;
# it is not a safety net, and the matcher is a proxy (it reads command text
# only).
#
# Why: a pipe hides the exit code of the step before it, so
# `npm run review | tail -3 && git commit ...` commits after a failed review.
# It once cost a commit (`git rebase --continue | tail -2 && git add
# && git commit`) and the rule in agents/implementer.md was broken again
# anyway.
# Deny, not ask (owner, 2026-11-07, weekly review; same as no-verify-guard.sh):
# auto mode may settle an "ask" without showing a prompt.
#
# How: one bash glob test on the raw payload for a `|` and, after it, a `&&`.
# A command the matcher can flag holds both in that order, so any other
# command (nearly all of them) exits here without starting Node, which costs
# about 90 ms when the machine is quiet and several hundred under load. The
# glob is looser than the matcher (`||`, a `|` inside quotes), so a command
# that passes it goes to pipe-exit-guard.mjs on stdin, never argv, and the
# matcher there (pipeHidesExitCode, the one the weekly review counts with)
# decides. The .mjs prints the deny JSON itself; this script always exits 0.
# The folder comes from $0, so it works from any cwd.
#
# "Deny" = exit 0 with a PreToolUse permissionDecision JSON on stdout.

INPUT=$(cat)
[[ "$INPUT" == *'|'*'&&'* ]] || exit 0

printf '%s' "$INPUT" | node "$(dirname "$0")/pipe-exit-guard.mjs"
exit 0
