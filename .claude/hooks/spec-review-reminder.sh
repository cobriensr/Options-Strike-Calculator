#!/bin/bash
# PostToolUse hook: after a Write to a spec or plan doc, reminds Claude to run
# the adversarial spec-reviewer agent before the owner reads the doc.
# Configured in .claude/settings.json as:
#   matcher "Write" -> "if": "Write(//**/docs/superpowers/**)", timeout 30
# The script narrows that to *.md under specs/ or plans/, in any case of the path.
# The reminder reaches Claude as PostToolUse additionalContext JSON.
#
# It also records the Write: one `write` line in the review log,
# <.claude>/state/spec-reviews.tsv, which the spec review gate reads to see
# which docs a session wrote and whether a spec-reviewer run followed
# (_spec-review-lib.sh holds the log format and the parsing; the design is
# docs/superpowers/specs/2026-11-21-spec-review-gate-design.md). The line is
# written after the reminder prints, so a failed append can't lose the reminder.
# Only a Write inside $CLAUDE_PROJECT_DIR is recorded. Claude's own Bash tool
# doesn't set that variable, so an accidental run by hand records nothing. A
# deliberate run can still write lines; see the known limits in
# spec-review-guard.sh's header (the owner's local notes).
#
# Edit is not hooked: fixes made after a review are Edits and need no new one.
# A full rewrite with Write fires again; the message says when to ignore it.
# Rule: CLAUDE.md, "Plan First", adversarial review.
#
# Bash builtins only: no python, git, cat or command substitution, so it
# starts no child process. Why: on a busy box (46 bash and 90 node
# processes running) the version built on _hook-lib.sh's python helpers
# once took 20.6 s under the harness against 1.6 s by hand, and at a 5 s
# timeout it missed most Writes. The path is pulled from the raw JSON with a regex;
# a \uXXXX escape in it would print as-is, which only affects the message.
# The recorder keeps to the same rule, and the library it sources does too.

set -uo pipefail # no -e: read returns 1 at end of input

HOOK_DIR=${BASH_SOURCE[0]//\\//} # a Windows hook path may use either slash
if [[ $HOOK_DIR == */* ]]; then HOOK_DIR=${HOOK_DIR%/*}; else HOOK_DIR=.; fi
source "$HOOK_DIR/_spec-review-lib.sh"
# Every hook of the gate fails open when the library isn't beside it: say so on
# stderr, since the reminder can't run without it, and exit 0.
declare -F srl_field >/dev/null || { printf 'spec-review gate: library missing at %s\n' "$HOOK_DIR" >&2; exit 0; }

srl_read_input

# tool_input.file_path. A key inside the written content can't match: there
# its quotes arrive escaped (\"file_path\").
srl_field file_path FILE_PATH || exit 0
FILE_PATH=${FILE_PATH//\\\\//} # a JSON-escaped Windows "\" -> "/"
FILE_PATH=${FILE_PATH//\\//}
[ -z "$FILE_PATH" ] && exit 0

# The test runs on the lower-cased path, as every other part of the gate reads a doc path
# (the recorders lower-case before they key, the pre-commit listing is :(icase)), so a Write of
# specs/X.MD is a doc here too. The message and the log line keep the path as written.
LOW_PATH=${FILE_PATH,,}
case "$LOW_PATH" in
  */docs/superpowers/specs/*.md) KIND=spec ;;
  */docs/superpowers/plans/*.md) KIND=plan ;;
  *) exit 0 ;;
esac

if [ "$KIND" = plan ]; then
  BRIEF="the plan's path and the path of the spec it implements"
else
  BRIEF="the spec's path"
fi

MSG="You wrote the $KIND $FILE_PATH. Before the owner reads it, dispatch the spec-reviewer agent (model opus) with only $BRIEF, not your own reasoning, then settle its findings as CLAUDE.md \"Plan First\" says. If this $KIND already had its review in this session and this Write didn't change the design, no new review is needed. A subagent without the Agent tool: say in your report that this $KIND still needs its review."

# JSON string escaping: the message holds no control characters.
MSG=${MSG//\\/\\\\}
MSG=${MSG//\"/\\\"}
printf '{"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "%s"}}\n' "$MSG"

# Record the Write. A subagent's Write carries the parent's session_id (plus
# agent_id), so it is recorded against the session that dispatched it. A
# session_id key inside the written content can't match, as with file_path.
[[ -n ${CLAUDE_PROJECT_DIR:-} ]] || exit 0
srl_field session_id SESSION || exit 0
[[ -n $SESSION ]] || exit 0
srl_norm "$FILE_PATH" NPATH
srl_norm "$CLAUDE_PROJECT_DIR" NDIR
NDIR=${NDIR%/}
[[ -n $NDIR && $NPATH == "$NDIR"/* ]] || exit 0
srl_keys "$NPATH" KEYS
[[ ${#KEYS[@]} -gt 0 ]] || exit 0
srl_append write "$SESSION" - "${KEYS[0]}" "$FILE_PATH"
exit 0
