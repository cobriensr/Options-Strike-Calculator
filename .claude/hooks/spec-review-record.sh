#!/bin/bash
# Records spec-reviewer runs in the review log, <.claude>/state/spec-reviews.tsv,
# for the spec review gate (the Stop gate and the pre-commit check read it).
# Design: docs/superpowers/specs/2026-11-21-spec-review-gate-design.md,
# "Recording". One script for three events, switched on hook_event_name.
# Configured in .claude/settings.json as:
#   PostToolUse, matcher "Agent"            -> `start`, timeout 30
#   SubagentStop, matcher "^spec-reviewer$" -> `done`, timeout 30
#   TeammateIdle, no matcher                -> `done` of a named reviewer, timeout 30
#
# start: an Agent call whose subagent_type is spec-reviewer. One line per doc the
#   brief names: session, agent id (tool_response.agentId), key. The brief is the
#   first "prompt" string, which is tool_input.prompt; nothing else is scanned,
#   since a foreground call's tool_response.content holds the reviewer's report,
#   which can cite other docs. A plan's brief names the plan and its spec, so
#   when it names any plans/ key only the plans/ keys are recorded: a plan
#   review is not a review of its spec. No agentId or no key: no line.
# done: the SubagentStop of that agent: session and agent id, no key. Whether a
#   done counts depends on the start with the same agent id, and the two pair in
#   either order (a foreground reviewer writes its done first). The script checks
#   agent_type itself as well as the matcher.
#   agent_id and agent_type are read only from the payload text before the first
#   "background_tasks" key, since that array's entries describe other agents. Per
#   the 2026-11-21 probe (Claude Code 2.1.330) the top-level agent_id and
#   agent_type come before background_tasks. Should that order change, the text
#   before the key lacks agent_id or agent_type while the whole payload has it:
#   the script then names the moved key(s) on stderr, records no done and exits
#   0, rather than take an entry's value (a finished review then looks
#   unfinished until the Stop gate's 45 minutes pass, so the message is the
#   trace to look for).
#   The cut is a regex that captures from the key to the end of the text, which
#   is linear in its size. Cutting with ${text%%'"background_tasks"'*} is
#   quadratic: with a large last_assistant_message as the bulk of the payload
#   (box under heavy load, 2026-11-22) 100 KB of message took 0.64 s, 330 KB
#   4.3 s and 600 KB 12.9 s, and 1 MB ran past the 30 s hook timeout, which
#   drops the done silently. The regex cut took 0.6 s, 1.1 s, 1.6 s and 2.6 s
#   for 100 KB, 330 KB, 600 KB and 1 MB, nearly all of it bash reading stdin.
#   Those were measured with the byte-at-a-time stdin read srl_read_input then
#   had; it now reads in one block, so the regex cut costs far less today.
#   A real done carries the session_id, and the log keeps it. Only a payload
#   with no session_id gets "-" in that field: the done is still recorded,
#   since readers pair by agent id and a dropped done would leave the review
#   looking unfinished.
# done, a named reviewer: per the 2026-11-22 probe (Claude Code 2.1.330) an Agent
#   call with a `name` runs as an agent-team teammate. Its start is recorded as
#   above, but its SubagentStop carries agent_type = the teammate's name, so the
#   ^spec-reviewer$ matcher misses it (and the type check above would refuse it).
#   Its TeammateIdle carries the same agent_id as the start. On that event the
#   script looks the id up in the log: a `start` with it in the agent field (field
#   4, any session) and no `done` with it there get one done, with this payload's
#   session_id ("-" if none), the agent id, key "-" and path "-". Anything else
#   appends nothing, and so does a payload with no agent_id. The lookup stands in
#   for the type check, since only spec-reviewer dispatches ever get a start; the
#   "no done yet" half keeps a re-messaged reviewer, which goes idle after every
#   turn, from adding a second line. agent_id is read from the whole payload: it
#   is top-level there, and this payload has no nested arrays.
#   The log is read on every teammate idle in every session and only grows, so
#   the lookup is linear in its size: one srl_read_log into a variable (a block
#   read, `read -N`; the lib says why not `read -d ''`) and two regex matches.
#   The id is quoted in the pattern, so it matches as text. The patterns need no
#   newline after a line, so a log without its final newline, or with CRLF line
#   ends, is read the same. Cutting the log once per line, ${log#*...} in a
#   loop, is quadratic: the test's 5,000-line log (568 KB) took 23.8 s that way
#   against 0.3 s for the whole hook as written (2026-11-24). A glob `*...*`
#   match over the whole log would also match across lines and fields.
#   The Stop gate's "running" test looks for {"id":"<agent id>","type":"subagent",
#   "status":"running"; it won't see a running teammate, whose background_tasks
#   entry has a task id and "type":"teammate". A teammate reviewer therefore falls
#   back to the 45-minute window until its done lands.
#
# Always exits 0. On SubagentStop and TeammateIdle an exit code of 2 keeps the
# subagent or teammate working and feeds it stderr, so a broken recorder must
# never hold a reviewer open; a missing library or state folder, a failed append
# and a malformed payload each say so on stderr (or nothing, for a payload that
# isn't ours) and exit 0.
# It records only when CLAUDE_PROJECT_DIR is set, as the Write recorder in
# spec-review-reminder.sh does: hooks always have it and Claude's own Bash
# tool doesn't, so an accidental run by hand records nothing. A deliberate run
# can still write lines; see the known limits in spec-review-guard.sh's header
# (the owner's local notes).
#
# Bash builtins only: no python, node, git, cat or command substitution, so it
# starts no child process (see _spec-review-lib.sh for why).

set -uo pipefail # no -e: read returns 1 at end of input

HOOK_DIR=${BASH_SOURCE[0]//\\//} # a Windows hook path may use either slash
if [[ $HOOK_DIR == */* ]]; then HOOK_DIR=${HOOK_DIR%/*}; else HOOK_DIR=.; fi
source "$HOOK_DIR/_spec-review-lib.sh"
declare -F srl_field >/dev/null || { printf 'spec-review gate: library missing at %s\n' "$HOOK_DIR" >&2; exit 0; }

[[ -n ${CLAUDE_PROJECT_DIR:-} ]] || exit 0

srl_read_input

EVENT=""
SESSION=""
AGENT=""
srl_field hook_event_name EVENT || exit 0
srl_field session_id SESSION # empty stays "-" in the log

case $EVENT in
  PostToolUse)
    REVIEWER_RE='"subagent_type"[[:space:]]*:[[:space:]]*"spec-reviewer"'
    [[ $SRL_INPUT =~ $REVIEWER_RE ]] || exit 0
    srl_field prompt BRIEF || exit 0
    srl_field agentId AGENT || exit 0
    [[ -n $AGENT ]] || exit 0
    srl_keys "$BRIEF" KEYS # no key: the loops below run zero times
    PLANS=()
    for KEY in "${KEYS[@]}"; do
      [[ $KEY == plans/* ]] && PLANS+=("$KEY")
    done
    if [[ ${#PLANS[@]} -gt 0 ]]; then KEYS=("${PLANS[@]}"); fi
    for KEY in "${KEYS[@]}"; do
      srl_append start "$SESSION" "$AGENT" "$KEY"
    done
    ;;
  SubagentStop)
    # HEAD is the text before the first "background_tasks" key. An escaped
    # \"background_tasks\" inside a string value (the last message) can't match.
    # The regex captures the text from the key to the end, so HEAD is what is
    # left once that length is taken off; cutting with ${FULL%%'"background_tasks"'*}
    # instead is quadratic (see the header for the timings).
    FULL=$SRL_INPUT
    HEAD=$FULL
    CUT_RE='"background_tasks"(.*)'
    if [[ $FULL =~ $CUT_RE ]]; then HEAD=${FULL:0:${#FULL}-${#BASH_REMATCH[0]}}; fi
    SRL_INPUT=$HEAD
    srl_field agent_id AGENT
    HAS_ID=$?
    srl_field agent_type AGENT_TYPE
    HAS_TYPE=$?
    if [[ $HAS_ID -ne 0 || $HAS_TYPE -ne 0 ]]; then
      # A key the head lacks but the whole payload has has moved behind
      # background_tasks: say so, rather than take an entry's value or drop the
      # done without a trace.
      SRL_INPUT=$FULL
      MOVED=""
      [[ $HAS_ID -ne 0 ]] && srl_field agent_id JUNK && MOVED=agent_id
      [[ $HAS_TYPE -ne 0 ]] && srl_field agent_type JUNK && MOVED=${MOVED:+$MOVED, }agent_type
      [[ -n $MOVED ]] && printf 'spec-review gate: SubagentStop field order changed (%s after background_tasks); no done recorded\n' "$MOVED" >&2
      exit 0
    fi
    [[ -n $AGENT ]] || exit 0
    [[ $AGENT_TYPE == spec-reviewer ]] || exit 0
    srl_append done "$SESSION" "$AGENT"
    ;;
  TeammateIdle)
    # A named spec-reviewer's finish (see the header). No type check: finding its
    # start line in the log stands in for it.
    srl_field agent_id AGENT || exit 0
    [[ -n $AGENT ]] || exit 0
    srl_state_ok || exit 0
    if [[ -d $SRL_LOG ]]; then
      printf 'spec-review gate: the review log at %s is a directory\n' "$SRL_LOG" >&2
      exit 0
    fi
    srl_read_log LOG # empty when there is no log yet: no reviewer has started
    TAB=$'\t' NL=$'\n'
    FIELD="[^$TAB$NL]*" # one field of a log line
    # A line's agent id is its fourth field: epoch, event, session, agent.
    START_RE="(^|$NL)$FIELD${TAB}start$TAB$FIELD$TAB"
    DONE_RE="(^|$NL)$FIELD${TAB}done$TAB$FIELD$TAB"
    if [[ $LOG =~ $START_RE"$AGENT$TAB" && ! $LOG =~ $DONE_RE"$AGENT$TAB" ]]; then
      srl_append done "$SESSION" "$AGENT"
    fi
    ;;
esac
exit 0
