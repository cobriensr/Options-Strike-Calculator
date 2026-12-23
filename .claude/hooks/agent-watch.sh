#!/bin/bash
# Stop gate and release warning for the agent watch hook: a turn can't end while a background subagent
# runs with no watcher on it. Design: docs/superpowers/specs/2026-12-02-agent-watch-hook-design.md,
# section 3. Tests: .claude/hooks/tests/agent-watch.test.mjs. One script for two events, told apart by
# the payload's hook_event_name. Configured in .claude/settings.json as: Stop (after spec-review-stop.sh)
# and UserPromptSubmit, no matcher, timeout 30. agent-watch-remind.mjs hands out the same Monitor call at
# dispatch; this gate is the backstop for a dispatch it missed (a Skill-launched agent, an ignored
# reminder) and for a watcher that expired (a Monitor lives 30 minutes at most).
#
# STOP. A subagent is live when its background_tasks entry has "type":"subagent" and a status other than
# completed, failed or killed (pending and paused count). It is watched when an entry with
# "type":"monitor" and "status":"running" has a command that holds watch-agent.mjs and the agent's id.
# A Monitor on the agent's 0-byte tasks/<id>.output file doesn't count. The raw background_tasks text is
# split on {"id":" into one chunk per task and each chunk is tested with globs: a task's own quotes arrive
# escaped inside any description or command, so no text of theirs can pass for a field.
#   - nothing live and unwatched: exit 0, no output. The fast exit is a single glob on the payload for
#     "type":"subagent"; most turn ends of most sessions stop there, before the log is touched.
#   - a live unwatched agent with fewer than 2 `block` lines for this session and agent in the last 10
#     minutes: a block line is appended and a block is printed naming the agent with its Monitor call. An
#     expired Monitor drops out of the running list, so this is what forces the re-arm.
#   - at 2: the turn is let go, and one `release` line is appended unless the window already has one. The
#     count is per sliding window, so after 10 quiet minutes the gate blocks again.
# stop_hook_active is not read: spec-review-stop.sh also sets it, usually just before the reviewer is
# dispatched, and that must not exempt the turn. The block lines are the gate's only memory, so a block
# line it can't write means no block (stderr gets a line): it would block every turn and never release.
# A missing state folder or log path that can't be read also means no block.
#
# USERPROMPTSUBMIT. For each agent with a `release` line of this session and no `announced` line after
# it, the owner gets a systemMessage (the agent ran unwatched; the gate let the turn end after two
# blocks) and Claude gets additionalContext with the Monitor call to arm now; then `announced` is
# appended. The Stop systemMessage was not reliably seen by the owner (spec-review-stop.sh), so the
# warning waits for the next prompt, as spec-review-waive.sh does. The fast exit: the log holds no
# `release` line of this session at all.
#
# The log is <.claude>/state/agent-watch.tsv, found from this file's location like the review log, and
# written through the spec-review library's srl_append, so a line has six tab-separated fields: epoch,
# event (block, release, announced), session, agent id, the agent's description, "-". Teammates
# ("type":"teammate") are out of scope: their task id isn't an agent id.
#
# Always exits 0, and prints nothing on stdout for a crash or a payload it can't read. A Stop hook's
# exit 2 would block with stderr as the reason, and any other non-zero code is a non-blocking error.
# Bash builtins only (no node, python, grep, sed or $(...)), so no child process starts even under
# load: see _spec-review-lib.sh for the 20.6 s start-up this avoids against the 30 s timeout.

set -uo pipefail # no -e: read returns 1 at end of input

HOOK_DIR=${BASH_SOURCE[0]//\\//} # a Windows hook path may use either slash
if [[ $HOOK_DIR == */* ]]; then HOOK_DIR=${HOOK_DIR%/*}; else HOOK_DIR=.; fi
source "$HOOK_DIR/_spec-review-lib.sh"
declare -F srl_field >/dev/null || { printf 'agent-watch gate: library missing at %s\n' "$HOOK_DIR" >&2; exit 0; }
SRL_LOG=${SRL_LOG%/*}/agent-watch.tsv

[[ -n ${CLAUDE_PROJECT_DIR:-} ]] || exit 0 # hooks always have it, Claude's own Bash tool doesn't

TAB=$'\t' CR=$'\r' SEP=$'\x01'
WINDOW=600     # seconds: blocks older than this no longer count (10 minutes)
BLOCK_LIMIT=2  # blocks per agent per window, then a release
TIMEOUT_MS=1800000

# json_esc IN OUTVAR: IN as the inside of a JSON string.
json_esc() {
  local -n _je_out=$2
  local _je_v=$1
  _je_v=${_je_v//\\/\\\\}
  _je_v=${_je_v//\"/\\\"}
  _je_v=${_je_v//$'\n'/\\n}
  _je_v=${_je_v//$'\t'/\\t}
  _je_v=${_je_v//$'\r'/\\r}
  _je_out=$_je_v
}

# norm_path IN OUTVAR: a path with forward slashes, JSON-escaped doubled backslashes included, and an
# MSYS /f/dev as F:/dev: the form a Monitor's shell can open.
norm_path() {
  local -n _np_out=$2
  local _np_v=$1 _np_d
  _np_v=${_np_v//\\\\//}
  _np_v=${_np_v//\\//}
  if [[ $_np_v == /[A-Za-z]/* ]]; then
    _np_d=${_np_v:1:1}
    _np_v=${_np_d^^}:${_np_v:2}
  fi
  _np_out=$_np_v
}

# clean_desc IN OUTVAR: a description as plain text with no quote and no backslash, so it can sit inside
# a JSON string and a Monitor description without escaping. IN is the raw JSON-escaped text.
clean_desc() {
  local -n _cd_out=$2
  local _cd_v=$1
  _cd_v=${_cd_v//\\\"/\'}
  _cd_v=${_cd_v//\\/}
  _cd_out=$_cd_v
}

# monitor_call ID DESC TRANSCRIPT OUTVAR: the three lines of the Monitor call for agent ID. The same
# values agent-watch-remind.mjs prints, every path literal and absolute, and no $: CLAUDE_PROJECT_DIR is
# not set in the Bash tool the Monitor runs in. TRANSCRIPT is the session's transcript_path, JSON-escaped;
# the agent's own is <that minus .jsonl>/subagents/agent-<id>.jsonl.
monitor_call() {
  local -n _mc_out=$4
  local _mc_root _mc_tp
  norm_path "$CLAUDE_PROJECT_DIR" _mc_root
  _mc_root=${_mc_root%/}
  norm_path "$3" _mc_tp
  _mc_tp=${_mc_tp%.jsonl}/subagents/agent-$1.jsonl
  _mc_out="   description: agent-watch $2 ($1)"$'\n'"   timeout_ms: $TIMEOUT_MS"$'\n'"   command: node \"$_mc_root/.claude/scripts/watch-agent.mjs\" \"$_mc_tp\" --root \"$_mc_root\""
}

# --- Stop ---------------------------------------------------------------------------------------------

gate() {
  [[ $SRL_INPUT == *'"type":"subagent"'* ]] || return 0 # the fast exit
  local SESSION="" TP=""
  srl_field session_id SESSION || return 0
  srl_field transcript_path TP || return 0
  [[ -n $SESSION && -n $TP ]] || return 0

  # background_tasks is cut out by one regex capture, then the part before session_crons by one longest-suffix
  # cut: neither is quadratic the way ${text#*lit} is on a large payload (see srl_keys).
  local BT="" TASKS_RE='"background_tasks":(.*)$'
  [[ $SRL_INPUT =~ $TASKS_RE ]] || return 0
  BT=${BASH_REMATCH[1]}
  BT=${BT%%'"session_crons"'*}

  local -a CH=() LIVE=() MONS=()
  local -A DESC=()
  local C ID ST D CMD STATUS_RE='"status":"([A-Za-z_]+)"' DESC_RE='"description":"(([^"\\]|\\.)*)"'
  IFS=$SEP read -r -d '' -a CH <<<"${BT//'{"id":"'/$SEP}" # one element per task; [0] is what came before the first
  for C in "${CH[@]}"; do
    ID=${C%%\"*}
    [[ -n $ID && $ID != *[!A-Za-z0-9_-]* ]] || continue
    ST=""
    if [[ $C =~ $STATUS_RE ]]; then ST=${BASH_REMATCH[1]}; fi
    if [[ $C == *'"type":"subagent"'* ]]; then
      case $ST in
        '' | completed | failed | killed) ;;
        *)
          D=""
          if [[ $C =~ $DESC_RE ]]; then D=${BASH_REMATCH[1]}; fi
          clean_desc "$D" D
          LIVE+=("$ID")
          DESC["_$ID"]=$D
          ;;
      esac
    elif [[ $C == *'"type":"monitor"'* && $ST == running && $C == *'"command":"'* ]]; then
      CMD=${C#*'"command":"'} # the chunk is one task, so this cut is short
      MONS+=("$CMD")
    fi
  done

  local -a UNWATCHED=()
  local M WATCHED
  for ID in "${LIVE[@]}"; do
    WATCHED=0
    for M in "${MONS[@]}"; do
      if [[ $M == *watch-agent.mjs* && $M == *"$ID"* ]]; then WATCHED=1; break; fi
    done
    (( WATCHED )) || UNWATCHED+=("$ID")
  done
  (( ${#UNWATCHED[@]} > 0 )) || return 0

  srl_state_ok || return 0 # without the folder srl_append would "succeed" and the gate would never release
  local LOG="" NOW EP EV SE AG KY PA
  local -A BLOCKS=() RELEASED=()
  srl_read_log LOG
  srl_now NOW
  if [[ $LOG == *"${TAB}${SESSION}${TAB}"* ]]; then
    while IFS=$TAB read -r EP EV SE AG KY PA || [[ -n $EP ]]; do
      EP=${EP%"$CR"} EV=${EV%"$CR"} SE=${SE%"$CR"} AG=${AG%"$CR"}
      [[ -n $EP && $EP != *[!0-9]* && ${#EP} -le 15 ]] || continue
      [[ $SE == "$SESSION" ]] || continue
      (( NOW - 10#$EP < WINDOW )) || continue
      case $EV in
        block) BLOCKS["_$AG"]=$(( ${BLOCKS["_$AG"]:-0} + 1 )) ;;
        release) RELEASED["_$AG"]=1 ;;
      esac
    done <"$SRL_LOG"
  fi

  local REASON="" TEXT CALL B
  for ID in "${UNWATCHED[@]}"; do
    D=${DESC["_$ID"]}
    B=${BLOCKS["_$ID"]:-0}
    if (( B < BLOCK_LIMIT )); then
      if srl_append block "$SESSION" "$ID" "${D:--}" -; then
        monitor_call "$ID" "$D" "$TP" CALL
        TEXT="agent-watch gate: background agent $ID ($D) is running and no Monitor watches it. A subagent parked on a permission prompt stalls without a sound."$'\n'
        TEXT+="1. Before your reply text, call Monitor with these values:"$'\n'"$CALL"$'\n'
        TEXT+="2. Re-arm it whenever it expires, until DONE, or until the agent's task notice says completed, failed or killed. After a failed or killed notice, stop its Monitor; a later PENDING line is stale, don't push. On a PENDING line call PushNotification first, then lead your reply with ⚠ APPROVAL NEEDED (the command, the agent, how long it has waited, what approving or denying does)."$'\n'
        TEXT+="This is block $((B + 1)) of $BLOCK_LIMIT for this agent in 10 minutes. After that the gate lets the turn end and tells the owner the agent ran unwatched."
        REASON=${REASON:+$REASON$'\n\n'}$TEXT
      else
        printf 'agent-watch gate: could not write the block line for %s to %s\n' "$ID" "$SRL_LOG" >&2
      fi
    elif [[ -z ${RELEASED["_$ID"]+x} ]]; then
      srl_append release "$SESSION" "$ID" "${D:--}" - || printf 'agent-watch gate: could not write the release line for %s to %s\n' "$ID" "$SRL_LOG" >&2
    fi
  done

  if [[ -n $REASON ]]; then
    json_esc "$REASON" REASON
    printf '{"decision":"block","reason":"%s"}\n' "$REASON"
  fi
  return 0
}

# --- UserPromptSubmit ---------------------------------------------------------------------------------

announce() {
  local SESSION="" TP=""
  srl_field session_id SESSION || return 0
  [[ -n $SESSION ]] || return 0
  srl_field transcript_path TP || TP=""
  srl_state_ok || return 0
  local LOG=""
  srl_read_log LOG
  [[ $LOG == *"${TAB}release${TAB}${SESSION}${TAB}"* ]] || return 0 # the fast exit

  # In file order: a release opens an agent's warning, an announced closes it.
  local -A OPEN=() SEEN=() DESCS=()
  local -a ORDER=()
  local EP EV SE AG KY PA
  while IFS=$TAB read -r EP EV SE AG KY PA || [[ -n $EP ]]; do
    EP=${EP%"$CR"} EV=${EV%"$CR"} SE=${SE%"$CR"} AG=${AG%"$CR"} KY=${KY%"$CR"}
    [[ -n $EP && $EP != *[!0-9]* && ${#EP} -le 15 && $SE == "$SESSION" && -n $AG ]] || continue
    case $EV in
      release)
        if [[ -z ${SEEN["_$AG"]+x} ]]; then SEEN["_$AG"]=1; ORDER+=("$AG"); fi
        OPEN["_$AG"]=1
        DESCS["_$AG"]=$KY
        ;;
      announced) OPEN["_$AG"]=0 ;;
    esac
  done <"$SRL_LOG"

  local SYS="" CTX="" ID D CALL
  for ID in "${ORDER[@]}"; do
    [[ ${OPEN["_$ID"]} == 1 ]] || continue
    D=${DESCS["_$ID"]}
    [[ $D == - ]] && D="no description"
    srl_append announced "$SESSION" "$ID" "${D}" - || printf 'agent-watch gate: could not write the announced line for %s to %s\n' "$ID" "$SRL_LOG" >&2
    SYS+="${SYS:+$'\n'}agent-watch gate: background agent $ID ($D) ran unwatched. The gate blocked the turn end twice, then let it go. Claude is told to arm the watcher now."
    CTX+="${CTX:+$'\n\n'}agent-watch: the owner was told that background agent $ID ($D) ran unwatched: the gate blocked two turn ends, then let go. Say so in your reply."
    if [[ -n $TP ]]; then
      monitor_call "$ID" "$D" "$TP" CALL
      CTX+=$'\n'"Arm its watcher now if it is still running (no completed, failed or killed task notice yet), before your reply text: call Monitor with these values, and re-arm it whenever it expires, until DONE, or until the agent's task notice says completed, failed or killed:"$'\n'"$CALL"
      CTX+=$'\n'"After a failed or killed notice, stop its Monitor; a later PENDING line is stale, don't push."
    fi
  done
  [[ -n $SYS ]] || return 0
  json_esc "$SYS" SYS
  json_esc "$CTX" CTX
  printf '{"systemMessage":"%s","hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"%s"}}\n' "$SYS" "$CTX"
  return 0
}

# --- dispatch -----------------------------------------------------------------------------------------

srl_read_input
EVENT=""
srl_field hook_event_name EVENT || exit 0
case $EVENT in
  Stop) gate ;;
  UserPromptSubmit) announce ;;
esac
exit 0
